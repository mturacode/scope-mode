import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const CONFIG_FILE = ".scope.json";

export interface LayerRule {
  from: string[];
  mayNotImport: string[];
}

export interface Budget {
  files?: number;
  lines?: number;
}

export interface ScopeConfig {
  allow: string[];
  deny: string[];
  budget: Budget;
  layers: LayerRule[];
}

export interface Lock {
  allow?: string[];
  deny?: string[];
  files?: number;
  lines?: number;
  createdAt: number;
}

/** Paths the agent may never edit, whatever the config says. */
export const BUILTIN_DENY = [`/${CONFIG_FILE}`];

export const SUGGESTED_DENY = [
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "bun.lock",
  "Cargo.lock",
  "poetry.lock",
  "uv.lock",
  "Gemfile.lock",
  "composer.lock",
  "go.sum",
  "**/migrations/**",
  ".env*",
  ".github/workflows/**",
];

export class ConfigError extends Error {}

/**
 * Nearest ancestor of `start` that contains `.git` (dir or file, so worktrees
 * work) or `.scope.json`. Pure fs walk: no git subprocess on the hot path.
 */
export function findRoot(start: string): string | undefined {
  let dir = resolve(start);
  try {
    if (!statSync(dir).isDirectory()) dir = dirname(dir);
  } catch {
    dir = dirname(dir);
    // Walk up until an existing directory (new files live in new folders).
    while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
  }
  for (;;) {
    if (existsSync(join(dir, ".git")) || existsSync(join(dir, CONFIG_FILE))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function strArray(v: unknown, field: string): string[] {
  if (v === undefined) return [];
  if (typeof v === "string") return [v];
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string" && x.trim() !== "")) {
    throw new ConfigError(`${field} must be a string or an array of non-empty strings`);
  }
  return v as string[];
}

function posInt(v: unknown, field: string): number | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
    throw new ConfigError(`${field} must be a non-negative integer`);
  }
  return v;
}

function rejectUnknown(obj: Record<string, unknown>, known: string[], where: string): void {
  for (const k of Object.keys(obj)) {
    if (k.startsWith("$")) continue; // "$comment", "$schema"
    if (!known.includes(k)) {
      throw new ConfigError(`unknown key "${k}" in ${where} (known: ${known.join(", ")})`);
    }
  }
}

export function parseConfig(text: string): ScopeConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new ConfigError(`${CONFIG_FILE} is not valid JSON: ${(e as Error).message}`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ConfigError(`${CONFIG_FILE} must be a JSON object`);
  }
  const obj = raw as Record<string, unknown>;
  rejectUnknown(obj, ["allow", "deny", "budget", "layers"], CONFIG_FILE);

  const budgetRaw = obj.budget ?? {};
  if (typeof budgetRaw !== "object" || budgetRaw === null || Array.isArray(budgetRaw)) {
    throw new ConfigError("budget must be an object like { \"files\": 10, \"lines\": 400 }");
  }
  rejectUnknown(budgetRaw as Record<string, unknown>, ["files", "lines"], "budget");
  const b = budgetRaw as Record<string, unknown>;
  const budget: Budget = {};
  const files = posInt(b.files, "budget.files");
  const lines = posInt(b.lines, "budget.lines");
  if (files !== undefined) budget.files = files;
  if (lines !== undefined) budget.lines = lines;

  const layersRaw = obj.layers ?? [];
  if (!Array.isArray(layersRaw)) throw new ConfigError("layers must be an array");
  const layers = layersRaw.map((l, i) => {
    if (typeof l !== "object" || l === null || Array.isArray(l)) {
      throw new ConfigError(`layers[${i}] must be an object`);
    }
    const lo = l as Record<string, unknown>;
    rejectUnknown(lo, ["from", "mayNotImport"], `layers[${i}]`);
    const from = strArray(lo.from, `layers[${i}].from`);
    const mayNotImport = strArray(lo.mayNotImport, `layers[${i}].mayNotImport`);
    if (from.length === 0 || mayNotImport.length === 0) {
      throw new ConfigError(`layers[${i}] needs both "from" and "mayNotImport"`);
    }
    return { from, mayNotImport };
  });

  return {
    allow: strArray(obj.allow, "allow"),
    deny: strArray(obj.deny, "deny"),
    budget,
    layers,
  };
}

export function loadConfig(root: string): ScopeConfig | undefined {
  const p = join(root, CONFIG_FILE);
  if (!existsSync(p)) return undefined;
  return parseConfig(readFileSync(p, "utf8"));
}

export const EMPTY_CONFIG: ScopeConfig = { allow: [], deny: [], budget: {}, layers: [] };

/**
 * Effective rules: a lock replaces `allow` and budget fields it sets; its
 * `deny` is added to the config's (a lock never weakens a deny).
 */
export function effectiveConfig(config: ScopeConfig | undefined, lock: Lock | undefined): ScopeConfig {
  const base = config ?? EMPTY_CONFIG;
  if (!lock) return base;
  const budget: Budget = { ...base.budget };
  if (lock.files !== undefined) budget.files = lock.files;
  if (lock.lines !== undefined) budget.lines = lock.lines;
  return {
    allow: lock.allow && lock.allow.length > 0 ? lock.allow : base.allow,
    deny: [...new Set([...base.deny, ...(lock.deny ?? [])])],
    budget,
    layers: base.layers,
  };
}

export function exampleConfigText(): string {
  const example = {
    $comment: [
      "scope-mode rules. Paths are repo-relative globs.",
      "allow: globs the agent may write. Empty or missing = everything not denied.",
      "deny: globs it may never touch. A glob without '/' matches at any depth (.env* matches config/.env.local).",
      "budget: max files / lines changed in one agent session, measured against the session baseline.",
      "layers: import rules checked on the content the agent is about to write (regex-based, see README).",
      "Keys starting with '$' are ignored. Per-session override: scope-mode lock --allow 'src/auth/**' --files 5",
    ],
    allow: ["src/**", "test/**", "tests/**"],
    deny: SUGGESTED_DENY,
    budget: { files: 15, lines: 600 },
    layers: [
      {
        $comment: "UI code must go through the API layer, never straight to the database.",
        from: "src/ui/**",
        mayNotImport: ["src/db/**"],
      },
    ],
  };
  return JSON.stringify(example, null, 2) + "\n";
}
