import { describe, expect, it } from "vitest";
import { applyChunks, extractPatchText, parsePatch, PatchParseError } from "../src/patch.js";

const PATCH = `*** Begin Patch
*** Add File: src/new.ts
+export const a = 1;
+export const b = 2;
*** Delete File: old.txt
*** Update File: src/app.ts
*** Move to: src/main.ts
@@ function main() {
-  return 1;
+  return 2;
 }
*** Update File: README.md
@@
 # Title
-old line
+new line
*** End Patch`;

describe("parsePatch", () => {
  it("parses add, delete, update and move", () => {
    const ops = parsePatch(PATCH);
    expect(ops.map((o) => [o.kind, o.path])).toEqual([
      ["add", "src/new.ts"],
      ["delete", "old.txt"],
      ["update", "src/app.ts"],
      ["update", "README.md"],
    ]);
    expect(ops[0]).toEqual({ kind: "add", path: "src/new.ts", content: "export const a = 1;\nexport const b = 2;\n" });
    const upd = ops[2]!;
    expect(upd.kind === "update" && upd.moveTo).toBe("src/main.ts");
    expect(upd.kind === "update" && upd.chunks[0]).toEqual({ context: "function main() {", oldLines: ["  return 1;", "}"], newLines: ["  return 2;", "}"], eof: false });
  });

  it("accepts a heredoc wrapper and leading/trailing whitespace", () => {
    const ops = parsePatch(`apply_patch <<'EOF'\n  *** Begin Patch\n*** Add File: x.txt\n+hi\n *** End Patch \nEOF\n`);
    expect(ops).toEqual([{ kind: "add", path: "x.txt", content: "hi\n" }]);
  });

  it("skips the Environment ID line", () => {
    expect(parsePatch("*** Begin Patch\n*** Environment ID: abc\n*** Delete File: a\n*** End Patch")).toEqual([{ kind: "delete", path: "a" }]);
  });

  it("rejects missing markers and junk lines", () => {
    expect(() => parsePatch("*** Add File: x")).toThrow(PatchParseError);
    expect(() => parsePatch("*** Begin Patch\n*** Add File: x\n+a")).toThrow(/End Patch/);
    expect(() => parsePatch("*** Begin Patch\nrandom\n*** End Patch")).toThrow(/unexpected line/);
    expect(() => parsePatch("*** Begin Patch\n*** Add File: x\nno plus\n*** End Patch")).toThrow(/without '\+'/);
  });
});

describe("applyChunks", () => {
  const file = "# Title\nold line\nmore\n";
  it("applies a simple chunk", () => {
    const [, , , readme] = parsePatch(PATCH);
    expect(readme!.kind === "update" && applyChunks(file, readme!.chunks)).toBe("# Title\nnew line\nmore\n");
  });

  it("uses the @@ context to pick the right occurrence", () => {
    const src = "function a() {\n  return 1;\n}\nfunction main() {\n  return 1;\n}\n";
    const ops = parsePatch(PATCH);
    const upd = ops[2]!;
    expect(upd.kind === "update" && applyChunks(src, upd.chunks)).toBe("function a() {\n  return 1;\n}\nfunction main() {\n  return 2;\n}\n");
  });

  it("tolerates trailing whitespace differences", () => {
    const chunks = [{ oldLines: ["a  "], newLines: ["b"], eof: false }];
    expect(applyChunks("a\nz\n", chunks)).toBe("b\nz\n");
  });

  it("honours End of File anchoring", () => {
    const chunks = [{ oldLines: ["x"], newLines: ["y"], eof: true }];
    expect(applyChunks("x\nmid\nx\n", chunks)).toBe("x\nmid\ny\n");
  });

  it("applies several chunks in order", () => {
    const chunks = [
      { oldLines: ["1"], newLines: ["one"], eof: false },
      { oldLines: ["3"], newLines: ["three"], eof: false },
    ];
    expect(applyChunks("1\n2\n3\n", chunks)).toBe("one\n2\nthree\n");
  });

  it("returns undefined when a chunk cannot be located", () => {
    expect(applyChunks("a\n", [{ oldLines: ["zzz"], newLines: ["q"], eof: false }])).toBeUndefined();
    expect(applyChunks("a\n", [{ context: "nope", oldLines: ["a"], newLines: ["q"], eof: false }])).toBeUndefined();
  });

  it("pure insertion with context", () => {
    expect(applyChunks("a\nb\n", [{ oldLines: ["a"], newLines: ["a", "inserted"], eof: false }])).toBe("a\ninserted\nb\n");
  });
});

describe("extractPatchText", () => {
  it("accepts string or argv-style arrays", () => {
    expect(extractPatchText("*** Begin Patch\n*** End Patch")).toContain("Begin Patch");
    expect(extractPatchText(["apply_patch", "*** Begin Patch\n*** End Patch"])).toContain("Begin Patch");
    expect(extractPatchText("ls -la")).toBeUndefined();
    expect(extractPatchText(42)).toBeUndefined();
  });
});
