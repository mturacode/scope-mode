/** Path and layer rules. Pure functions over repo-relative POSIX paths. */
import { BUILTIN_DENY, CONFIG_FILE, type ScopeConfig } from "./config.js";
import { firstMatch, matchGlob } from "./glob.js";
import { resolveImports } from "./imports.js";

export type ViolationKind = "deny" | "allow" | "layer" | "budget-files" | "budget-lines" | "config";

export interface Finding {
  kind: ViolationKind;
  path: string;
  message: string;
}

function list(globs: string[]): string {
  const shown = globs.slice(0, 6).join(", ");
  return `[${shown}${globs.length > 6 ? ", ..." : ""}]`;
}

export function checkPath(rel: string, cfg: ScopeConfig): Finding | undefined {
  if (firstMatch(rel, BUILTIN_DENY)) {
    return {
      kind: "deny",
      path: rel,
      message: `${rel} holds the scope rules and is never edited by the agent; ask the user to change ${CONFIG_FILE}`,
    };
  }
  const denied = firstMatch(rel, cfg.deny);
  if (denied) {
    return {
      kind: "deny",
      path: rel,
      message: `${rel} matches deny "${denied}"; do not touch it. If the task really needs it, stop and ask the user`,
    };
  }
  if (cfg.allow.length > 0 && !firstMatch(rel, cfg.allow)) {
    return {
      kind: "allow",
      path: rel,
      message: `${rel} is outside allow ${list(cfg.allow)}; ask the user or widen scope with scope-mode lock --allow '<glob>'`,
    };
  }
  return undefined;
}

export interface ForbiddenImport {
  spec: string;
  target: string;
  rule: { from: string[]; mayNotImport: string[] };
  glob: string;
}

/** Forbidden imports in `content` for the file at `rel` (all of them, old and new). */
export function forbiddenImports(root: string, rel: string, fileAbs: string, content: string, cfg: ScopeConfig): ForbiddenImport[] {
  const rules = cfg.layers.filter((l) => l.from.some((g) => matchGlob(rel, g)));
  if (rules.length === 0) return [];
  const imports = resolveImports(root, fileAbs, content);
  const out: ForbiddenImport[] = [];
  for (const imp of imports) {
    for (const rule of rules) {
      let hit: ForbiddenImport | undefined;
      for (const cand of imp.candidates) {
        const glob = firstMatch(cand, rule.mayNotImport);
        if (glob) {
          hit = { spec: imp.spec, target: cand, rule, glob };
          break;
        }
      }
      if (hit) {
        out.push(hit);
        break;
      }
    }
  }
  return out;
}

function importKey(f: ForbiddenImport): string {
  return `${f.spec}\u0000${f.target}`;
}

/**
 * Layer findings for a pending write: only imports that are forbidden in the
 * new content and were not already present in the baseline content, so an
 * agent is never blocked by a violation that predates it.
 */
export function checkLayers(
  root: string,
  rel: string,
  fileAbs: string,
  newContent: string,
  baselineContent: string | null,
  cfg: ScopeConfig,
): Finding[] {
  const now = forbiddenImports(root, rel, fileAbs, newContent, cfg);
  if (now.length === 0) return [];
  const before = new Set(baselineContent === null ? [] : forbiddenImports(root, rel, fileAbs, baselineContent, cfg).map(importKey));
  return now
    .filter((f) => !before.has(importKey(f)))
    .map((f) => ({
      kind: "layer" as const,
      path: rel,
      message:
        `${rel} may not import "${f.spec}" (${f.target} matches mayNotImport "${f.glob}" for layer ${list(f.rule.from)}); ` +
        `go through an allowed module, or ask the user`,
    }));
}
