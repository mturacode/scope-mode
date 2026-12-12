import { describe, expect, it } from "vitest";
import { firstMatch, globToRegExp, matchGlob, normalizePath } from "../src/glob.js";

describe("matchGlob", () => {
  const cases: Array<[string, string, boolean]> = [
    // * stays inside a segment
    ["src/*.ts", "src/a.ts", true],
    ["src/*.ts", "src/x/a.ts", false],
    ["src/*", "src/.env", true],
    // ** spans segments, including zero
    ["src/**", "src", true],
    ["src/**", "src/a/b/c.ts", true],
    ["src/**", "srcx/a.ts", false],
    ["src/**/*.ts", "src/a.ts", true],
    ["src/**/*.ts", "src/a/b/c.ts", true],
    ["src/**/*.ts", "src/a/b/c.tsx", false],
    ["**/migrations/**", "migrations/001.sql", true],
    ["**/migrations/**", "db/migrations/001.sql", true],
    ["a/**/b", "a/b", true],
    ["a/**/b", "a/x/y/b", true],
    ["a/**/b", "a/xb", false],
    ["**", "anything/at/all", true],
    // no slash: basename at any depth (gitignore style)
    [".env*", ".env", true],
    [".env*", "config/.env.local", true],
    ["pnpm-lock.yaml", "packages/app/pnpm-lock.yaml", true],
    ["*.lock", "Cargo.lock", true],
    // leading ./ or / anchors to the root
    ["/pnpm-lock.yaml", "packages/app/pnpm-lock.yaml", false],
    ["/pnpm-lock.yaml", "pnpm-lock.yaml", true],
    ["./README.md", "docs/README.md", false],
    // trailing slash = directory and everything below
    ["dist/", "dist/a/b.js", true],
    ["dist/", "dist", true],
    // ?, classes, braces
    ["file?.ts", "file1.ts", true],
    ["file?.ts", "file10.ts", false],
    ["v[0-9].txt", "v3.txt", true],
    ["v[!0-9].txt", "v3.txt", false],
    ["v[!0-9].txt", "vx.txt", true],
    ["src/**/*.{ts,tsx}", "src/ui/Button.tsx", true],
    ["src/**/*.{ts,tsx}", "src/ui/Button.js", false],
    ["{src,lib}/{a,b{1,2}}.ts", "lib/b2.ts", true],
    ["{src,lib}/{a,b{1,2}}.ts", "lib/b3.ts", false],
    ["{single}.ts", "{single}.ts", true],
    // regex metacharacters are literal
    ["a+b(c).ts", "a+b(c).ts", true],
    ["a.ts", "axts", false],
    ["$x^.ts", "$x^.ts", true],
    // escapes
    ["\\*.ts", "*.ts", true],
    ["\\*.ts", "a.ts", false],
    // .github/workflows
    [".github/workflows/**", ".github/workflows/ci.yml", true],
    [".github/workflows/**", "x/.github/workflows/ci.yml", false],
  ];
  for (const [pattern, path, expected] of cases) {
    it(`${pattern} ${expected ? "matches" : "does not match"} ${path}`, () => {
      expect(matchGlob(path, pattern)).toBe(expected);
    });
  }

  it("normalizes Windows separators and ./ in paths", () => {
    expect(matchGlob("src\\db\\client.ts", "src/db/**")).toBe(true);
    expect(matchGlob("./src/a.ts", "src/*.ts")).toBe(true);
    expect(normalizePath(".//src//a/")).toBe("src/a");
  });

  it("caches compiled patterns", () => {
    expect(globToRegExp("src/**")).toBe(globToRegExp("src/**"));
  });

  it("firstMatch returns the matching pattern", () => {
    expect(firstMatch("src/db/x.ts", ["test/**", "src/db/**", "src/**"])).toBe("src/db/**");
    expect(firstMatch("docs/x.md", ["src/**"])).toBeUndefined();
  });
});
