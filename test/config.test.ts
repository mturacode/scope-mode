import { describe, expect, it } from "vitest";
import { ConfigError, effectiveConfig, exampleConfigText, findRoot, parseConfig } from "../src/config.js";
import { tempDir, writeFiles } from "./helpers.js";
import { join } from "node:path";
import { mkdirSync } from "node:fs";

describe("parseConfig", () => {
  it("parses a full config and accepts string shorthands", () => {
    const c = parseConfig(JSON.stringify({ allow: "src/**", deny: [".env*"], budget: { files: 3, lines: 100 }, layers: [{ from: "src/ui/**", mayNotImport: "src/db/**" }] }));
    expect(c).toEqual({ allow: ["src/**"], deny: [".env*"], budget: { files: 3, lines: 100 }, layers: [{ from: ["src/ui/**"], mayNotImport: ["src/db/**"] }] });
  });

  it("ignores $-prefixed keys everywhere", () => {
    expect(() => parseConfig(JSON.stringify({ $comment: "x", $schema: "y", layers: [{ $comment: "z", from: "a", mayNotImport: "b" }] }))).not.toThrow();
  });

  it("rejects unknown keys, bad JSON and bad values with a precise message", () => {
    expect(() => parseConfig("{")).toThrow(ConfigError);
    expect(() => parseConfig(JSON.stringify({ alow: ["x"] }))).toThrow(/unknown key "alow"/);
    expect(() => parseConfig(JSON.stringify({ budget: { files: -1 } }))).toThrow(/budget.files/);
    expect(() => parseConfig(JSON.stringify({ budget: { files: 1.5 } }))).toThrow(/budget.files/);
    expect(() => parseConfig(JSON.stringify({ budget: { file: 1 } }))).toThrow(/unknown key "file" in budget/);
    expect(() => parseConfig(JSON.stringify({ allow: [""] }))).toThrow(/allow/);
    expect(() => parseConfig(JSON.stringify({ layers: [{ from: "a" }] }))).toThrow(/needs both/);
    expect(() => parseConfig("[]")).toThrow(/object/);
  });

  it("the init example is valid", () => {
    const c = parseConfig(exampleConfigText());
    expect(c.deny).toContain(".env*");
    expect(c.deny).toContain("**/migrations/**");
    expect(c.deny).toContain(".github/workflows/**");
    expect(c.deny).toContain("pnpm-lock.yaml");
  });
});

describe("effectiveConfig", () => {
  const base = parseConfig(JSON.stringify({ allow: ["src/**"], deny: ["a"], budget: { files: 10, lines: 500 } }));
  it("lock replaces allow and budget fields, unions deny", () => {
    expect(effectiveConfig(base, { allow: ["src/auth/**"], deny: ["b"], files: 2, createdAt: 0 })).toEqual({
      allow: ["src/auth/**"],
      deny: ["a", "b"],
      budget: { files: 2, lines: 500 },
      layers: [],
    });
  });
  it("lock without allow keeps config allow", () => {
    expect(effectiveConfig(base, { lines: 5, createdAt: 0 }).allow).toEqual(["src/**"]);
  });
  it("no config, lock only", () => {
    expect(effectiveConfig(undefined, { allow: ["x/**"], createdAt: 0 }).allow).toEqual(["x/**"]);
  });
});

describe("findRoot", () => {
  it("walks up to .git and handles paths that do not exist yet", () => {
    const root = tempDir();
    mkdirSync(join(root, ".git"));
    writeFiles(root, { "a/b/c.txt": "" });
    expect(findRoot(join(root, "a", "b"))).toBe(root);
    expect(findRoot(join(root, "a", "b", "c.txt"))).toBe(root);
    expect(findRoot(join(root, "new", "dir", "file.ts"))).toBe(root);
  });
});
