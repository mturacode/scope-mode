/**
 * Parser and applier for Codex CLI `apply_patch` payloads.
 *
 * Grammar follows codex-rs/apply-patch/src/parser.rs (openai/codex):
 *
 *   *** Begin Patch
 *   *** Add File: <path>        followed by lines prefixed "+"
 *   *** Delete File: <path>
 *   *** Update File: <path>
 *   *** Move to: <path>         optional, right after Update File
 *   @@ [context]                 chunk header; lines prefixed " ", "-", "+"
 *   *** End of File              optional, ends a chunk anchored at EOF
 *   *** End Patch
 *
 * Paths are relative to the session cwd. Like the upstream parser we are
 * lenient about whitespace around markers, and we accept the patch wrapped in
 * a shell heredoc (`apply_patch <<'EOF' ... EOF`).
 *
 * Applying an Update is best-effort (exact match, then trailing-whitespace
 * insensitive, then whitespace-insensitive). If a chunk cannot be located the
 * predicted content is `undefined` and callers fall back to path-only checks.
 */

export type PatchOp =
  | { kind: "add"; path: string; content: string }
  | { kind: "delete"; path: string }
  | { kind: "update"; path: string; moveTo?: string; chunks: Chunk[] };

export interface Chunk {
  context?: string;
  oldLines: string[];
  newLines: string[];
  eof: boolean;
}

export class PatchParseError extends Error {}

const BEGIN = "*** Begin Patch";
const END = "*** End Patch";
const ADD = "*** Add File: ";
const DEL = "*** Delete File: ";
const UPD = "*** Update File: ";
const MOVE = "*** Move to: ";
const EOF_MARK = "*** End of File";
const ENV = "*** Environment ID: ";

export function parsePatch(text: string): PatchOp[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const begin = lines.findIndex((l) => l.trim() === BEGIN);
  if (begin === -1) throw new PatchParseError("missing '*** Begin Patch'");
  let end = -1;
  for (let i = lines.length - 1; i > begin; i--) {
    if (lines[i]!.trim() === END) {
      end = i;
      break;
    }
  }
  if (end === -1) throw new PatchParseError("missing '*** End Patch'");

  const body = lines.slice(begin + 1, end);
  const ops: PatchOp[] = [];
  let i = 0;
  const isHeader = (l: string): boolean => {
    const t = l.trim();
    return t.startsWith(ADD.trim()) || t.startsWith(DEL.trim()) || t.startsWith(UPD.trim());
  };
  const after = (l: string, marker: string): string => l.trim().slice(marker.trim().length).trim();

  while (i < body.length) {
    const line = body[i]!;
    const t = line.trim();
    if (t === "" || t.startsWith(ENV.trim())) {
      i++;
      continue;
    }
    if (t.startsWith(ADD.trim())) {
      const path = after(line, ADD);
      i++;
      const content: string[] = [];
      while (i < body.length && !isHeader(body[i]!)) {
        const l = body[i]!;
        if (l.startsWith("+")) content.push(l.slice(1));
        else if (l.trim() !== "") throw new PatchParseError(`Add File ${path}: line without '+': ${l}`);
        i++;
      }
      ops.push({ kind: "add", path, content: content.length ? content.join("\n") + "\n" : "" });
      continue;
    }
    if (t.startsWith(DEL.trim())) {
      ops.push({ kind: "delete", path: after(line, DEL) });
      i++;
      continue;
    }
    if (t.startsWith(UPD.trim())) {
      const path = after(line, UPD);
      i++;
      let moveTo: string | undefined;
      if (i < body.length && body[i]!.trim().startsWith(MOVE.trim())) {
        moveTo = after(body[i]!, MOVE);
        i++;
      }
      const chunks: Chunk[] = [];
      let cur: Chunk | undefined;
      while (i < body.length && !isHeader(body[i]!)) {
        const l = body[i]!;
        const lt = l.trim();
        if (lt.startsWith("@@")) {
          cur = { oldLines: [], newLines: [], eof: false };
          const ctx = lt.slice(2).trim();
          if (ctx) cur.context = ctx;
          chunks.push(cur);
        } else if (lt === EOF_MARK) {
          if (cur) cur.eof = true;
        } else {
          if (!cur) {
            // Upstream allows the first chunk to omit its @@ header.
            cur = { oldLines: [], newLines: [], eof: false };
            chunks.push(cur);
          }
          if (l.startsWith("+")) cur.newLines.push(l.slice(1));
          else if (l.startsWith("-")) cur.oldLines.push(l.slice(1));
          else if (l.startsWith(" ")) {
            cur.oldLines.push(l.slice(1));
            cur.newLines.push(l.slice(1));
          } else if (l === "") {
            // Blank context line whose leading space was stripped by an editor.
            cur.oldLines.push("");
            cur.newLines.push("");
          } else {
            throw new PatchParseError(`Update File ${path}: unexpected line: ${l}`);
          }
        }
        i++;
      }
      const op: PatchOp = { kind: "update", path, chunks };
      if (moveTo !== undefined) op.moveTo = moveTo;
      ops.push(op);
      continue;
    }
    throw new PatchParseError(`unexpected line: ${line}`);
  }
  return ops;
}

function seek(lines: string[], pattern: string[], start: number, eof: boolean): number {
  if (pattern.length === 0) return eof ? lines.length : start;
  const norms: Array<(s: string) => string> = [(s) => s, (s) => s.trimEnd(), (s) => s.trim()];
  for (const norm of norms) {
    const from = eof ? Math.max(start, lines.length - pattern.length) : start;
    for (let i = from; i + pattern.length <= lines.length; i++) {
      let ok = true;
      for (let k = 0; k < pattern.length; k++) {
        if (norm(lines[i + k]!) !== norm(pattern[k]!)) {
          ok = false;
          break;
        }
      }
      if (ok) return i;
    }
  }
  return -1;
}

/** Apply update chunks to `original`; undefined if any chunk cannot be located. */
export function applyChunks(original: string, chunks: Chunk[]): string | undefined {
  const hadTrailingNewline = original.endsWith("\n");
  const lines = original === "" ? [] : (hadTrailingNewline ? original.slice(0, -1) : original).split("\n");
  // Trailing empty pattern lines would never match the split-off final newline.
  let pos = 0;
  const replacements: Array<{ at: number; len: number; repl: string[] }> = [];
  for (const chunk of chunks) {
    if (chunk.context !== undefined) {
      const ctxAt = seek(lines, [chunk.context], pos, false);
      if (ctxAt === -1) return undefined;
      pos = ctxAt + 1;
    }
    let oldLines = chunk.oldLines;
    let newLines = chunk.newLines;
    let at = seek(lines, oldLines, pos, chunk.eof);
    if (at === -1 && oldLines.length > 0 && oldLines[oldLines.length - 1] === "") {
      oldLines = oldLines.slice(0, -1);
      if (newLines[newLines.length - 1] === "") newLines = newLines.slice(0, -1);
      at = seek(lines, oldLines, pos, chunk.eof);
    }
    if (at === -1) return undefined;
    replacements.push({ at, len: oldLines.length, repl: newLines });
    pos = at + oldLines.length;
  }
  for (const r of [...replacements].sort((a, b) => b.at - a.at)) {
    lines.splice(r.at, r.len, ...r.repl);
  }
  if (lines.length === 0) return "";
  return lines.join("\n") + "\n";
}

/** Extract a patch from a raw apply_patch tool payload (plain or heredoc-wrapped). */
export function extractPatchText(command: unknown): string | undefined {
  if (typeof command === "string") return command.includes(BEGIN) ? command : undefined;
  if (Array.isArray(command)) {
    const s = command.find((x): x is string => typeof x === "string" && x.includes(BEGIN));
    return s;
  }
  return undefined;
}
