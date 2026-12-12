import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { checkLayers, checkPath } from "../src/rules.js";
import { tempDir, writeFiles } from "./helpers.js";

const cfg = parseConfig(
  JSON.stringify({
    allow: ["src/**"],
    deny: [".env*", "src/generated/**"],
    layers: [{ from: "src/ui/**", mayNotImport: ["src/db/**", "pg"] }],
  }),
);

describe("checkPath", () => {
  it("allows paths inside allow", () => expect(checkPath("src/auth/login.ts", cfg)).toBeUndefined());
  it("denies outside allow with an actionable message", () => {
    const f = checkPath("lib/x.ts", cfg)!;
    expect(f.kind).toBe("allow");
    expect(f.message).toBe("lib/x.ts is outside allow [src/**]; ask the user or widen scope with scope-mode lock --allow '<glob>'");
  });
  it("deny wins over allow", () => expect(checkPath("src/generated/api.ts", cfg)!.kind).toBe("deny"));
  it("deny without slash matches at any depth", () => expect(checkPath("src/.env.local", cfg)!.message).toContain('deny ".env*"'));
  it(".scope.json is always denied", () => {
    expect(checkPath(".scope.json", parseConfig("{}"))!.kind).toBe("deny");
    expect(checkPath("pkg/.scope.json", parseConfig("{}"))).toBeUndefined();
  });
  it("empty allow means everything not denied", () => expect(checkPath("anything.md", parseConfig("{}"))).toBeUndefined());
});

describe("checkLayers", () => {
  const root = tempDir();
  writeFiles(root, { "src/db/client.ts": "", "src/api/users.ts": "" });
  const file = "src/ui/Button.tsx";
  const abs = join(root, file);

  it("flags a new forbidden import", () => {
    const f = checkLayers(root, file, abs, `import { q } from "../db/client";`, "", cfg);
    expect(f).toHaveLength(1);
    expect(f[0]!.message).toContain(`may not import "../db/client" (src/db/client.ts matches mayNotImport "src/db/**"`);
  });
  it("flags forbidden packages by name", () => {
    expect(checkLayers(root, file, abs, `import pg from "pg";`, null, cfg)).toHaveLength(1);
  });
  it("allows imports of permitted layers", () => {
    expect(checkLayers(root, file, abs, `import { u } from "../api/users";`, "", cfg)).toEqual([]);
  });
  it("does not flag a forbidden import that was already there", () => {
    const old = `import { q } from "../db/client";\n`;
    expect(checkLayers(root, file, abs, old + "export const x = 1;\n", old, cfg)).toEqual([]);
  });
  it("only applies to files matching from", () => {
    expect(checkLayers(root, "src/api/users.ts", join(root, "src/api/users.ts"), `import "../db/client";`, "", cfg)).toEqual([]);
  });
});
