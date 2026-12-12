# scope-mode

A drop-in hook that keeps a coding agent (Claude Code, Codex CLI) inside the scope in `.scope.json`, enforced before each edit rather than afterwards. TypeScript, zero runtime deps, Node >= 22.13 (`node:sqlite`).

## Commands

- `pnpm typecheck`: `tsc --noEmit` over src, test, bench and scripts.
- `pnpm test`: builds `dist/` and then runs vitest. The integration tests spawn `dist/cli.js`, so always run the full script, not bare `vitest`.
- `pnpm bench`: Pre hook latency. Update the README table only with numbers you measured, and include the machine info.
- `./scripts/e2e-claude.sh`: one real Claude Code run in a temp repo with temp settings. It costs tokens, and it is not in CI.

## Layout

| File | Role |
| --- | --- |
| `src/cli.ts` | Commands. |
| `src/args.ts` | Argv parser. |
| `src/hooks.ts` | Hook adapters: Claude payloads, Codex `apply_patch` and the output JSON. |
| `src/engine.ts` | Session baselines and evaluation (Pre: projected content; Post: git working tree). |
| `src/rules.ts` | Path and layer rules. |
| `src/budget.ts` | Line and file counting. |
| `src/imports.ts` | Regex import extraction and resolution. |
| `src/glob.ts` | Own glob matcher. |
| `src/edit.ts` | Edit tool semantics. |
| `src/patch.ts` | Codex patch grammar. |
| `src/store.ts` | SQLite store under `$SCOPE_MODE_HOME`. |
| `src/setup.ts` | Idempotent settings merge. |
| `src/check.ts` | CI mode. |

## Rules for changes

- Hook payload or output changes must match the official docs: <https://code.claude.com/docs/en/hooks> and <https://developers.openai.com/codex/hooks>. Do not guess field names.
- Pre prints nothing to allow. Never emit `permissionDecision: "allow"`, because that would skip the user's permission prompts.
- An invalid config fails closed. An internal error fails open, unless `SCOPE_MODE_FAIL_CLOSED=1` is set.
- Tests use temp git repos and a temp `SCOPE_MODE_HOME`. They never touch `~/.claude`, `~/.codex` or `~/.scope-mode`.
- No runtime dependencies. Any LLM feature (not in v0) must go through `TURAC_LLM_ROUTER_URL` / `TURAC_LLM_ROUTER_KEY`.
