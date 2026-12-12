import { describe, expect, it } from "vitest";
import { applyEdit, applyEdits } from "../src/edit.js";

describe("applyEdit", () => {
  it("replaces a unique occurrence", () => {
    expect(applyEdit("a b c", { old_string: "b", new_string: "B" })).toEqual({ ok: true, content: "a B c" });
  });

  it("refuses a non-unique old_string without replace_all, like the tool", () => {
    const r = applyEdit("x x", { old_string: "x", new_string: "y" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/not unique \(2/);
  });

  it("replace_all replaces every occurrence", () => {
    expect(applyEdit("x-x-x", { old_string: "x", new_string: "yy", replace_all: true })).toEqual({ ok: true, content: "yy-yy-yy" });
  });

  it("is literal: $ patterns in new_string are not expanded", () => {
    expect(applyEdit("price", { old_string: "price", new_string: "$& $1 $$" })).toEqual({ ok: true, content: "$& $1 $$" });
    expect(applyEdit("a.a", { old_string: "a", new_string: "$'", replace_all: true })).toEqual({ ok: true, content: "$'.$'" });
  });

  it("treats regex characters in old_string literally", () => {
    expect(applyEdit("f(a.b)", { old_string: "(a.b)", new_string: "()" })).toEqual({ ok: true, content: "f()" });
  });

  it("reports not found", () => {
    expect(applyEdit("abc", { old_string: "zzz", new_string: "q" }).ok).toBe(false);
  });

  it("missing file: empty old_string creates, anything else fails", () => {
    expect(applyEdit(null, { old_string: "", new_string: "new file" })).toEqual({ ok: true, content: "new file" });
    expect(applyEdit(null, { old_string: "x", new_string: "y" }).ok).toBe(false);
  });

  it("empty old_string on an existing file fails", () => {
    expect(applyEdit("abc", { old_string: "", new_string: "y" }).ok).toBe(false);
  });

  it("does not count overlapping occurrences twice", () => {
    expect(applyEdit("aaa", { old_string: "aa", new_string: "b" })).toEqual({ ok: true, content: "ba" });
  });

  it("handles multi-line strings and CRLF exactly", () => {
    const before = "line1\r\nline2\r\nline3\r\n";
    expect(applyEdit(before, { old_string: "line2\r\n", new_string: "" })).toEqual({ ok: true, content: "line1\r\nline3\r\n" });
  });
});

describe("applyEdits (MultiEdit)", () => {
  it("applies edits in order against the running result", () => {
    expect(
      applyEdits("one two", [
        { old_string: "one", new_string: "three" },
        { old_string: "three two", new_string: "done" },
      ]),
    ).toEqual({ ok: true, content: "done" });
  });

  it("fails as a whole when one edit fails, naming it", () => {
    const r = applyEdits("one", [
      { old_string: "one", new_string: "two" },
      { old_string: "one", new_string: "three" },
    ]);
    expect(r).toEqual({ ok: false, reason: "edit 2: old_string not found" });
  });
});
