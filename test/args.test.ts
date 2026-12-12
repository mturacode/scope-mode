import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.js";

describe("parseArgs", () => {
  it("collects multi-value globs until the next flag", () => {
    const a = parseArgs(["lock", "--allow", "src/a/**", "src/b/**", "--files", "3", "--deny=x"]);
    expect(a.positional).toEqual(["lock"]);
    expect(a.flags.get("allow")).toEqual(["src/a/**", "src/b/**"]);
    expect(a.flags.get("files")).toEqual(["3"]);
    expect(a.flags.get("deny")).toEqual(["x"]);
  });
  it("boolean flags do not eat the next argument", () => {
    const a = parseArgs(["setup", "--dry-run", "--agent", "codex"]);
    expect(a.flags.get("dry-run")).toEqual(["true"]);
    expect(a.flags.get("agent")).toEqual(["codex"]);
  });
});
