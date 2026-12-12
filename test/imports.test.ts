import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { extractJsImports, extractPyImports, langOf, resolveImports, stripJsComments } from "../src/imports.js";
import { tempDir, writeFiles } from "./helpers.js";

describe("extractJsImports", () => {
  it("finds every import form", () => {
    const src = `
import a from "./a";
import { b, c as d } from './b';
import type { T } from "./types";
import * as ns from "./ns";
import "./side-effect";
export { e } from "./e";
export * from "./star";
export * as nsx from "./starns";
export type { U } from "./u";
const f = require("./f");
const g = await import("./g");
const h = import(\`./h\`);
const i = require(\`./i\`);
import def, { named } from "./mixed";
import {
  multi,
  line,
} from "./multiline";
`;
    expect(extractJsImports(src).sort()).toEqual(
      ["./a", "./b", "./types", "./ns", "./side-effect", "./e", "./star", "./starns", "./u", "./f", "./g", "./h", "./i", "./mixed", "./multiline"].sort(),
    );
  });

  it("ignores commented-out imports", () => {
    const src = `
// import x from "./line-comment";
/* import y from "./block-comment"; */
/**
 * import z from "./jsdoc";
 */
const url = "http://example.com"; import real from "./real";
`;
    expect(extractJsImports(src)).toEqual(["./real"]);
  });

  it("keeps // inside strings (URLs) and does not treat them as comments", () => {
    expect(stripJsComments(`const u = "https://x.test/a"; // tail`)).toBe(`const u = "https://x.test/a"; `);
  });

  it("skips computed specifiers", () => {
    expect(extractJsImports("require(name); import(`./${x}`); require('./ok')")).toEqual(["./ok"]);
  });

  it("does not confuse identifiers ending in 'import' or 'require'", () => {
    expect(extractJsImports("myrequire('./no'); reimport('./no2'); const importer = 1;")).toEqual([]);
  });

  it("is regex-based: an import inside a template string is still reported (documented limit)", () => {
    expect(extractJsImports("const s = `\nimport x from './in-string'\n`;")).toContain("./in-string");
  });
});

describe("extractPyImports", () => {
  it("parses import and from-import forms", () => {
    const src = `
import os
import app.db.models as m, json
from app.db import session, engine as e
from . import sibling
from .. import parent_mod
from ..pkg.mod import thing
from .local import (
    a,
    b,  # trailing comment
)
from x import *
# import commented
`;
    expect(extractPyImports(src)).toEqual([
      { module: "os", names: [] },
      { module: "app.db.models", names: [] },
      { module: "json", names: [] },
      { module: "app.db", names: ["session", "engine"] },
      { module: ".", names: ["sibling"] },
      { module: "..", names: ["parent_mod"] },
      { module: "..pkg.mod", names: ["thing"] },
      { module: ".local", names: ["a", "b"] },
      { module: "x", names: [] },
    ]);
  });

  it("joins backslash continuations", () => {
    expect(extractPyImports("from a.b import c, \\\n  d")).toEqual([{ module: "a.b", names: ["c", "d"] }]);
  });
});

describe("langOf", () => {
  it("detects languages by extension", () => {
    expect(langOf("a.ts")).toBe("js");
    expect(langOf("a.d.ts")).toBe("js");
    expect(langOf("a.mjs")).toBe("js");
    expect(langOf("a.vue")).toBe("js");
    expect(langOf("a.py")).toBe("py");
    expect(langOf("a.go")).toBeUndefined();
  });
});

describe("resolveImports", () => {
  const root = tempDir();
  writeFiles(root, {
    "src/db/client.ts": "",
    "src/db/index.ts": "",
    "src/ui/Button.tsx": "",
    "src/util/x.js": "",
    "app/__init__.py": "",
    "app/db/__init__.py": "",
    "app/db/models.py": "",
    "app/ui/views.py": "",
    "app/ui/helpers.py": "",
    "src/pyapp/core.py": "",
  });
  const cands = (file: string, content: string): string[][] => resolveImports(root, join(root, file), content).map((r) => r.candidates);

  it("resolves relative TS imports with extension probing", () => {
    expect(cands("src/ui/Button.tsx", `import c from "../db/client";`)).toEqual([["src/db/client.ts"]]);
  });

  it("maps .js specifiers to .ts sources (NodeNext style)", () => {
    expect(cands("src/ui/Button.tsx", `import c from "../db/client.js";`)).toEqual([["src/db/client.ts"]]);
  });

  it("resolves directory imports to index files", () => {
    expect(cands("src/ui/Button.tsx", `import db from "../db";`)).toEqual([["src/db/index.ts"]]);
  });

  it("keeps candidates for files that do not exist yet", () => {
    const c = cands("src/ui/Button.tsx", `import n from "../db/new-thing";`)[0]!;
    expect(c).toContain("src/db/new-thing");
    expect(c).toContain("src/db/new-thing.ts");
  });

  it("bare specifiers keep the package name and add a root path when the first segment exists", () => {
    expect(cands("src/ui/Button.tsx", `import axios from "axios";`)).toEqual([["axios"]]);
    expect(cands("src/ui/Button.tsx", `import c from "src/db/client";`)).toEqual([["src/db/client", "src/db/client.ts"]]);
  });

  it("drops relative targets outside the root", () => {
    expect(cands("src/ui/Button.tsx", `import x from "../../../../outside";`)).toEqual([[]]);
  });

  it("resolves Python absolute imports from the root", () => {
    const c = cands("app/ui/views.py", "from app.db.models import User");
    expect(c[0]).toContain("app/db/models.py");
  });

  it("resolves 'from pkg import submodule' to the submodule file", () => {
    const c = cands("app/ui/views.py", "from app.db import models");
    expect(c[0]).toContain("app/db/__init__.py");
    expect(c[0]).toContain("app/db/models.py");
  });

  it("resolves Python relative imports", () => {
    expect(cands("app/ui/views.py", "from .helpers import h")[0]).toContain("app/ui/helpers.py");
    expect(cands("app/ui/views.py", "from ..db import models")[0]).toContain("app/db/models.py");
    expect(cands("app/ui/views.py", "from ..db.models import User")[0]).toContain("app/db/models.py");
  });

  it("finds Python packages under src/", () => {
    expect(cands("app/ui/views.py", "import pyapp.core")[0]).toContain("src/pyapp/core.py");
  });

  it("returns nothing for unsupported languages", () => {
    expect(resolveImports(root, join(root, "main.go"), `import "fmt"`)).toEqual([]);
  });
});
