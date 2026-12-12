#!/usr/bin/env node
// Measures end-to-end PreToolUse hook latency the way an agent pays it:
// spawn `node dist/cli.js hook claude-pre`, write the JSON payload, wait for exit.
// Usage: node bench/pre-latency.mjs [iterations=200]
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { cpus, tmpdir, totalmem, release, platform, arch } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const N = Number(process.argv[2] ?? 200);
const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "scope-mode-bench-")));
const home = join(tmp, "home");

function git(cwd, ...args) {
  const r = spawnSync("git", ["-c", "user.name=bench", "-c", "user.email=bench@example.com", ...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
}

function repo(name, withConfig) {
  const root = join(tmp, name);
  mkdirSync(join(root, "src", "ui"), { recursive: true });
  mkdirSync(join(root, "src", "db"), { recursive: true });
  git(root, "init", "-q", "-b", "main");
  // ~200 tracked files so git and path checks do real work
  for (let i = 0; i < 200; i++) writeFileSync(join(root, "src", "ui", `c${i}.tsx`), `export const C${i} = () => ${i};\n`);
  writeFileSync(join(root, "src", "db", "client.ts"), "export const db = {};\n");
  if (withConfig) {
    writeFileSync(
      join(root, ".scope.json"),
      JSON.stringify({ allow: ["src/**"], deny: [".env*", "**/migrations/**"], budget: { files: 50, lines: 5000 }, layers: [{ from: "src/ui/**", mayNotImport: ["src/db/**"] }] }),
    );
  }
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "init");
  return root;
}

function measure(label, root, payloadFor) {
  const times = [];
  for (let i = 0; i < N + 5; i++) {
    const input = JSON.stringify(payloadFor(i));
    const t0 = process.hrtime.bigint();
    const r = spawnSync(process.execPath, [CLI, "hook", "claude-pre"], { cwd: root, input, encoding: "utf8", env: { ...process.env, SCOPE_MODE_HOME: home } });
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    if (r.status !== 0) throw new Error(`hook failed: ${r.stderr}`);
    if (i >= 5) times.push(ms); // warm-up
  }
  times.sort((a, b) => a - b);
  const q = (p) => times[Math.min(times.length - 1, Math.floor(p * times.length))];
  console.log(`${label.padEnd(44)} p50 ${q(0.5).toFixed(1)} ms   p95 ${q(0.95).toFixed(1)} ms   (n=${times.length})`);
}

// Baseline: bare node startup, the floor for any node-based hook.
function nodeFloor() {
  const times = [];
  for (let i = 0; i < N; i++) {
    const t0 = process.hrtime.bigint();
    spawnSync(process.execPath, ["-e", ""]);
    times.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  times.sort((a, b) => a - b);
  console.log(`${"node -e '' (startup floor)".padEnd(44)} p50 ${times[Math.floor(0.5 * N)].toFixed(1)} ms   p95 ${times[Math.floor(0.95 * N)].toFixed(1)} ms   (n=${N})`);
}

console.log(`scope-mode Pre hook latency, ${N} runs each`);
console.log(`machine: ${cpus()[0]?.model ?? "unknown cpu"} x${cpus().length}, ${(totalmem() / 2 ** 30).toFixed(0)} GiB, ${platform()} ${release()} ${arch()}, node ${process.version}`);
nodeFloor();

const inactive = repo("inactive", false);
measure("no .scope.json (inactive fast path)", inactive, () => ({
  session_id: "bench", cwd: inactive, hook_event_name: "PreToolUse", tool_name: "Write",
  tool_input: { file_path: join(inactive, "src/ui/c1.tsx"), content: "x" },
}));

const active = repo("active", true);
measure("Write, allowed (rules + layers + budget)", active, (i) => ({
  session_id: "bench-allow", cwd: active, hook_event_name: "PreToolUse", tool_name: "Write",
  tool_input: { file_path: join(active, `src/ui/c${i % 20}.tsx`), content: `import x from "./c1";\nexport const C = ${i};\n` },
}));
measure("Edit, allowed (applies old->new on disk)", active, (i) => ({
  session_id: "bench-edit", cwd: active, hook_event_name: "PreToolUse", tool_name: "Edit",
  tool_input: { file_path: join(active, `src/ui/c${i % 20}.tsx`), old_string: "export const", new_string: "export let", replace_all: false },
}));
measure("Write, denied (layer violation)", active, (i) => ({
  session_id: "bench-deny", cwd: active, hook_event_name: "PreToolUse", tool_name: "Write",
  tool_input: { file_path: join(active, `src/ui/c${i % 20}.tsx`), content: `import { db } from "../db/client";\n` },
}));

rmSync(tmp, { recursive: true, force: true });
