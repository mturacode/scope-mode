/**
 * Predict the file content a Claude Code Edit / MultiEdit call will produce.
 *
 * Edit semantics (hooks reference, "Edit" tool_input): `old_string` is
 * replaced by `new_string`; with `replace_all` every occurrence is replaced.
 * A non-unique `old_string` without `replace_all`, or one that is not found,
 * makes the tool fail, so the hook cannot predict a result and returns
 * `{ ok: false }`. Callers then fall back to path-only checks.
 *
 * Replacement is literal: we never pass user text to String.replace, whose
 * `$&` / `$1` patterns would corrupt the prediction.
 */

export type EditResult = { ok: true; content: string } | { ok: false; reason: string };

export interface EditOp {
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle === "") return 0;
  let n = 0;
  let i = haystack.indexOf(needle);
  while (i !== -1) {
    n++;
    i = haystack.indexOf(needle, i + needle.length);
  }
  return n;
}

export function applyEdit(current: string | null, op: EditOp): EditResult {
  if (current === null) {
    // Edit on a missing file. Treating an empty old_string as "create with
    // new_string" is the conservative choice: if the tool rejects the call
    // anyway, checking the rules against this content costs nothing.
    if (op.old_string === "") return { ok: true, content: op.new_string };
    return { ok: false, reason: "file does not exist" };
  }
  if (op.old_string === "") {
    return { ok: false, reason: "empty old_string on an existing file" };
  }
  const count = countOccurrences(current, op.old_string);
  if (count === 0) return { ok: false, reason: "old_string not found" };
  if (op.replace_all === true) {
    return { ok: true, content: current.split(op.old_string).join(op.new_string) };
  }
  if (count > 1) return { ok: false, reason: `old_string is not unique (${count} matches)` };
  const at = current.indexOf(op.old_string);
  return {
    ok: true,
    content: current.slice(0, at) + op.new_string + current.slice(at + op.old_string.length),
  };
}

/** Apply edits in order, each against the result of the previous one. */
export function applyEdits(current: string | null, ops: readonly EditOp[]): EditResult {
  let content = current;
  for (const [i, op] of ops.entries()) {
    const r = applyEdit(content, op);
    if (!r.ok) return { ok: false, reason: `edit ${i + 1}: ${r.reason}` };
    content = r.content;
  }
  if (content === null) return { ok: false, reason: "no edits" };
  return { ok: true, content };
}
