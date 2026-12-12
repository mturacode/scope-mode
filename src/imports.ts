/**
 * Regex-based import extraction for TS/JS and Python, plus path resolution.
 *
 * This is deliberately NOT a parser. Known limits (also in the README):
 * - an import-looking line inside a string or Python docstring is counted;
 * - computed specifiers (`require(name)`, template literals with `${}`) are
 *   skipped;
 * - tsconfig `paths` aliases (`@/db`) are not resolved; bare specifiers are
 *   matched as written and, when their first segment is a directory at the
 *   repo root, also as a repo-root path (covers `baseUrl: "."`).
 */
import { existsSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";

export type Lang = "js" | "py";

const JS_EXT = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/i;
const PY_EXT = /\.pyi?$/i;

export function langOf(path: string): Lang | undefined {
  if (PY_EXT.test(path)) return "py";
  if (JS_EXT.test(path)) return "js";
  return undefined;
}

/** Remove comments without touching string contents that look like comments (e.g. URLs). */
export function stripJsComments(src: string): string {
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i]!;
    const next = src[i + 1];
    if (c === "'" || c === '"' || c === "`") {
      // Copy the string literal verbatim.
      const quote = c;
      let j = i + 1;
      while (j < n) {
        const d = src[j]!;
        if (d === "\\") {
          j += 2;
          continue;
        }
        if (d === quote) break;
        if (d === "\n" && quote !== "`") break;
        j++;
      }
      out += src.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === "/" && next === "/") {
      const end = src.indexOf("\n", i);
      i = end === -1 ? n : end;
      continue;
    }
    if (c === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2);
      const chunk = end === -1 ? src.slice(i) : src.slice(i, end + 2);
      out += chunk.replace(/[^\n]/g, " ");
      i = end === -1 ? n : end + 2;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

const JS_PATTERNS: RegExp[] = [
  // import x from 'y'; import {a, b} from "y"; import type {T} from 'y'; import * as ns from 'y'
  /\bimport\s+(?!\()[^'"`;()]*?\bfrom\s*(['"])([^'"\n]+)\1/g,
  // export {a} from 'y'; export * from 'y'; export * as ns from 'y'
  /\bexport\s+(?:type\s+)?(?:\*|\{)[^'"`;()]*?\bfrom\s*(['"])([^'"\n]+)\1/g,
  // side-effect import 'y'
  /\bimport\s*(['"])([^'"\n]+)\1/g,
  // require('y'), require(`y`)
  /\brequire\s*\(\s*(['"`])([^'"`$\n]+)\1\s*\)/g,
  // import('y'), import(`y`)
  /\bimport\s*\(\s*(['"`])([^'"`$\n]+)\1\s*[,)]/g,
];

export function extractJsImports(src: string): string[] {
  const code = stripJsComments(src);
  const found = new Set<string>();
  for (const re of JS_PATTERNS) {
    re.lastIndex = 0;
    for (const m of code.matchAll(re)) {
      if (m[2]) found.add(m[2].trim());
    }
  }
  return [...found];
}

/** Python import as written: dot-prefixed module and the imported names. */
export interface PyImport {
  module: string; // e.g. "a.b", ".sibling", "..", "."
  names: string[]; // for `from m import a, b`; empty for `import m`
}

export function extractPyImports(src: string): PyImport[] {
  const out: PyImport[] = [];
  // Join parenthesised and backslash-continued `from x import (...)` lists.
  const text = src.replace(/\\\r?\n/g, " ");
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.replace(/#.*$/, "");
    const from = /^\s*from\s+(\.+[\w.]*|[\w.]+)\s+import\s+(.*)$/.exec(line);
    if (from) {
      let names = from[2]!;
      if (names.includes("(") && !names.includes(")")) {
        while (i + 1 < lines.length && !names.includes(")")) {
          i++;
          names += " " + lines[i]!.replace(/#.*$/, "");
        }
      }
      const list = names
        .replace(/[()]/g, " ")
        .split(",")
        .map((s) => s.trim().split(/\s+as\s+/)[0]!.trim())
        .filter((s) => s !== "" && s !== "*" && /^\w+$/.test(s));
      out.push({ module: from[1]!, names: list });
      continue;
    }
    const imp = /^\s*import\s+(.+)$/.exec(line);
    if (imp) {
      for (const part of imp[1]!.split(",")) {
        const mod = part.trim().split(/\s+as\s+/)[0]!.trim();
        if (/^[\w.]+$/.test(mod)) out.push({ module: mod, names: [] });
      }
    }
  }
  return out;
}

function toPosix(p: string): string {
  return p.split(sep).join("/");
}

function insideRoot(root: string, abs: string): string | undefined {
  const rel = relative(root, abs);
  if (rel === "" || rel.startsWith("..") || rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) {
    return rel === "" ? "" : undefined;
  }
  return toPosix(rel);
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

const TS_CANDIDATE_EXTS = [".ts", ".tsx", ".mts", ".cts", ".d.ts", ".js", ".jsx", ".mjs", ".cjs", ".json"];
const JS_TO_TS: Record<string, string[]> = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

/**
 * Candidate repo-relative paths for a JS/TS specifier. If a real file is
 * found it is the only candidate; otherwise the raw path plus extension
 * variants are returned so globs like `src/db/*.ts` still match.
 */
function jsCandidates(root: string, fromFileAbs: string, spec: string): string[] {
  const isRelative = spec.startsWith("./") || spec.startsWith("../") || spec === "." || spec === "..";
  let baseAbs: string | undefined;
  const out: string[] = [];
  if (isRelative) {
    baseAbs = resolve(dirname(fromFileAbs), spec);
  } else if (spec.startsWith("/")) {
    baseAbs = resolve(root, "." + spec);
  } else {
    // Bare specifier: match as written, and as a repo-root path when its first
    // segment exists at the root (baseUrl-style imports).
    out.push(spec);
    const first = spec.split("/")[0]!;
    if (first && existsSync(join(root, first))) baseAbs = resolve(root, spec);
  }
  if (baseAbs === undefined) return out;

  const tries: string[] = [baseAbs];
  const ext = extname(baseAbs);
  if (JS_TO_TS[ext]) {
    const stem = baseAbs.slice(0, -ext.length);
    for (const e of JS_TO_TS[ext]!) tries.push(stem + e);
  }
  for (const e of TS_CANDIDATE_EXTS) tries.push(baseAbs + e);
  for (const e of TS_CANDIDATE_EXTS) tries.push(join(baseAbs, "index" + e));

  const hit = tries.find(isFile);
  if (hit) {
    const rel = insideRoot(root, hit);
    return rel === undefined ? out : [...out, rel];
  }
  for (const t of tries) {
    const rel = insideRoot(root, t);
    if (rel !== undefined && rel !== "") out.push(rel);
  }
  return out;
}

function pyModuleBase(root: string, fromFileAbs: string, module: string): { abs: string | undefined; bare: string | undefined } {
  const dots = /^\.*/.exec(module)![0].length;
  const rest = module.slice(dots).split(".").filter(Boolean);
  if (dots > 0) {
    let dir = dirname(fromFileAbs);
    for (let k = 1; k < dots; k++) dir = dirname(dir);
    return { abs: join(dir, ...rest), bare: undefined };
  }
  return { abs: undefined, bare: rest.join("/") };
}

function pyResolve(root: string, baseAbsList: string[]): string[] {
  const out: string[] = [];
  for (const base of baseAbsList) {
    const tries = [base + ".py", base + ".pyi", join(base, "__init__.py"), base];
    const hit = tries.find((t) => isFile(t)) ?? (existsSync(base) ? base : undefined);
    if (hit) {
      const rel = insideRoot(root, hit);
      if (rel !== undefined && rel !== "") return [rel];
    }
    for (const t of [base, base + ".py"]) {
      const rel = insideRoot(root, t);
      if (rel !== undefined && rel !== "") out.push(rel);
    }
  }
  return out;
}

function pyCandidates(root: string, fromFileAbs: string, imp: PyImport): string[] {
  const { abs, bare } = pyModuleBase(root, fromFileAbs, imp.module);
  const out = new Set<string>();
  if (bare !== undefined) {
    out.add(bare);
    const bases = [join(root, ...bare.split("/")), join(root, "src", ...bare.split("/"))];
    for (const c of pyResolve(root, bases)) out.add(c);
    // `from pkg import mod` may import a submodule.
    for (const name of imp.names) {
      for (const c of pyResolve(root, bases.map((b) => join(b, name)))) {
        if (isFile(join(root, c))) out.add(c);
      }
    }
  } else if (abs !== undefined) {
    const isPackageOnly = imp.module.replace(/\./g, "") === "";
    if (!isPackageOnly) for (const c of pyResolve(root, [abs])) out.add(c);
    else {
      const rel = insideRoot(root, abs);
      if (rel !== undefined && rel !== "") out.add(rel);
    }
    for (const name of imp.names) {
      for (const c of pyResolve(root, [join(abs, name)])) {
        if (isPackageOnly || isFile(join(root, c))) out.add(c);
      }
    }
  }
  return [...out];
}

export interface ResolvedImport {
  spec: string; // as written
  candidates: string[]; // repo-relative POSIX paths or bare names to match globs against
}

/** Extract and resolve imports of `content`, as if it lived at `fileAbs`. */
export function resolveImports(root: string, fileAbs: string, content: string): ResolvedImport[] {
  const lang = langOf(fileAbs);
  if (lang === "js") {
    return extractJsImports(content).map((spec) => ({ spec, candidates: jsCandidates(root, fileAbs, spec) }));
  }
  if (lang === "py") {
    return extractPyImports(content).map((imp) => ({
      spec: imp.names.length ? `from ${imp.module} import ${imp.names.join(", ")}` : `import ${imp.module}`,
      candidates: pyCandidates(root, fileAbs, imp),
    }));
  }
  return [];
}
