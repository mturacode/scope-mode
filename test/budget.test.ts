import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeUsage, fileDelta, isBinary, judgeBudget, lineDelta } from "../src/budget.js";
import { sha, type Baseline } from "../src/store.js";
import { tempDir, writeFiles } from "./helpers.js";

const base = (path: string, content: string | null): Baseline => ({
  path,
  existed: content !== null,
  content: content === null ? null : Buffer.from(content),
  hash: content === null ? null : sha(content),
  source: "first-touch",
});

describe("lineDelta (added + removed, like git numstat)", () => {
  it("is 0 for identical text", () => expect(lineDelta("a\nb\n", "a\nb\n")).toBe(0));
  it("counts added lines", () => expect(lineDelta("a\n", "a\nb\nc\n")).toBe(2));
  it("counts removed lines", () => expect(lineDelta("a\nb\nc\n", "a\n")).toBe(2));
  it("counts a modified line as 2", () => expect(lineDelta("a\nb\nc\n", "a\nB\nc\n")).toBe(2));
  it("counts a new file", () => expect(lineDelta("", "1\n2\n3\n")).toBe(3));
  it("counts a deleted file", () => expect(lineDelta("1\n2\n", "")).toBe(2));
  it("counts a lost trailing newline as one changed line", () => expect(lineDelta("a\nb\n", "a\nb")).toBe(2));
  it("handles duplicate lines as a multiset", () => expect(lineDelta("x\nx\nx\n", "x\n")).toBe(2));
  it("handles large inputs linearly", () => {
    const big = Array.from({ length: 200_000 }, (_, i) => `line ${i}`).join("\n");
    const t = performance.now();
    expect(lineDelta(big, big.replace("line 100000", "changed"))).toBe(2);
    expect(performance.now() - t).toBeLessThan(2000);
  });
});

describe("fileDelta", () => {
  it("undefined when unchanged or still absent", () => {
    expect(fileDelta(base("a", "x\n"), Buffer.from("x\n"))).toBeUndefined();
    expect(fileDelta(base("a", null), null)).toBeUndefined();
  });
  it("binary files count as a changed file with 0 lines", () => {
    expect(isBinary(Buffer.from([1, 0, 2]))).toBe(true);
    expect(fileDelta(base("a.bin", "x"), Buffer.from([0, 1]))).toBe(0);
  });
  it("too-large baselines (content not kept) count 0 lines", () => {
    const b = { ...base("big", "x\n"), content: null };
    expect(fileDelta(b, "y\n")).toBe(0);
  });
});

describe("computeUsage", () => {
  it("compares baselines with disk and applies overrides", () => {
    const root = tempDir();
    writeFiles(root, { "a.ts": "1\n2\n", "b.ts": "same\n" });
    const baselines = [base("a.ts", "1\n"), base("b.ts", "same\n"), base("c.ts", null)];
    expect(computeUsage(root, baselines)).toEqual({ files: [{ path: "a.ts", lines: 1 }], lines: 1 });
    const after = computeUsage(root, baselines, new Map([["c.ts", "new\nfile\n"]]));
    expect(after.files.map((f) => f.path)).toEqual(["a.ts", "c.ts"]);
    expect(after.lines).toBe(3);
    // reverting a.ts via override removes it from usage
    expect(computeUsage(root, baselines, new Map([["a.ts", "1\n"]])).files).toEqual([]);
  });

  it("an unknown override counts the file with its current delta", () => {
    const root = tempDir();
    writeFileSync(join(root, "n.ipynb"), "{}");
    const u = computeUsage(root, [base("n.ipynb", "{}")], new Map([["n.ipynb", undefined]]));
    expect(u.files).toEqual([{ path: "n.ipynb", lines: 0 }]);
  });
});

describe("judgeBudget", () => {
  const u = (n: number, lines = 0) => ({ files: Array.from({ length: n }, (_, i) => ({ path: `f${i}`, lines: 0 })), lines });
  it("denies the file that goes over the file budget", () => {
    const f = judgeBudget({ files: 3 }, u(3), u(4), "f3");
    expect(f).toHaveLength(1);
    expect(f[0]!.kind).toBe("budget-files");
    expect(f[0]!.message).toContain("changed file #4, budget is 3 files");
  });
  it("allows reaching the budget exactly", () => expect(judgeBudget({ files: 3 }, u(2), u(3), "x")).toEqual([]));
  it("allows edits to already-changed files when over budget (no increase)", () => expect(judgeBudget({ files: 1 }, u(2), u(2), "x")).toEqual([]));
  it("allows reverts that shrink usage", () => expect(judgeBudget({ files: 1, lines: 5 }, u(3, 50), u(2, 40), "x")).toEqual([]));
  it("denies line growth over the line budget", () => {
    const f = judgeBudget({ lines: 10 }, u(1, 8), u(1, 12), "a.ts");
    expect(f.map((x) => x.kind)).toEqual(["budget-lines"]);
  });
  it("no limits, no findings", () => expect(judgeBudget({}, u(0), u(100, 1e6), "x")).toEqual([]));
});
