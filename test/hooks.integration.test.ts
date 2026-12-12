/**
 * Integration tests: spawn the built hook binary with hook JSON shaped like the documented
 * Claude Code / Codex payloads (https://code.claude.com/docs/en/hooks,
 * https://developers.openai.com/codex/hooks), in a temp git repo with a temp SCOPE_MODE_HOME.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { cli, parsePre } from "./cli-helpers.js";
import { gitRepo, tempDir, writeFiles } from "./helpers.js";

const SCOPE = {
  allow: ["src/auth/**", "src/ui/**", "test/**"],
  deny: ["**/migrations/**", ".env*"],
  budget: { files: 3, lines: 200 },
  layers: [{ from: "src/ui/**", mayNotImport: ["src/db/**"] }],
};

let root: string;
let home: string;
let session = 0;
let sid: string;

beforeEach(() => {
  root = gitRepo({
    ".scope.json": JSON.stringify(SCOPE, null, 2),
    "src/auth/login.ts": "export function login() {\n  return true;\n}\n",
    "src/db/client.ts": "export const db = {};\n",
    "src/ui/Button.tsx": "export const Button = () => null;\n",
    "README.md": "# demo\n",
  });
  home = tempDir("scope-mode-home-");
  sid = `test-session-${++session}`;
  // Like Claude Code: SessionStart fires before any tool call, so the baseline
  // is the tree as it was when the session began.
  const r = cli(["hook", "session-start"], {
    cwd: root,
    home,
    input: JSON.stringify({ session_id: sid, transcript_path: "/dev/null", cwd: root, hook_event_name: "SessionStart", source: "startup" }),
  });
  expect(r).toMatchObject({ status: 0, stdout: "" });
});

function claudePre(tool: string, toolInput: Record<string, unknown>) {
  const input = {
    session_id: sid,
    transcript_path: "/dev/null",
    cwd: root,
    permission_mode: "default",
    hook_event_name: "PreToolUse",
    tool_name: tool,
    tool_input: toolInput,
    tool_use_id: "toolu_test",
  };
  const r = cli(["hook", "claude-pre"], { cwd: root, home, input: JSON.stringify(input) });
  expect(r.status).toBe(0);
  return parsePre(r.stdout);
}

function claudePostBash(command: string) {
  const input = {
    session_id: sid,
    transcript_path: "/dev/null",
    cwd: root,
    permission_mode: "default",
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_input: { command, description: "test" },
    tool_response: { stdout: "", stderr: "", interrupted: false },
    tool_use_id: "toolu_test",
  };
  const r = cli(["hook", "claude-post"], { cwd: root, home, input: JSON.stringify(input) });
  expect(r.status).toBe(0);
  return r.stdout.trim() === "" ? undefined : (JSON.parse(r.stdout) as { decision: string; reason: string; hookSpecificOutput: { hookEventName: string; additionalContext: string } });
}

describe("Claude Code PreToolUse", () => {
  it("allowed edit passes silently (no output = normal permission flow)", () => {
    const d = claudePre("Edit", {
      file_path: join(root, "src/auth/login.ts"),
      old_string: "return true;",
      new_string: "return false;",
      replace_all: false,
    });
    expect(d).toEqual({});
  });

  it("denies a path outside allow with an actionable reason", () => {
    const d = claudePre("Write", { file_path: join(root, "src/db/client.ts"), content: "export const db = 1;\n" });
    expect(d.decision).toBe("deny");
    expect(d.reason).toBe("scope-mode: src/db/client.ts is outside allow [src/auth/**, src/ui/**, test/**]; ask the user or widen scope with scope-mode lock --allow '<glob>'");
  });

  it("denies a deny-listed path even inside allow", () => {
    const d = claudePre("Write", { file_path: join(root, "src/auth/migrations/001.sql"), content: "drop table x;" });
    expect(d.decision).toBe("deny");
    expect(d.reason).toContain('matches deny "**/migrations/**"');
  });

  it("denies edits to .scope.json itself", () => {
    const d = claudePre("Edit", { file_path: join(root, ".scope.json"), old_string: '"files": 3', new_string: '"files": 300' });
    expect(d.decision).toBe("deny");
    expect(d.reason).toContain(".scope.json");
  });

  it("denies a new layer-violating import computed from the Edit result", () => {
    const d = claudePre("Edit", {
      file_path: join(root, "src/ui/Button.tsx"),
      old_string: "export const Button",
      new_string: 'import { db } from "../db/client";\nexport const Button',
    });
    expect(d.decision).toBe("deny");
    expect(d.reason).toContain(`src/ui/Button.tsx may not import "../db/client"`);
  });

  it("applies the Edit exactly like the tool: a non-unique old_string is not evaluated as content", () => {
    writeFileSync(join(root, "src/ui/Button.tsx"), "a\na\n");
    // The tool itself would reject this edit, so scope-mode only applies path rules.
    const d = claudePre("Edit", { file_path: join(root, "src/ui/Button.tsx"), old_string: "a", new_string: 'import "../db/client";' });
    expect(d).toEqual({});
  });

  it("denies the Nth file once the file budget is exceeded, then allows edits to already-changed files", () => {
    for (const n of [1, 2, 3]) {
      const p = join(root, `src/auth/f${n}.ts`);
      expect(claudePre("Write", { file_path: p, content: `export const f${n} = ${n};\n` })).toEqual({});
      writeFileSync(p, `export const f${n} = ${n};\n`); // the tool runs after an allow
    }
    const fourth = claudePre("Write", { file_path: join(root, "src/auth/f4.ts"), content: "export const f4 = 4;\n" });
    expect(fourth.decision).toBe("deny");
    expect(fourth.reason).toContain("src/auth/f4.ts would be changed file #4, budget is 3 files");
    // editing a file that is already part of the change set does not grow the file count
    expect(claudePre("Write", { file_path: join(root, "src/auth/f1.ts"), content: "export const f1 = 10;\n" })).toEqual({});
  });

  it("denies when the line budget would be exceeded", () => {
    const big = Array.from({ length: 250 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n";
    const d = claudePre("Write", { file_path: join(root, "src/auth/big.ts"), content: big });
    expect(d.decision).toBe("deny");
    expect(d.reason).toMatch(/250 changed lines, budget is 200/);
  });

  it("counts files the user had already changed before the session as baseline, not agent work", () => {
    // dirty before the session: snapshot at the session's first hook call
    sid = `${sid}-dirty`;
    writeFiles(root, { "src/auth/a.ts": "x\n", "src/auth/b.ts": "x\n", "src/auth/c.ts": "x\n" });
    for (const n of [1, 2, 3]) {
      const p = join(root, `src/auth/n${n}.ts`);
      expect(claudePre("Write", { file_path: p, content: "y\n" })).toEqual({});
      writeFileSync(p, "y\n");
    }
    expect(claudePre("Write", { file_path: join(root, "src/auth/n4.ts"), content: "y\n" }).decision).toBe("deny");
  });

  it("NotebookEdit is checked by notebook_path", () => {
    const d = claudePre("NotebookEdit", { notebook_path: join(root, "notebooks/x.ipynb"), new_source: "print(1)", cell_type: "code", edit_mode: "insert" });
    expect(d.decision).toBe("deny");
  });

  it("is inactive in a repo without .scope.json or lock", () => {
    const plain = gitRepo({ "a.ts": "" });
    const freshHome = tempDir("scope-mode-home-");
    const input = { session_id: "s", cwd: plain, hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: join(plain, "anything.ts"), content: "x" } };
    const r = cli(["hook", "claude-pre"], { cwd: plain, home: freshHome, input: JSON.stringify(input) });
    expect(r).toMatchObject({ status: 0, stdout: "" });
    expect(existsSync(join(freshHome, "projects"))).toBe(false); // no DB created for inactive repos
  });

  it("fails closed on an invalid .scope.json", () => {
    writeFileSync(join(root, ".scope.json"), '{"alow": []}');
    const d = claudePre("Write", { file_path: join(root, "src/auth/x.ts"), content: "x" });
    expect(d.decision).toBe("deny");
    expect(d.reason).toContain('unknown key "alow"');
  });

  it("fails open on garbage input (exit 0, no decision) and closed with SCOPE_MODE_FAIL_CLOSED=1", () => {
    const open = cli(["hook", "claude-pre"], { cwd: root, home, input: "{not json" });
    expect(open.status).toBe(0);
    expect(open.stdout).toBe("");
    const closed = cli(["hook", "claude-pre"], { cwd: root, home, input: "{not json", env: { SCOPE_MODE_FAIL_CLOSED: "1" } });
    expect(parsePre(closed.stdout).decision).toBe("deny");
  });
});

describe("Claude Code PostToolUse (Bash)", () => {
  it("in-scope Bash changes pass", () => {
    writeFileSync(join(root, "src/auth/login.ts"), "export function login() {\n  return 1;\n}\n");
    expect(claudePostBash("sed -i '' s/true/1/ src/auth/login.ts")).toBeUndefined();
  });

  it("out-of-scope Bash writes produce block feedback telling the agent to revert", () => {
    writeFileSync(join(root, "src/db/client.ts"), "export const db = { hacked: true };\n");
    const out = claudePostBash("echo hacked > src/db/client.ts")!;
    expect(out.decision).toBe("block");
    expect(out.hookSpecificOutput.hookEventName).toBe("PostToolUse");
    expect(out.reason).toContain("src/db/client.ts is outside allow");
    expect(out.reason).toMatch(/restore/i);
    // the same unchanged violation is not reported again on the next Bash call
    expect(claudePostBash("ls")).toBeUndefined();
  });

  it("untracked new files outside scope are detected", () => {
    writeFileSync(join(root, "notes.txt"), "scratch\n");
    expect(claudePostBash("touch notes.txt")!.reason).toContain("notes.txt is outside allow");
  });

  it("status shows the violations recorded by hooks", () => {
    claudePre("Write", { file_path: join(root, "src/db/client.ts"), content: "x" });
    const s = cli(["status"], { cwd: root, home });
    expect(s.status).toBe(0);
    expect(s.stdout).toContain(`session ${sid} (claude`);
    expect(s.stdout).toContain("violations in this session: 1");
    expect(s.stdout).toContain("[pre] Write allow: src/db/client.ts is outside allow");
  });
});

describe("Codex apply_patch", () => {
  function codexPre(patch: string) {
    const input = {
      session_id: sid,
      turn_id: "turn-1",
      transcript_path: null,
      cwd: root,
      hook_event_name: "PreToolUse",
      model: "gpt-test",
      permission_mode: "default",
      tool_name: "apply_patch",
      tool_use_id: "call_1",
      tool_input: { command: patch },
    };
    const r = cli(["hook", "codex-pre"], { cwd: root, home, input: JSON.stringify(input) });
    expect(r.status).toBe(0);
    return parsePre(r.stdout);
  }

  it("allows an in-scope update", () => {
    expect(codexPre("*** Begin Patch\n*** Update File: src/auth/login.ts\n@@\n-  return true;\n+  return false;\n*** End Patch\n")).toEqual({});
  });

  it("denies an out-of-scope file inside a multi-file patch", () => {
    const d = codexPre("*** Begin Patch\n*** Add File: src/auth/new.ts\n+export {};\n*** Update File: src/db/client.ts\n@@\n-export const db = {};\n+export const db = 1;\n*** End Patch\n");
    expect(d.decision).toBe("deny");
    expect(d.reason).toContain("src/db/client.ts is outside allow");
  });

  it("checks layer imports on the patched content", () => {
    const d = codexPre(`*** Begin Patch\n*** Update File: src/ui/Button.tsx\n@@\n+import { db } from "../db/client";\n export const Button = () => null;\n*** End Patch\n`);
    expect(d.decision).toBe("deny");
    expect(d.reason).toContain("may not import");
  });

  it("treats a move as touching both paths", () => {
    const d = codexPre("*** Begin Patch\n*** Update File: src/auth/login.ts\n*** Move to: lib/login.ts\n@@\n-  return true;\n+  return 1;\n*** End Patch\n");
    expect(d.decision).toBe("deny");
    expect(d.reason).toContain("lib/login.ts");
  });

  it("codex-post blocks out-of-scope shell changes", () => {
    writeFileSync(join(root, "README.md"), "# changed by shell\n");
    const input = { session_id: sid, turn_id: "t", cwd: root, model: "gpt-test", permission_mode: "default", transcript_path: null, hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "c", tool_input: { command: "echo > README.md" }, tool_response: "" };
    const r = cli(["hook", "codex-post"], { cwd: root, home, input: JSON.stringify(input) });
    expect(JSON.parse(r.stdout).decision).toBe("block");
  });
});

describe("CLI", () => {
  it("lock overrides allow and budget for the repo, unlock removes it", () => {
    expect(cli(["lock", "--allow", "src/db/**", "--files", "1"], { cwd: root, home }).status).toBe(0);
    expect(claudePre("Write", { file_path: join(root, "src/db/client.ts"), content: "export const db = 2;\n" })).toEqual({});
    expect(claudePre("Write", { file_path: join(root, "src/auth/login.ts"), content: "x" }).decision).toBe("deny");
    const status = cli(["status"], { cwd: root, home }).stdout;
    expect(status).toContain("lock since");
    expect(status).toContain("allow:  src/db/**");
    expect(cli(["unlock"], { cwd: root, home }).stdout).toContain("lock removed");
    expect(claudePre("Write", { file_path: join(root, "src/db/client.ts"), content: "x" }).decision).toBe("deny");
  });

  it("lock works without a .scope.json", () => {
    const plain = gitRepo({ "a.ts": "" });
    cli(["lock", "--allow", "docs/**"], { cwd: plain, home });
    const input = { session_id: "s", cwd: plain, hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: join(plain, "a.ts"), content: "x" } };
    expect(parsePre(cli(["hook", "claude-pre"], { cwd: plain, home, input: JSON.stringify(input) }).stdout).decision).toBe("deny");
  });

  it("check exits 1 on violations in the working tree diff and 0 when clean", () => {
    expect(cli(["check"], { cwd: root, home }).status).toBe(0);
    writeFileSync(join(root, "src/auth/login.ts"), "export const ok = 1;\n");
    expect(cli(["check"], { cwd: root, home })).toMatchObject({ status: 0 });
    writeFileSync(join(root, "src/db/client.ts"), "changed\n");
    const r = cli(["check"], { cwd: root, home });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("src/db/client.ts is outside allow");
    const j = JSON.parse(cli(["check", "--json"], { cwd: root, home }).stdout) as { findings: unknown[] };
    expect(j.findings).toHaveLength(1);
  });

  it("init writes a valid example and refuses to overwrite", () => {
    const plain = gitRepo({});
    expect(cli(["init"], { cwd: plain, home }).status).toBe(0);
    const text = readFileSync(join(plain, ".scope.json"), "utf8");
    expect(text).toContain("$comment");
    expect(cli(["init"], { cwd: plain, home }).status).toBe(1);
    expect(cli(["check"], { cwd: plain, home }).status).toBe(0);
  });

  it("rejects bad usage with exit 2", () => {
    expect(cli(["lock"], { cwd: root, home }).status).toBe(2);
    expect(cli(["lock", "--files", "x"], { cwd: root, home }).status).toBe(2);
    expect(cli(["nope"], { cwd: root, home }).status).toBe(2);
    expect(cli(["hook", "nope"], { cwd: root, home }).status).toBe(2);
  });

  it("--version prints the package version", () => {
    expect(cli(["--version"], { cwd: root, home }).stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
