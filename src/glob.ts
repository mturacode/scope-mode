/**
 * Small glob matcher for repo-relative POSIX paths.
 *
 * Semantics (documented in README, "Glob syntax"):
 * - `*` matches any run of characters except `/` (dotfiles included).
 * - `?` matches one character except `/`.
 * - `**` as a whole segment matches zero or more segments, so `src/**` also
 *   matches `src` itself.
 * - `{a,b}` alternation, nesting allowed. `[abc]`, `[a-z]`, `[!abc]` classes.
 * - A pattern without `/` matches the basename at any depth (`.env*` matches
 *   `config/.env.local`), like .gitignore. A trailing `/` means "this directory
 *   and everything below it". A leading `./` or `/` anchors to the repo root.
 *
 * We do not use `path.matchesGlob`: it is experimental in the Node 22 line our
 * `engines` field allows, and its basename/dotfile rules differ from the ones
 * above.
 */

const cache = new Map<string, RegExp>();

export function normalizePath(p: string): string {
  let out = p.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  while (out.startsWith("./")) out = out.slice(2);
  if (out.length > 1 && out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

function expandBraces(pattern: string): string[] {
  // Find the first top-level {...} group that contains a comma.
  let depth = 0;
  let start = -1;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (c === "}" && depth > 0) {
      depth--;
      if (depth === 0 && start >= 0) {
        const body = pattern.slice(start + 1, i);
        const parts = splitTopLevel(body);
        if (parts.length < 2) {
          start = -1;
          continue;
        }
        const prefix = pattern.slice(0, start);
        const suffix = pattern.slice(i + 1);
        return parts.flatMap((part) => expandBraces(prefix + part + suffix));
      }
    }
  }
  return [pattern];
}

function splitTopLevel(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c === "\\") {
      cur += c + (body[i + 1] ?? "");
      i++;
      continue;
    }
    if (c === "{") depth++;
    if (c === "}") depth--;
    if (c === "," && depth === 0) {
      parts.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  parts.push(cur);
  return parts;
}

function escapeRe(c: string): string {
  return /[.+^$|()[\]{}\\*?]/.test(c) ? "\\" + c : c;
}

function segmentToRe(seg: string): string {
  let re = "";
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i]!;
    if (c === "\\") {
      const next = seg[i + 1];
      if (next !== undefined) {
        re += escapeRe(next);
        i++;
      }
      continue;
    }
    if (c === "*") {
      while (seg[i + 1] === "*") i++;
      re += "[^/]*";
      continue;
    }
    if (c === "?") {
      re += "[^/]";
      continue;
    }
    if (c === "[") {
      const end = seg.indexOf("]", i + 2);
      if (end === -1) {
        re += "\\[";
        continue;
      }
      let body = seg.slice(i + 1, end);
      let negate = false;
      if (body.startsWith("!") || body.startsWith("^")) {
        negate = true;
        body = body.slice(1);
      }
      body = body.replace(/\\/g, "\\\\").replace(/\]/g, "\\]");
      re += negate ? `[^/${body}]` : `[${body}]`;
      i = end;
      continue;
    }
    re += escapeRe(c);
  }
  return re;
}

function compileSingle(pattern: string): string {
  let p = pattern;
  let anchored = false;
  if (p.startsWith("/")) {
    anchored = true;
    p = p.replace(/^\/+/, "");
  }
  while (p.startsWith("./")) {
    anchored = true;
    p = p.slice(2);
  }
  if (p.endsWith("/")) p = p.replace(/\/+$/, "") + "/**";
  if (!anchored && !p.includes("/")) p = "**/" + p;

  const segs = p.split("/").filter((s, idx, arr) => s !== "" || idx === arr.length - 1);
  // Collapse runs of ** segments.
  const collapsed: string[] = [];
  for (const s of segs) {
    if (s === "**" && collapsed[collapsed.length - 1] === "**") continue;
    collapsed.push(s);
  }

  let re = "";
  for (let i = 0; i < collapsed.length; i++) {
    const s = collapsed[i]!;
    const isFirst = i === 0;
    const isLast = i === collapsed.length - 1;
    if (s === "**") {
      if (collapsed.length === 1) {
        re += ".*";
      } else if (isFirst) {
        // `**/x` -> x at any depth, including the root.
        re += "(?:.*/)?";
      } else if (isLast) {
        // `x/**` -> x itself or anything below it.
        re += "(?:/.*)?";
      } else {
        // `a/**/b` -> a/b, a/x/b, a/x/y/b
        re += "(?:/.*)?/";
      }
      continue;
    }
    const prev = collapsed[i - 1];
    if (!isFirst && prev !== "**") re += "/";
    re += segmentToRe(s);
  }
  return re;
}

export function globToRegExp(pattern: string): RegExp {
  const hit = cache.get(pattern);
  if (hit) return hit;
  const alts = expandBraces(pattern.trim()).map(compileSingle);
  const re = new RegExp(`^(?:${alts.join("|")})$`);
  cache.set(pattern, re);
  return re;
}

/** True when the repo-relative path matches the glob. */
export function matchGlob(path: string, pattern: string): boolean {
  return globToRegExp(pattern).test(normalizePath(path));
}

/** Returns the first pattern that matches, or undefined. */
export function firstMatch(path: string, patterns: readonly string[]): string | undefined {
  const p = normalizePath(path);
  return patterns.find((pat) => globToRegExp(pat).test(p));
}
