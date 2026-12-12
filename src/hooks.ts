/**
 * Hook adapters for Claude Code and Codex CLI.
 *
 * Claude Code (https://code.claude.com/docs/en/hooks):
 *   PreToolUse input  { session_id, cwd, hook_event_name, tool_name, tool_input, ... }
 *   deny output       { hookSpecificOutput: { hookEventName: "PreToolUse",
 *                       permissionDecision: "deny", permissionDecisionReason } }
 *   PostToolUse block { decision: "block", reason, hookSpecificOutput:
 *                       { hookEventName: "PostToolUse", additionalContext } }
 *   We print nothing to allow: an explicit "allow" would skip permission prompts.
 *
 * Codex CLI (https://developers.openai.com/codex/hooks):
 *   Same envelope. apply_patch and Bash put their payload in tool_input.command;
 *   for apply_patch that is the patch text, parsed by ./patch.ts.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { applyEdit, applyEdits, type EditOp } from "./edit.js";
import {
  denyReason,
  evaluatePending,
  evaluateWorkingTree,
  postReason,
  prepare,
  recordPre,
  type Agent,
  type PendingWrite,
} from "./engine.js";
import { applyChunks, extractPatchText, parsePatch, PatchParseError } from "./patch.js";
import type { Finding } from "./rules.js";

export interface HookInput {
  session_id?: string;
  cwd?: string;
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
}

export interface HookResult {
  stdout: string;
  exitCode: number;
}

const NONE: HookResult = { stdout: "", exitCode: 0 };

function preDeny(reason: string): HookResult {
  return {
    stdout: JSON.stringify({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
    }),
    exitCode: 0,
  };
}

function postBlock(reason: string): HookResult {
  return {
    stdout: JSON.stringify({
      decision: "block",
      reason,
      hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: reason },
    }),
    exitCode: 0,
  };
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function readAbs(abs: string): Buffer | null {
  try {
    return readFileSync(abs);
  } catch {
    return null;
  }
}

function absOf(cwd: string, p: string): string {
  return resolve(cwd, p);
}

/** Pending writes for a Claude Code edit tool call. */
export function claudeWrites(input: HookInput, cwd: string): PendingWrite[] {
  const tool = input.tool_name ?? "";
  const ti = input.tool_input ?? {};
  if (tool === "NotebookEdit") {
    const p = str(ti.notebook_path);
    if (!p) return [];
    const src = str(ti.new_source) ?? "";
    const isMarkdown = ti.cell_type === "markdown";
    const isDelete = ti.edit_mode === "delete";
    const w: PendingWrite = { abs: absOf(cwd, p), tool, projected: undefined };
    if (!isMarkdown && !isDelete) w.notebookSource = src;
    return [w];
  }
  const p = str(ti.file_path);
  if (!p) return [];
  const abs = absOf(cwd, p);
  if (tool === "Write") {
    return [{ abs, tool, projected: str(ti.content) ?? "" }];
  }
  if (tool === "Edit") {
    const disk = readAbs(abs);
    const r = applyEdit(disk === null ? null : disk.toString("utf8"), {
      old_string: str(ti.old_string) ?? "",
      new_string: str(ti.new_string) ?? "",
      replace_all: ti.replace_all === true,
    });
    return [r.ok ? { abs, tool, projected: r.content } : { abs, tool, projected: undefined, pathOnly: true }];
  }
  if (tool === "MultiEdit") {
    // Not in the current tools reference; kept for older Claude Code builds.
    const edits = Array.isArray(ti.edits) ? (ti.edits as Array<Record<string, unknown>>) : undefined;
    if (!edits) return [{ abs, tool, projected: undefined, pathOnly: true }];
    const ops: EditOp[] = edits.map((e) => ({
      old_string: str(e.old_string) ?? "",
      new_string: str(e.new_string) ?? "",
      replace_all: e.replace_all === true,
    }));
    const disk = readAbs(abs);
    const r = applyEdits(disk === null ? null : disk.toString("utf8"), ops);
    return [r.ok ? { abs, tool, projected: r.content } : { abs, tool, projected: undefined, pathOnly: true }];
  }
  // Unknown tool routed to us by a broad matcher: path rules only.
  return [{ abs, tool, projected: undefined, pathOnly: true }];
}

/** Pending writes for a Codex apply_patch call. */
export function codexWrites(input: HookInput, cwd: string): PendingWrite[] {
  const tool = input.tool_name ?? "apply_patch";
  const text = extractPatchText(input.tool_input?.command);
  if (text === undefined) return [];
  let ops;
  try {
    ops = parsePatch(text);
  } catch (e) {
    if (!(e instanceof PatchParseError)) throw e;
    // Codex rejects malformed patches too; still apply path rules to any
    // file headers we can see.
    const paths = [...text.matchAll(/^\s*\*\*\* (?:Add|Delete|Update) File:\s*(.+?)\s*$|^\s*\*\*\* Move to:\s*(.+?)\s*$/gm)].map(
      (m) => m[1] ?? m[2]!,
    );
    return paths.map((p) => ({ abs: absOf(cwd, p), tool, projected: undefined, pathOnly: true }));
  }
  const out: PendingWrite[] = [];
  for (const op of ops) {
    const abs = absOf(cwd, op.path);
    if (op.kind === "add") out.push({ abs, tool, projected: op.content });
    else if (op.kind === "delete") out.push({ abs, tool, projected: null });
    else {
      const disk = readAbs(abs);
      const next = disk === null ? undefined : applyChunks(disk.toString("utf8"), op.chunks);
      if (op.moveTo !== undefined) {
        out.push({ abs, tool, projected: null });
        out.push({ abs: absOf(cwd, op.moveTo), tool, projected: next, pathOnly: next === undefined });
      } else {
        out.push({ abs, tool, projected: next, pathOnly: next === undefined });
      }
    }
  }
  return out;
}

export type HookName = "claude-pre" | "claude-post" | "codex-pre" | "codex-post" | "session-start";

export const HOOK_NAMES: HookName[] = ["claude-pre", "claude-post", "codex-pre", "codex-post", "session-start"];

function agentOf(name: HookName, input: HookInput): Agent {
  if (name.startsWith("codex")) return "codex";
  if (name === "session-start" && (input as Record<string, unknown>).turn_id !== undefined) return "codex";
  return "claude";
}

export function runHook(name: HookName, input: HookInput): HookResult {
  const cwd = input.cwd ?? process.cwd();
  const sessionId = input.session_id ?? "unknown-session";
  const setup = prepare(cwd, sessionId, agentOf(name, input));
  if (setup.kind === "inactive") return NONE;
  if (setup.kind === "config-error") {
    const msg = `scope-mode: .scope.json is invalid (${setup.message}); ask the user to fix it, scope-mode blocks edits until then`;
    if (name === "claude-pre" || name === "codex-pre") return preDeny(msg);
    if (name === "claude-post" || name === "codex-post") return postBlock(msg);
    return NONE;
  }
  const { ctx } = setup;
  try {
    const tool = input.tool_name ?? "";
    if (name === "session-start") return NONE;
    if (name === "claude-pre" || name === "codex-pre") {
      const writes = name === "claude-pre" ? claudeWrites(input, cwd) : codexWrites(input, cwd);
      const findings: Finding[] = evaluatePending(ctx, writes);
      if (findings.length === 0) return NONE;
      recordPre(ctx, tool, findings);
      return preDeny(denyReason(findings));
    }
    const findings = evaluateWorkingTree(ctx, tool);
    if (findings.length === 0) return NONE;
    return postBlock(postReason(findings));
  } finally {
    ctx.store.close();
  }
}

/** CLI entry: read stdin, run, print. Internal errors fail open unless SCOPE_MODE_FAIL_CLOSED=1. */
export function hookMain(name: HookName): number {
  let input: HookInput;
  try {
    const raw = readFileSync(0, "utf8");
    input = raw.trim() ? (JSON.parse(raw) as HookInput) : {};
  } catch (e) {
    process.stderr.write(`scope-mode: could not read hook input: ${(e as Error).message}\n`);
    return failOpen(name, e as Error);
  }
  try {
    const r = runHook(name, input);
    if (r.stdout) process.stdout.write(r.stdout + "\n");
    return r.exitCode;
  } catch (e) {
    process.stderr.write(`scope-mode: internal error in ${name}: ${(e as Error).stack ?? e}\n`);
    return failOpen(name, e as Error);
  }
}

function failOpen(name: HookName, e: Error): number {
  if (process.env.SCOPE_MODE_FAIL_CLOSED === "1" && (name === "claude-pre" || name === "codex-pre")) {
    process.stdout.write(preDeny(`scope-mode internal error (fail-closed): ${e.message}`).stdout + "\n");
  }
  return 0;
}
