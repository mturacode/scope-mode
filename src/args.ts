/** Minimal argv parser: --flag value, --flag=value, boolean flags, multi-value --allow/--deny. */

export interface Args {
  positional: string[];
  flags: Map<string, string[]>;
}

export const MULTI = new Set(["allow", "deny"]);
export const BOOL = new Set(["force", "dry-run", "purge-data", "json", "help", "version"]);

export function parseArgs(argv: string[]): Args {
  const positional: string[] = [];
  const flags = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    let name = a.slice(2);
    let inline: string | undefined;
    const eq = name.indexOf("=");
    if (eq !== -1) {
      inline = name.slice(eq + 1);
      name = name.slice(0, eq);
    }
    const vals = flags.get(name) ?? [];
    if (inline !== undefined) vals.push(inline);
    else if (BOOL.has(name)) vals.push("true");
    else if (MULTI.has(name)) {
      while (i + 1 < argv.length && !argv[i + 1]!.startsWith("--")) vals.push(argv[++i]!);
    } else if (i + 1 < argv.length) vals.push(argv[++i]!);
    flags.set(name, vals);
  }
  return { positional, flags };
}

