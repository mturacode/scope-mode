/**
 * `scope-mode check`: the same rules over a git diff (working tree +
 * untracked files vs a base revision), for CI and pre-commit hooks.
 */
import { resolve } from "node:path";
import { CONFIG_FILE, type ScopeConfig } from "./config.js";
import { fileDelta } from "./budget.js";
import { readDisk, notebookCode } from "./engine.js";
import { changedPaths, changedSince, hasHead, resolveRev, showAt } from "./git.js";
import { langOf } from "./imports.js";
import { checkLayers, checkPath, type Finding } from "./rules.js";
import { sha } from "./store.js";
import { isBinary } from "./budget.js";

export interface CheckResult {
  base: string;
  files: Array<{ path: string; lines: number }>;
  lines: number;
  findings: Finding[];
}

export function runCheck(root: string, cfg: ScopeConfig, baseRef?: string): CheckResult {
  let base: string | undefined;
  let paths: string[] | undefined;
  if (baseRef) {
    base = resolveRev(root, baseRef);
    if (!base) throw new Error(`unknown revision: ${baseRef}`);
    paths = changedSince(root, base);
  } else if (hasHead(root)) {
    base = "HEAD";
    paths = changedSince(root, "HEAD");
  } else {
    paths = changedPaths(root);
  }
  if (paths === undefined) throw new Error("git failed; is this a git repository?");

  const findings: Finding[] = [];
  const files: Array<{ path: string; lines: number }> = [];
  for (const rel of paths.sort()) {
    // The rules file itself is human-owned: changing it in a commit is a review question
    // (protect it with CODEOWNERS), not a scope violation, and it does not use budget.
    if (rel === CONFIG_FILE) continue;
    const before = base ? showAt(root, rel, base) : null;
    const cur = readDisk(root, rel);
    const delta = fileDelta({ path: rel, existed: before !== null, content: before, hash: before ? sha(before) : null, source: "head" }, cur);
    if (delta === undefined) continue;
    files.push({ path: rel, lines: delta });
    const pf = checkPath(rel, cfg);
    if (pf) {
      findings.push(pf);
      continue;
    }
    if (cur !== null && !isBinary(cur) && cfg.layers.length > 0) {
      const baseText = before && !isBinary(before) ? before.toString("utf8") : null;
      if (/\.ipynb$/i.test(rel)) {
        findings.push(...checkLayers(root, rel, resolve(root, rel).replace(/\.ipynb$/i, ".py"), notebookCode(cur), notebookCode(before), cfg));
      } else if (langOf(rel)) {
        findings.push(...checkLayers(root, rel, resolve(root, rel), cur.toString("utf8"), baseText, cfg));
      }
    }
  }
  const lines = files.reduce((s, f) => s + f.lines, 0);
  if (cfg.budget.files !== undefined && files.length > cfg.budget.files) {
    findings.push({ kind: "budget-files", path: "", message: `${files.length} files changed, budget is ${cfg.budget.files}` });
  }
  if (cfg.budget.lines !== undefined && lines > cfg.budget.lines) {
    findings.push({ kind: "budget-lines", path: "", message: `${lines} lines changed, budget is ${cfg.budget.lines}` });
  }
  // Rule messages are written for agents ("ask the user"); fine for humans too.
  return { base: base ?? "(no commits)", files, lines, findings };
}
