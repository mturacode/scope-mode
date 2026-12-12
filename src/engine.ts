/**
 * Agent-agnostic enforcement: given the project root, rules and a list of
 * pending writes (Pre) or the current working tree (Post), produce findings
 * and keep the session baseline up to date.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ConfigError, effectiveConfig, findRoot, loadConfig, type ScopeConfig } from "./config.js";
import { computeUsage, judgeBudget, isBinary, type Projected } from "./budget.js";
import { changedPaths, showAt } from "./git.js";
import { langOf } from "./imports.js";
import { checkLayers, checkPath, type Finding } from "./rules.js";
import { sha, Store } from "./store.js";
import { normalizePath } from "./glob.js";

export type Agent = "claude" | "codex";

export interface Context {
  root: string;
  cfg: ScopeConfig;
  store: Store;
  sessionId: string;
  agent: Agent;
}

export type Setup =
  | { kind: "inactive" }
  | { kind: "config-error"; root: string; message: string }
  | { kind: "active"; ctx: Context };

/** Max dirty files to snapshot when a session starts. */
const SNAPSHOT_LIMIT = 5000;

/**
 * Resolve root, rules and store for a hook call. Inactive (fast no-op) when
 * the cwd is not inside a project, or the project has neither a .scope.json
 * nor a lock.
 */
export function prepare(cwd: string, sessionId: string, agent: Agent): Setup {
  const root = findRoot(cwd);
  if (!root) return { kind: "inactive" };
  let config: ScopeConfig | undefined;
  try {
    config = loadConfig(root);
  } catch (e) {
    if (e instanceof ConfigError) return { kind: "config-error", root, message: e.message };
    throw e;
  }
  let store = Store.open(root, { create: false });
  const lock = store?.getLock();
  if (!config && !lock) {
    store?.close();
    return { kind: "inactive" };
  }
  store ??= Store.open(root, { create: true })!;
  const ctx: Context = { root, cfg: effectiveConfig(config, lock), store, sessionId, agent };
  ensureSession(ctx);
  return { kind: "active", ctx };
}

function readDisk(root: string, rel: string): Buffer | null {
  try {
    return readFileSync(join(root, rel));
  } catch {
    return null;
  }
}

/**
 * On the first event of a session, snapshot every file that is already dirty
 * so the user's own uncommitted work is never charged to the agent.
 */
export function ensureSession(ctx: Context): void {
  const isNew = ctx.store.touchSession(ctx.sessionId, ctx.agent);
  if (!isNew) return;
  const dirty = changedPaths(ctx.root) ?? [];
  if (dirty.length > SNAPSHOT_LIMIT) {
    process.stderr.write(`scope-mode: ${dirty.length} dirty files, snapshotting the first ${SNAPSHOT_LIMIT} only\n`);
  }
  for (const rel of dirty.slice(0, SNAPSHOT_LIMIT)) {
    ctx.store.putBaseline(ctx.sessionId, rel, readDisk(ctx.root, rel), "session-start");
  }
}

function realpathLoose(p: string): string {
  // realpath of the deepest existing ancestor, plus the missing tail.
  let head = p;
  const tail: string[] = [];
  while (!existsSync(head)) {
    const parent = dirname(head);
    if (parent === head) return p;
    tail.unshift(head.slice(parent.length).replace(/^[\\/]+/, ""));
    head = parent;
  }
  try {
    return join(realpathSync(head), ...tail);
  } catch {
    return p;
  }
}

/** Repo-relative POSIX path, or undefined when `abs` is outside the root. */
export function toRel(root: string, fileAbs: string): string | undefined {
  const inside = (r: string): string | undefined => {
    if (r === "" || r.startsWith("..") || isAbsolute(r)) return undefined;
    return normalizePath(r.split(sep).join("/"));
  };
  const direct = inside(relative(root, fileAbs));
  if (direct !== undefined) return direct;
  // macOS /tmp vs /private/tmp and other symlinked prefixes.
  return inside(relative(realpathLoose(root), realpathLoose(fileAbs)));
}

export interface PendingWrite {
  abs: string;
  tool: string;
  /** Predicted full content: string/Buffer, null = deleted, undefined = changes but unknown. */
  projected: Projected;
  /** Only path rules apply (the tool call cannot succeed as written, or we cannot predict it). */
  pathOnly?: boolean;
  /** NotebookEdit: the new cell source, checked for imports and counted as lines. */
  notebookSource?: string;
}

function asText(p: Projected): string | undefined {
  if (typeof p === "string") return p;
  if (Buffer.isBuffer(p)) return isBinary(p) ? undefined : p.toString("utf8");
  return undefined;
}

/** Concatenated code-cell sources of an .ipynb file (empty on parse failure). */
export function notebookCode(buf: Buffer | null): string {
  if (!buf) return "";
  try {
    const nb = JSON.parse(buf.toString("utf8")) as { cells?: Array<{ cell_type?: string; source?: string | string[] }> };
    return (nb.cells ?? [])
      .filter((c) => c.cell_type === "code")
      .map((c) => (Array.isArray(c.source) ? c.source.join("") : (c.source ?? "")))
      .join("\n");
  } catch {
    return "";
  }
}

function countLines(s: string): number {
  if (s === "") return 0;
  return s.split(/\r?\n/).length - (s.endsWith("\n") ? 1 : 0);
}

/** Pre-write evaluation. Records first-touch baselines. */
export function evaluatePending(ctx: Context, writes: PendingWrite[]): Finding[] {
  const { root, cfg, store, sessionId } = ctx;
  const findings: Finding[] = [];
  const items: Array<{ rel: string; w: PendingWrite }> = [];
  for (const w of writes) {
    const rel = toRel(root, w.abs);
    if (rel === undefined) continue; // outside the project: not ours to judge
    const pf = checkPath(rel, cfg);
    if (pf) {
      findings.push(pf);
      continue;
    }
    if (w.pathOnly) continue;
    store.putBaseline(sessionId, rel, readDisk(root, rel), "first-touch");
    items.push({ rel, w });
  }

  for (const { rel, w } of items) {
    if (cfg.layers.length === 0) break;
    const base = store.getBaseline(sessionId, rel);
    const baseText = base?.content ? (isBinary(base.content) ? null : base.content.toString("utf8")) : null;
    if (w.notebookSource !== undefined) {
      const pyAbs = w.abs.replace(/\.ipynb$/i, ".py");
      findings.push(...checkLayers(root, rel, pyAbs, w.notebookSource, notebookCode(base?.content ?? null), cfg));
      continue;
    }
    const text = asText(w.projected);
    if (text !== undefined && langOf(rel)) {
      findings.push(...checkLayers(root, rel, w.abs, text, baseText, cfg));
    }
  }

  const limits = cfg.budget;
  if (items.length > 0 && (limits.files !== undefined || limits.lines !== undefined)) {
    const baselines = store.baselines(sessionId);
    const before = computeUsage(root, baselines);
    const overrides = new Map<string, Projected>(items.map(({ rel, w }) => [rel, w.projected]));
    const after = computeUsage(root, baselines, overrides);
    for (const { w } of items) {
      if (w.notebookSource !== undefined) after.lines += countLines(w.notebookSource);
    }
    const label = items.map((i) => i.rel).join(", ");
    for (const b of judgeBudget(limits, before, after, label)) {
      findings.push({ kind: b.kind, path: label, message: b.message });
    }
  }
  return findings;
}

/**
 * Post-command evaluation (Bash and other shell tools): find what changed on
 * disk since the session baseline, check it, and return findings that were
 * not reported before in this session.
 */
export function evaluateWorkingTree(ctx: Context, tool: string): Finding[] {
  const { root, cfg, store, sessionId } = ctx;
  const dirty = changedPaths(root);
  if (dirty === undefined) return []; // not a git repo: Bash changes are invisible
  for (const rel of dirty) {
    if (!store.getBaseline(sessionId, rel)) {
      // Not dirty at session start and not written through an edit tool: the
      // baseline is the committed version (absent for untracked files).
      store.putBaseline(sessionId, rel, showAt(root, rel), "head");
    }
  }
  const baselines = store.baselines(sessionId);
  const usage = computeUsage(root, baselines);
  const changed = new Set(usage.files.map((f) => f.path));
  const fresh: Finding[] = [];
  const report = (f: Finding, key: string): void => {
    const isNew = store.addViolation({ sessionId, phase: "post", tool, path: f.path, kind: f.kind, message: f.message }, key);
    if (isNew) fresh.push(f);
  };

  for (const b of baselines) {
    if (!changed.has(b.path)) continue;
    const cur = readDisk(root, b.path);
    const stateKey = cur === null ? "deleted" : sha(cur);
    const pf = checkPath(b.path, cfg);
    if (pf) {
      report(pf, `${pf.kind}:${b.path}:${stateKey}`);
      continue;
    }
    if (cur !== null && !isBinary(cur) && cfg.layers.length > 0) {
      const lang = langOf(b.path);
      const isNb = /\.ipynb$/i.test(b.path);
      if (lang || isNb) {
        const baseText = b.content && !isBinary(b.content) ? b.content.toString("utf8") : null;
        const layer = isNb
          ? checkLayers(root, b.path, join(root, b.path).replace(/\.ipynb$/i, ".py"), notebookCode(cur), notebookCode(b.content), cfg)
          : checkLayers(root, b.path, resolve(root, b.path), cur.toString("utf8"), baseText, cfg);
        for (const f of layer) report(f, `layer:${b.path}:${stateKey}:${f.message}`);
      }
    }
  }

  const { files, lines } = cfg.budget;
  if (files !== undefined && usage.files.length > files) {
    report(
      {
        kind: "budget-files",
        path: usage.files.map((f) => f.path).join(", "),
        message: `the session has now changed ${usage.files.length} files, budget is ${files}`,
      },
      `budget-files:${usage.files.length}`,
    );
  }
  if (lines !== undefined && usage.lines > lines) {
    report(
      { kind: "budget-lines", path: "", message: `the session has now changed ${usage.lines} lines, budget is ${lines}` },
      `budget-lines:${usage.lines}`,
    );
  }
  return fresh;
}

export function recordPre(ctx: Context, tool: string, findings: Finding[]): void {
  for (const f of findings) {
    ctx.store.addViolation({ sessionId: ctx.sessionId, phase: "pre", tool, path: f.path, kind: f.kind, message: f.message });
  }
}

export function denyReason(findings: Finding[]): string {
  const msgs = [...new Set(findings.map((f) => f.message))];
  return `scope-mode: ${msgs.join("; ")}`;
}

export function postReason(findings: Finding[]): string {
  const lines = [...new Set(findings.map((f) => `- ${f.message}`))];
  return (
    `scope-mode: that command changed files outside the agreed scope:\n${lines.join("\n")}\n` +
    `Restore those files to how they were before the command (scope-mode cannot undo shell side effects), ` +
    `then continue inside the scope, or ask the user to widen it with scope-mode lock.`
  );
}

export { readDisk };
