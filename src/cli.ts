#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, type Args } from "./args.js";
import { runCheck } from "./check.js";
import { CONFIG_FILE, ConfigError, effectiveConfig, exampleConfigText, findRoot, loadConfig, type Lock, type ScopeConfig } from "./config.js";
import { computeUsage } from "./budget.js";
import { HOOK_NAMES, hookMain, type HookName } from "./hooks.js";
import { isGitRepo } from "./git.js";
import { defaultCommand, defaultSettingsPath, describePlan, hasOurs, install, uninstall, type AgentKind } from "./setup.js";
import { dbPath, scopeHome, sqliteVersion, Store } from "./store.js";

const MIN_NODE: [number, number] = [22, 13];

function version(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8")) as { version: string };
    return pkg.version;
  } catch {
    return "unknown";
  }
}

const HELP = `scope-mode: keep a coding agent inside an agreed scope while it works.

Usage:
  scope-mode init [--force]                 write an example ${CONFIG_FILE}
  scope-mode lock --allow <glob>... [--deny <glob>...] [--files N] [--lines N]
                                            override the rules for agent sessions in this repo
  scope-mode unlock                         remove the override
  scope-mode status [--session <id>]        usage vs budget and violations
  scope-mode check [--base <rev>]           rules over the git diff; exit 1 on violation (CI)
  scope-mode setup [--agent claude|codex] [--scope user|project] [--settings <file>] [--dry-run]
  scope-mode uninstall [--agent claude|codex|all] [--settings <file>] [--dry-run] [--purge-data]
  scope-mode doctor                         check the installation
  scope-mode hook <${HOOK_NAMES.join("|")}>   (called by the agent, reads JSON on stdin)
`;

function flag(a: Args, name: string): string | undefined {
  const v = a.flags.get(name);
  return v && v.length ? v[v.length - 1] : undefined;
}

function intFlag(a: Args, name: string): number | undefined {
  const v = flag(a, name);
  if (v === undefined) return undefined;
  if (!/^\d+$/.test(v)) throw new UsageError(`--${name} must be a non-negative integer`);
  return Number(v);
}

class UsageError extends Error {}

function requireRoot(): string {
  const root = findRoot(process.cwd());
  if (!root) throw new UsageError("not inside a git repository (or a folder with .scope.json)");
  return root;
}

function out(s: string): void {
  process.stdout.write(s.endsWith("\n") ? s : s + "\n");
}

function cmdInit(a: Args): number {
  const root = findRoot(process.cwd()) ?? process.cwd();
  const p = join(root, CONFIG_FILE);
  if (existsSync(p) && !flag(a, "force")) {
    out(`${p} already exists (use --force to overwrite)`);
    return 1;
  }
  writeFileSync(p, exampleConfigText());
  out(`wrote ${p}\nedit allow/deny/budget/layers, then run: scope-mode setup`);
  return 0;
}

function cmdLock(a: Args): number {
  const root = requireRoot();
  const allow = a.flags.get("allow") ?? [];
  const deny = a.flags.get("deny") ?? [];
  const files = intFlag(a, "files");
  const lines = intFlag(a, "lines");
  if (allow.length === 0 && deny.length === 0 && files === undefined && lines === undefined) {
    throw new UsageError("lock needs at least one of --allow, --deny, --files, --lines");
  }
  const lock: Lock = { createdAt: Date.now() };
  if (allow.length) lock.allow = allow;
  if (deny.length) lock.deny = deny;
  if (files !== undefined) lock.files = files;
  if (lines !== undefined) lock.lines = lines;
  const store = Store.open(root, { create: true })!;
  store.setLock(lock);
  store.close();
  out(`locked ${root}`);
  if (lock.allow) out(`  allow: ${lock.allow.join(", ")}`);
  if (lock.deny) out(`  deny (added): ${lock.deny.join(", ")}`);
  if (files !== undefined) out(`  budget files: ${files}`);
  if (lines !== undefined) out(`  budget lines: ${lines}`);
  out("applies to every agent session in this repo until: scope-mode unlock");
  return 0;
}

function cmdUnlock(): number {
  const root = requireRoot();
  const store = Store.open(root, { create: false });
  const had = store?.clearLock() ?? false;
  store?.close();
  out(had ? "lock removed" : "no lock was set");
  return 0;
}

function describeRules(cfg: ScopeConfig): string[] {
  return [
    `  allow:  ${cfg.allow.length ? cfg.allow.join(", ") : "(everything not denied)"}`,
    `  deny:   ${cfg.deny.length ? cfg.deny.join(", ") : "(none)"} + ${CONFIG_FILE}`,
    `  budget: files ${cfg.budget.files ?? "-"}, lines ${cfg.budget.lines ?? "-"}`,
    ...cfg.layers.map((l) => `  layer:  ${l.from.join(", ")} may not import ${l.mayNotImport.join(", ")}`),
  ];
}

function cmdStatus(a: Args): number {
  const root = requireRoot();
  let config: ScopeConfig | undefined;
  let configErr: string | undefined;
  try {
    config = loadConfig(root);
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    configErr = e.message;
  }
  const store = Store.open(root, { create: false });
  const lock = store?.getLock();
  out(`scope-mode status: ${root}`);
  if (configErr) out(`  ${CONFIG_FILE} is INVALID: ${configErr}`);
  else if (!config && !lock) out(`  no ${CONFIG_FILE} and no lock: scope-mode is inactive here (run scope-mode init)`);
  const cfg = effectiveConfig(config, lock);
  out(`rules (${[config ? CONFIG_FILE : "", lock ? `lock since ${new Date(lock.createdAt).toISOString()}` : ""].filter(Boolean).join(" + ") || "none"}):`);
  for (const l of describeRules(cfg)) out(l);
  if (!store) {
    out("no agent session recorded yet");
    return 0;
  }
  try {
    const sessions = store.sessions();
    const wanted = flag(a, "session");
    const s = wanted ? sessions.find((x) => x.id === wanted) : sessions[0];
    if (!s) {
      out(wanted ? `session ${wanted} not found` : "no agent session recorded yet");
      return wanted ? 1 : 0;
    }
    const usage = computeUsage(root, store.baselines(s.id));
    out(`session ${s.id} (${s.agent}, started ${new Date(s.startedAt).toISOString()}, last seen ${new Date(s.lastSeen).toISOString()})`);
    out(`  files changed: ${usage.files.length}${cfg.budget.files !== undefined ? ` / ${cfg.budget.files}` : ""}`);
    out(`  lines changed: ${usage.lines}${cfg.budget.lines !== undefined ? ` / ${cfg.budget.lines}` : ""}`);
    for (const f of usage.files) out(`    ${f.path}  (${f.lines} lines)`);
    const vs = store.violations(s.id);
    out(`violations in this session: ${vs.length}`);
    for (const v of vs) {
      out(`  ${new Date(v.ts).toISOString()} [${v.phase}] ${v.tool} ${v.kind}: ${v.message}`);
    }
    if (sessions.length > 1) out(`(${sessions.length} sessions recorded; pick one with --session <id>)`);
  } finally {
    store.close();
  }
  return 0;
}

function cmdCheck(a: Args): number {
  const root = requireRoot();
  if (!isGitRepo(root)) throw new UsageError("check needs a git repository");
  let config: ScopeConfig | undefined;
  try {
    config = loadConfig(root);
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    out(`${CONFIG_FILE} is invalid: ${e.message}`);
    return 1;
  }
  if (!config) {
    out(`no ${CONFIG_FILE}: nothing to check`);
    return 0;
  }
  const r = runCheck(root, config, flag(a, "base"));
  if (flag(a, "json")) {
    out(JSON.stringify(r, null, 2));
    return r.findings.length ? 1 : 0;
  }
  out(`scope-mode check against ${r.base}: ${r.files.length} files, ${r.lines} lines changed`);
  for (const f of r.findings) out(`  x ${f.kind}: ${f.message}`);
  out(r.findings.length ? `${r.findings.length} violation(s)` : "ok: within scope");
  return r.findings.length ? 1 : 0;
}

function agentsFrom(a: Args, allowAll: boolean): AgentKind[] {
  const v = flag(a, "agent") ?? (allowAll ? "all" : "claude");
  if (v === "claude" || v === "codex") return [v];
  if (allowAll && v === "all") return ["claude", "codex"];
  throw new UsageError(`--agent must be claude${allowAll ? ", codex or all" : " or codex"}`);
}

function cmdSetup(a: Args): number {
  const [agent] = agentsFrom(a, false) as [AgentKind];
  const scope = (flag(a, "scope") ?? "user") as "user" | "project";
  if (scope !== "user" && scope !== "project") throw new UsageError("--scope must be user or project");
  const path = flag(a, "settings") ?? defaultSettingsPath(agent, scope, findRoot(process.cwd()) ?? process.cwd());
  const command = flag(a, "command") ?? defaultCommand();
  const dry = Boolean(flag(a, "dry-run"));
  const r = install(path, agent, command, dry);
  out(`${dry ? "plan (dry run, nothing written)" : "setup"} for ${agent}:`);
  out(describePlan(r));
  if (r.backup) out(`backup: ${r.backup}`);
  if (r.written) out("written.");
  if (agent === "codex") {
    out(
      "Codex hooks are off by default. Enable them with: codex features enable hooks\n" +
        "then review and trust the scope-mode hooks with /hooks inside codex.",
    );
  }
  if (!findRoot(process.cwd()) || !existsSync(join(findRoot(process.cwd())!, CONFIG_FILE))) {
    out(`next: scope-mode init (in your repo) to create ${CONFIG_FILE}`);
  }
  return 0;
}

function cmdUninstall(a: Args): number {
  const dry = Boolean(flag(a, "dry-run"));
  const explicit = flag(a, "settings");
  const agents = agentsFrom(a, true);
  const root = findRoot(process.cwd());
  const targets = explicit
    ? [explicit]
    : agents.flatMap((ag) => [defaultSettingsPath(ag, "user", root ?? process.cwd()), ...(root ? [defaultSettingsPath(ag, "project", root)] : [])]);
  for (const t of [...new Set(targets)]) {
    if (!existsSync(t)) continue;
    const r = uninstall(t, dry);
    out(describePlan(r));
    if (r.backup) out(`backup: ${r.backup}`);
  }
  if (flag(a, "purge-data") && root) {
    const dir = dirname(dbPath(root));
    if (dry) out(`would delete ${dir}`);
    else if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
      out(`deleted ${dir}`);
    }
  }
  return 0;
}

function cmdDoctor(): number {
  let fail = 0;
  const line = (ok: boolean | "warn", msg: string): void => {
    if (ok === false) fail++;
    out(`${ok === true ? "ok  " : ok === "warn" ? "warn" : "FAIL"} ${msg}`);
  };
  const [maj, min] = process.versions.node.split(".").map(Number) as [number, number];
  line(maj > MIN_NODE[0] || (maj === MIN_NODE[0] && min >= MIN_NODE[1]), `node ${process.versions.node} (need >= ${MIN_NODE.join(".")})`);
  try {
    line(true, `node:sqlite available (SQLite ${sqliteVersion()})`);
  } catch (e) {
    line(false, `node:sqlite: ${(e as Error).message}`);
  }
  const g = spawnSync("git", ["--version"], { encoding: "utf8" });
  line(g.status === 0, g.status === 0 ? g.stdout.trim() : "git not found (Bash detection and check need git)");
  line(true, `data dir: ${scopeHome()}`);
  const root = findRoot(process.cwd());
  if (!root) line("warn", "not inside a project");
  else {
    try {
      const c = loadConfig(root);
      line(c ? true : "warn", c ? `${join(root, CONFIG_FILE)} is valid` : `no ${CONFIG_FILE} in ${root} (scope-mode inactive here)`);
    } catch (e) {
      line(false, `${CONFIG_FILE}: ${(e as Error).message}`);
    }
    const store = Store.open(root, { create: false });
    const lock = store?.getLock();
    store?.close();
    if (lock) line(true, `lock active since ${new Date(lock.createdAt).toISOString()}`);
  }
  const claudePaths = [defaultSettingsPath("claude", "user", root ?? process.cwd())];
  if (root) claudePaths.push(defaultSettingsPath("claude", "project", root), join(root, ".claude", "settings.local.json"));
  const claudeHit = claudePaths.filter(hasOurs);
  line(claudeHit.length ? true : "warn", claudeHit.length ? `Claude Code hooks in ${claudeHit.join(", ")}` : "Claude Code hooks not installed (scope-mode setup)");
  const codexPaths = [defaultSettingsPath("codex", "user", root ?? process.cwd())];
  if (root) codexPaths.push(defaultSettingsPath("codex", "project", root));
  const codexHit = codexPaths.filter(hasOurs);
  line(codexHit.length ? true : "warn", codexHit.length ? `Codex hooks in ${codexHit.join(", ")}` : "Codex hooks not installed (scope-mode setup --agent codex)");
  if (codexHit.length) {
    const f = spawnSync("codex", ["features", "list"], { encoding: "utf8", timeout: 5000 });
    const row = f.status === 0 ? f.stdout.split("\n").find((l) => /^\s*hooks\s/.test(l)) : undefined;
    if (!row) line("warn", "could not read `codex features list`");
    else line(/\btrue\b/.test(row) ? true : "warn", `codex feature: ${row.trim().replace(/\s+/g, " ")}${/\btrue\b/.test(row) ? "" : " (run: codex features enable hooks)"}`);
  }
  if (defaultCommand() !== "scope-mode") line("warn", "scope-mode is not on PATH; setup will use an absolute node path");
  return fail ? 1 : 0;
}

export function main(argv: string[]): number {
  const a = parseArgs(argv);
  const [cmd, ...rest] = a.positional;
  if (flag(a, "version")) {
    out(version());
    return 0;
  }
  if (!cmd || cmd === "help" || flag(a, "help")) {
    out(HELP);
    return cmd || flag(a, "help") ? 0 : 1;
  }
  try {
    switch (cmd) {
      case "hook": {
        const name = rest[0] as HookName | undefined;
        if (!name || !HOOK_NAMES.includes(name)) throw new UsageError(`hook needs one of: ${HOOK_NAMES.join(", ")}`);
        return hookMain(name);
      }
      case "init":
        return cmdInit(a);
      case "lock":
        return cmdLock(a);
      case "unlock":
        return cmdUnlock();
      case "status":
        return cmdStatus(a);
      case "check":
        return cmdCheck(a);
      case "setup":
        return cmdSetup(a);
      case "uninstall":
        return cmdUninstall(a);
      case "doctor":
        return cmdDoctor();
      default:
        throw new UsageError(`unknown command: ${cmd}\n\n${HELP}`);
    }
  } catch (e) {
    if (e instanceof UsageError) {
      process.stderr.write(`scope-mode: ${e.message}\n`);
      return 2;
    }
    process.stderr.write(`scope-mode: ${(e as Error).message}\n`);
    return 1;
  }
}

process.exitCode = main(process.argv.slice(2));
