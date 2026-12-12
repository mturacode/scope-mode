/**
 * Install / remove scope-mode hooks in Claude Code settings.json or Codex
 * hooks.json. Both use the same shape:
 *
 *   { "hooks": { "<Event>": [ { "matcher": "...", "hooks": [ { "type": "command", "command": "..." } ] } ] } }
 *
 * Rules: plan first, back up before writing, merge idempotently, and never
 * touch an entry that is not ours. Ours = a command containing "scope-mode hook".
 */
import { accessSync, constants, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export type AgentKind = "claude" | "codex";

/**
 * How we recognise our own entries: the command mentions scope-mode (the bin name, or the
 * package path when setup falls back to `"<node>" ".../scope-mode/dist/cli.js"`) and ends in
 * `hook <name>`. Everything else in the file is someone else's and is never touched.
 */
export const OUR_COMMAND = /scope-mode.*\shook\s+(claude-pre|claude-post|codex-pre|codex-post|session-start)\s*$/;

interface HookCommand {
  type: string;
  command?: string;
  timeout?: number;
  [k: string]: unknown;
}

interface HookGroup {
  matcher?: string;
  hooks?: HookCommand[];
  [k: string]: unknown;
}

type Settings = Record<string, unknown> & { hooks?: Record<string, HookGroup[]> };

export function defaultSettingsPath(agent: AgentKind, scope: "user" | "project", cwd: string): string {
  if (agent === "codex") {
    const home = process.env.CODEX_HOME || join(homedir(), ".codex");
    return scope === "project" ? join(cwd, ".codex", "hooks.json") : join(home, "hooks.json");
  }
  return scope === "project" ? join(cwd, ".claude", "settings.json") : join(homedir(), ".claude", "settings.json");
}

/** `scope-mode` when it is on PATH, else `"<node>" "<this cli.js>"`. */
export function defaultCommand(): string {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const name of process.platform === "win32" ? ["scope-mode.cmd", "scope-mode.exe"] : ["scope-mode"]) {
      try {
        accessSync(join(dir, name), constants.X_OK);
        return "scope-mode";
      } catch {
        /* keep looking */
      }
    }
  }
  const cli = join(dirname(fileURLToPath(import.meta.url)), "cli.js");
  return `"${process.execPath}" "${cli}"`;
}

export function desiredGroups(agent: AgentKind, command: string): Record<string, HookGroup[]> {
  const cmd = (name: string): HookCommand => ({ type: "command", command: `${command} hook ${name}`, timeout: 10 });
  if (agent === "claude") {
    return {
      PreToolUse: [{ matcher: "Edit|Write|MultiEdit|NotebookEdit", hooks: [cmd("claude-pre")] }],
      PostToolUse: [{ matcher: "Bash", hooks: [cmd("claude-post")] }],
      SessionStart: [{ hooks: [cmd("session-start")] }],
    };
  }
  return {
    PreToolUse: [{ matcher: "^apply_patch$", hooks: [cmd("codex-pre")] }],
    PostToolUse: [{ matcher: "^Bash$", hooks: [cmd("codex-post")] }],
    SessionStart: [{ hooks: [cmd("session-start")] }],
  };
}

function isOurs(h: HookCommand): boolean {
  return typeof h.command === "string" && OUR_COMMAND.test(h.command);
}

/** Remove our hook commands; drop groups that become empty because of us. */
export function stripOurs(settings: Settings): Settings {
  const out: Settings = structuredClone(settings);
  if (!out.hooks || typeof out.hooks !== "object") return out;
  for (const [event, groups] of Object.entries(out.hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept: HookGroup[] = [];
    for (const g of groups) {
      if (!g || !Array.isArray(g.hooks)) {
        kept.push(g);
        continue;
      }
      const hooks = g.hooks.filter((h) => !isOurs(h));
      if (hooks.length === g.hooks.length) kept.push(g);
      else if (hooks.length > 0) kept.push({ ...g, hooks });
    }
    if (kept.length > 0) out.hooks[event] = kept;
    else delete out.hooks[event];
  }
  if (Object.keys(out.hooks).length === 0) delete out.hooks;
  return out;
}

export function mergeOurs(settings: Settings, agent: AgentKind, command: string): Settings {
  const out = stripOurs(settings);
  out.hooks ??= {};
  for (const [event, groups] of Object.entries(desiredGroups(agent, command))) {
    out.hooks[event] = [...(out.hooks[event] ?? []), ...groups];
  }
  return out;
}

export function readSettings(path: string): Settings {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, "utf8");
  if (text.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`${path} is not valid JSON (${(e as Error).message}); not touching it`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${path} is not a JSON object; not touching it`);
  }
  const s = parsed as Settings;
  if (s.hooks !== undefined && (typeof s.hooks !== "object" || s.hooks === null || Array.isArray(s.hooks))) {
    throw new Error(`${path}: "hooks" is not an object; not touching it`);
  }
  return s;
}

export interface PlanResult {
  path: string;
  changed: boolean;
  before: Settings;
  after: Settings;
  backup?: string;
  written: boolean;
}

function stable(s: Settings): string {
  return JSON.stringify(s, null, 2) + "\n";
}

export function applySettings(path: string, next: (s: Settings) => Settings, dryRun: boolean, now = new Date()): PlanResult {
  const before = readSettings(path);
  const after = next(before);
  const changed = JSON.stringify(before) !== JSON.stringify(after);
  const result: PlanResult = { path, changed, before, after, written: false };
  if (!changed || dryRun) return result;
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) {
    const stamp = now.toISOString().replace(/[:.]/g, "-");
    result.backup = `${path}.scope-mode-backup-${stamp}`;
    copyFileSync(path, result.backup);
  }
  writeFileSync(path, stable(after));
  result.written = true;
  return result;
}

export function install(path: string, agent: AgentKind, command: string, dryRun: boolean): PlanResult {
  return applySettings(path, (s) => mergeOurs(s, agent, command), dryRun);
}

export function uninstall(path: string, dryRun: boolean): PlanResult {
  return applySettings(path, stripOurs, dryRun);
}

export function hasOurs(path: string): boolean {
  try {
    const s = readSettings(path);
    return Object.values(s.hooks ?? {}).some((groups) => Array.isArray(groups) && groups.some((g) => (g.hooks ?? []).some(isOurs)));
  } catch {
    return false;
  }
}

/** Human-readable plan: which events gain or lose our hooks. */
export function describePlan(r: PlanResult): string {
  const count = (s: Settings): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const [ev, groups] of Object.entries(s.hooks ?? {})) {
      out[ev] = (groups ?? []).reduce((n, g) => n + (g.hooks ?? []).filter(isOurs).length, 0);
    }
    return out;
  };
  const a = count(r.before);
  const b = count(r.after);
  const events = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  const lines = events
    .filter((e) => (a[e] ?? 0) !== (b[e] ?? 0) || (b[e] ?? 0) > 0)
    .map((e) => `  ${e}: scope-mode hooks ${a[e] ?? 0} -> ${b[e] ?? 0}`);
  const ours = Object.entries(r.after.hooks ?? {}).flatMap(([ev, groups]) =>
    (groups ?? []).flatMap((g) => (g.hooks ?? []).filter(isOurs).map((h) => `  ${ev}${g.matcher ? ` [${g.matcher}]` : ""}: ${h.command}`)),
  );
  return [`file: ${r.path}`, ...(r.changed ? lines : ["  already up to date"]), ...(ours.length ? ["commands:", ...ours] : [])].join("\n");
}
