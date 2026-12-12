import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hasOurs, install, OUR_COMMAND, uninstall } from "../src/setup.js";
import { cli } from "./cli-helpers.js";
import { tempDir } from "./helpers.js";

const EXISTING = {
  model: "opus",
  permissions: { allow: ["Bash(git status)"] },
  hooks: {
    PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "my-linter --pre" }] }],
    Stop: [{ hooks: [{ type: "command", command: "notify-done" }] }],
  },
};

function settingsFile(content: unknown = EXISTING): string {
  const dir = tempDir();
  const p = join(dir, "settings.json");
  writeFileSync(p, JSON.stringify(content, null, 2));
  return p;
}

describe("setup install/uninstall on a temp settings file", () => {
  it("adds our hooks, preserves everything else, writes a backup", () => {
    const p = settingsFile();
    const r = install(p, "claude", "scope-mode", false);
    expect(r.written).toBe(true);
    expect(r.backup && JSON.parse(readFileSync(r.backup, "utf8"))).toEqual(EXISTING);
    const s = JSON.parse(readFileSync(p, "utf8"));
    expect(s.model).toBe("opus");
    expect(s.permissions).toEqual(EXISTING.permissions);
    expect(s.hooks.Stop).toEqual(EXISTING.hooks.Stop);
    expect(s.hooks.PreToolUse).toEqual([
      EXISTING.hooks.PreToolUse[0],
      { matcher: "Edit|Write|MultiEdit|NotebookEdit", hooks: [{ type: "command", command: "scope-mode hook claude-pre", timeout: 10 }] },
    ]);
    expect(s.hooks.PostToolUse).toEqual([{ matcher: "Bash", hooks: [{ type: "command", command: "scope-mode hook claude-post", timeout: 10 }] }]);
    expect(s.hooks.SessionStart).toEqual([{ hooks: [{ type: "command", command: "scope-mode hook session-start", timeout: 10 }] }]);
    expect(hasOurs(p)).toBe(true);
  });

  it("is idempotent: a second run changes nothing and makes no backup", () => {
    const p = settingsFile();
    install(p, "claude", "scope-mode", false);
    const before = readFileSync(p, "utf8");
    const files = readdirSync(join(p, "..")).length;
    const r = install(p, "claude", "scope-mode", false);
    expect(r).toMatchObject({ changed: false, written: false });
    expect(readFileSync(p, "utf8")).toBe(before);
    expect(readdirSync(join(p, "..")).length).toBe(files);
  });

  it("replaces our entry when the command changes, without duplicating", () => {
    const p = settingsFile();
    install(p, "claude", "scope-mode", false);
    install(p, "claude", '"/usr/bin/node" "/opt/lib/node_modules/scope-mode/dist/cli.js"', false);
    const s = JSON.parse(readFileSync(p, "utf8"));
    expect(s.hooks.PreToolUse).toHaveLength(2);
    expect(s.hooks.PreToolUse[1].hooks[0].command).toBe('"/usr/bin/node" "/opt/lib/node_modules/scope-mode/dist/cli.js" hook claude-pre');
  });

  it("dry run writes nothing", () => {
    const p = settingsFile();
    const before = readFileSync(p, "utf8");
    const r = install(p, "claude", "scope-mode", true);
    expect(r).toMatchObject({ changed: true, written: false });
    expect(r.backup).toBeUndefined();
    expect(readFileSync(p, "utf8")).toBe(before);
  });

  it("creates a missing file without a backup", () => {
    const p = join(tempDir(), "nested", "hooks.json");
    const r = install(p, "codex", "scope-mode", false);
    expect(r.written).toBe(true);
    expect(r.backup).toBeUndefined();
    const s = JSON.parse(readFileSync(p, "utf8"));
    expect(s.hooks.PreToolUse[0]).toEqual({ matcher: "^apply_patch$", hooks: [{ type: "command", command: "scope-mode hook codex-pre", timeout: 10 }] });
  });

  it("uninstall removes only our entries and restores the original shape", () => {
    const p = settingsFile();
    install(p, "claude", "scope-mode", false);
    uninstall(p, false);
    expect(JSON.parse(readFileSync(p, "utf8"))).toEqual(EXISTING);
    expect(hasOurs(p)).toBe(false);
  });

  it("refuses to touch invalid JSON", () => {
    const p = join(tempDir(), "settings.json");
    writeFileSync(p, "{ broken");
    expect(() => install(p, "claude", "scope-mode", false)).toThrow(/not valid JSON/);
    expect(readFileSync(p, "utf8")).toBe("{ broken");
  });

  it("does not mistake other tools' hooks for ours", () => {
    expect(OUR_COMMAND.test("scope-mode hook claude-pre")).toBe(true);
    expect(OUR_COMMAND.test('"/n/node" "/x/node_modules/scope-mode/dist/cli.js" hook codex-post')).toBe(true);
    expect(OUR_COMMAND.test("other-tool hook claude-pre")).toBe(false);
    expect(OUR_COMMAND.test("scope-mode-like-thing --pre")).toBe(false);
  });

  it("CLI setup --settings --dry-run prints a plan and writes nothing", () => {
    const p = settingsFile();
    const before = readFileSync(p, "utf8");
    const dir = tempDir();
    const r = cli(["setup", "--settings", p, "--dry-run", "--command", "scope-mode"], { cwd: dir, home: dir });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("plan (dry run, nothing written)");
    expect(r.stdout).toContain("PreToolUse: scope-mode hooks 0 -> 1");
    expect(readFileSync(p, "utf8")).toBe(before);
    const real = cli(["setup", "--settings", p, "--command", "scope-mode", "--agent", "codex"], { cwd: dir, home: dir });
    expect(real.stdout).toContain("codex features enable hooks");
    expect(cli(["uninstall", "--settings", p], { cwd: dir, home: dir }).status).toBe(0);
    expect(JSON.parse(readFileSync(p, "utf8"))).toEqual(EXISTING);
    expect(existsSync(p)).toBe(true);
  });
});
