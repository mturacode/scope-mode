import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

export const CLI = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "cli.js");

export interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Spawn the built CLI (dist/cli.js), exactly as an agent would. */
export function cli(args: string[], opts: { cwd: string; home: string; input?: string; env?: Record<string, string> }): Run {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd: opts.cwd,
    input: opts.input ?? "",
    encoding: "utf8",
    env: { ...process.env, SCOPE_MODE_HOME: opts.home, ...opts.env },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

export interface PreDecision {
  decision?: string;
  reason?: string;
}

export function parsePre(stdout: string): PreDecision {
  if (stdout.trim() === "") return {};
  const j = JSON.parse(stdout) as { hookSpecificOutput: { hookEventName: string; permissionDecision: string; permissionDecisionReason: string } };
  if (j.hookSpecificOutput.hookEventName !== "PreToolUse") throw new Error("wrong hookEventName");
  return { decision: j.hookSpecificOutput.permissionDecision, reason: j.hookSpecificOutput.permissionDecisionReason };
}
