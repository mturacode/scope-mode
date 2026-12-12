import { spawnSync } from "node:child_process";

function git(root: string, args: string[], maxBuffer = 64 * 1024 * 1024): { ok: boolean; out: Buffer } {
  const r = spawnSync("git", ["-c", "core.quotepath=off", ...args], {
    cwd: root,
    maxBuffer,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { ok: r.status === 0, out: r.stdout ?? Buffer.alloc(0) };
}

export function isGitRepo(root: string): boolean {
  return git(root, ["rev-parse", "--is-inside-work-tree"]).ok;
}

export function hasHead(root: string): boolean {
  return git(root, ["rev-parse", "--verify", "-q", "HEAD"]).ok;
}

/**
 * Repo-relative paths that differ from HEAD in the working tree, including
 * untracked files (not ignored ones). Renames are reported as both paths.
 */
export function changedPaths(root: string): string[] | undefined {
  const r = git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]);
  if (!r.ok) return undefined;
  const parts = r.out.toString("utf8").split("\0").filter(Boolean);
  const out: string[] = [];
  for (const p of parts) {
    if (p.length < 4) continue;
    out.push(p.slice(3));
  }
  return [...new Set(out)];
}

/** Content of `path` at `rev` (default HEAD); null when absent there. */
export function showAt(root: string, path: string, rev = "HEAD"): Buffer | null {
  const r = git(root, ["show", `${rev}:${path}`]);
  return r.ok ? r.out : null;
}

/** Paths changed between `base` and the working tree, plus untracked files. */
export function changedSince(root: string, base: string): string[] | undefined {
  const diff = git(root, ["diff", "--name-only", "-z", "--no-renames", base, "--"]);
  if (!diff.ok) return undefined;
  const untracked = git(root, ["ls-files", "--others", "--exclude-standard", "-z"]);
  const paths = [
    ...diff.out.toString("utf8").split("\0"),
    ...(untracked.ok ? untracked.out.toString("utf8").split("\0") : []),
  ].filter(Boolean);
  return [...new Set(paths)];
}

export function resolveRev(root: string, rev: string): string | undefined {
  const r = git(root, ["rev-parse", "--verify", "-q", `${rev}^{commit}`]);
  return r.ok ? r.out.toString("utf8").trim() : undefined;
}
