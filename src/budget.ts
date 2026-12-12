/**
 * Budget math: how many files and lines a session has changed relative to
 * its baseline, and what a pending write would do to those numbers.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sha, type Baseline } from "./store.js";

export function isBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function splitLines(s: string): string[] {
  if (s === "") return [];
  const lines = s.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * Lines added + lines removed between two texts, close to `git diff --numstat`.
 * Common prefix and suffix are skipped, the middle is compared as a multiset
 * of lines. A modified line counts 2 (one removed, one added), like git. A
 * line moved inside the changed region counts 0, where git would count 2; this
 * keeps the math O(n) for large files.
 */
export function lineDelta(before: string, after: string): number {
  if (before === after) return 0;
  const a = splitLines(before);
  const b = splitLines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const counts = new Map<string, number>();
  for (let i = start; i < endA; i++) counts.set(a[i]!, (counts.get(a[i]!) ?? 0) + 1);
  let added = 0;
  for (let i = start; i < endB; i++) {
    const c = counts.get(b[i]!) ?? 0;
    if (c > 0) counts.set(b[i]!, c - 1);
    else added++;
  }
  let removed = 0;
  for (const c of counts.values()) removed += c;
  // A missing final newline changes the last line in git's eyes.
  if (added === 0 && removed === 0 && before !== after) return 2;
  return added + removed;
}

export interface FileUsage {
  path: string;
  lines: number;
}

export interface Usage {
  files: FileUsage[];
  lines: number;
}

/** What the file will contain: Buffer/string = content, null = deleted, undefined = unknown. */
export type Projected = Buffer | string | null | undefined;

function readDisk(root: string, rel: string): Buffer | null {
  try {
    return readFileSync(join(root, rel));
  } catch {
    return null;
  }
}

export function fileDelta(base: Baseline, current: Buffer | string | null): number | undefined {
  const cur = typeof current === "string" ? Buffer.from(current, "utf8") : current;
  if (!base.existed && cur === null) return undefined;
  if (base.existed && cur !== null && base.hash === sha(cur)) return undefined;
  // Changed. Count lines when both sides are text we still have.
  const oldBuf = base.existed ? base.content : Buffer.alloc(0);
  const newBuf = cur ?? Buffer.alloc(0);
  if (oldBuf === null || isBinary(oldBuf) || isBinary(newBuf)) return 0;
  return lineDelta(oldBuf.toString("utf8"), newBuf.toString("utf8"));
}

/**
 * Usage for the given baselines against disk, with `overrides` replacing the
 * disk content of specific paths (the pending write). An override of
 * `undefined` means "will change, content unknown": counted as a changed file
 * whose line delta stays at its current value.
 */
export function computeUsage(root: string, baselines: Baseline[], overrides: Map<string, Projected> = new Map()): Usage {
  const files: FileUsage[] = [];
  for (const b of baselines) {
    let lines: number | undefined;
    if (overrides.has(b.path)) {
      const o = overrides.get(b.path);
      if (o === undefined) {
        lines = fileDelta(b, readDisk(root, b.path)) ?? 0;
      } else {
        lines = fileDelta(b, o);
      }
    } else {
      lines = fileDelta(b, readDisk(root, b.path));
    }
    if (lines !== undefined) files.push({ path: b.path, lines });
  }
  return { files, lines: files.reduce((s, f) => s + f.lines, 0) };
}

export interface BudgetLimits {
  files?: number;
  lines?: number;
}

export interface BudgetFinding {
  kind: "budget-files" | "budget-lines";
  message: string;
}

/**
 * Deny only when the projected usage is over a limit AND the write makes it
 * worse. Writes that shrink usage (reverts) are always allowed so an agent
 * that is over budget can still clean up.
 */
export function judgeBudget(limits: BudgetLimits, before: Usage, after: Usage, path: string): BudgetFinding[] {
  const out: BudgetFinding[] = [];
  if (limits.files !== undefined && after.files.length > limits.files && after.files.length > before.files.length) {
    const others = before.files.map((f) => f.path).slice(0, 8);
    out.push({
      kind: "budget-files",
      message:
        `${path} would be changed file #${after.files.length}, budget is ${limits.files} files ` +
        `(already changed: ${others.join(", ")}${before.files.length > 8 ? ", ..." : ""}). ` +
        `Finish within the files already touched, or ask the user to raise it with scope-mode lock --files N`,
    });
  }
  if (limits.lines !== undefined && after.lines > limits.lines && after.lines > before.lines) {
    out.push({
      kind: "budget-lines",
      message:
        `this change to ${path} brings the session to ${after.lines} changed lines, budget is ${limits.lines} ` +
        `(was ${before.lines}). Make a smaller change, or ask the user to raise it with scope-mode lock --lines N`,
    });
  }
  return out;
}
