/**
 * Local state in `${SCOPE_MODE_HOME:-~/.scope-mode}/projects/<key>/scope.db`,
 * using the built-in node:sqlite (no runtime dependencies).
 *
 * node:sqlite is loaded with process.getBuiltinModule so the module stays
 * importable (and the hook's no-config fast path stays fast) without touching
 * SQLite, and so we can silence its ExperimentalWarning on Node 22 before it
 * is printed into a hook's stderr.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { DatabaseSync as DatabaseSyncT } from "node:sqlite";
import type { Lock } from "./config.js";

type SqliteModule = typeof import("node:sqlite");

let sqlite: SqliteModule | undefined;
function loadSqlite(): SqliteModule {
  if (sqlite) return sqlite;
  const original = process.emitWarning;
  process.emitWarning = function (warning: string | Error, ...rest: unknown[]) {
    const msg = typeof warning === "string" ? warning : warning.message;
    const type = typeof rest[0] === "string" ? rest[0] : (rest[0] as { type?: string } | undefined)?.type;
    if (type === "ExperimentalWarning" && /SQLite/i.test(msg)) return;
    return (original as (...a: unknown[]) => void).call(process, warning, ...rest);
  } as typeof process.emitWarning;
  try {
    const mod = process.getBuiltinModule("node:sqlite") as SqliteModule | undefined;
    if (!mod) throw new Error("node:sqlite is not available; scope-mode needs Node >= 22.13");
    sqlite = mod;
    return mod;
  } finally {
    process.emitWarning = original;
  }
}

/** For `doctor`: returns the SQLite version, or throws with the reason. */
export function sqliteVersion(): string {
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(":memory:");
  try {
    return String((db.prepare("select sqlite_version() as v").get() as { v: string }).v);
  } finally {
    db.close();
  }
}

export function scopeHome(): string {
  return process.env.SCOPE_MODE_HOME || join(homedir(), ".scope-mode");
}

export function projectKey(root: string): string {
  let real = root;
  try {
    real = realpathSync(root);
  } catch {
    /* keep as given */
  }
  const hash = createHash("sha256").update(real).digest("hex").slice(0, 12);
  const name = basename(real).replace(/[^\w.-]/g, "_") || "root";
  return `${name}-${hash}`;
}

export function dbPath(root: string): string {
  return join(scopeHome(), "projects", projectKey(root), "scope.db");
}

export type BaselineSource = "session-start" | "first-touch" | "head";

export interface Baseline {
  path: string;
  existed: boolean;
  content: Buffer | null; // null when absent or too large to keep
  hash: string | null;
  source: BaselineSource;
}

export interface ViolationRow {
  id: number;
  sessionId: string;
  ts: number;
  phase: "pre" | "post" | "check";
  tool: string;
  path: string;
  kind: string;
  message: string;
}

export interface SessionRow {
  id: string;
  agent: string;
  startedAt: number;
  lastSeen: number;
}

/** Files larger than this are tracked by hash only (counted as a file, 0 lines). */
export const MAX_BASELINE_BYTES = 2 * 1024 * 1024;

export function sha(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS baselines (
  session_id TEXT NOT NULL,
  path TEXT NOT NULL,
  existed INTEGER NOT NULL,
  content BLOB,
  hash TEXT,
  source TEXT NOT NULL,
  PRIMARY KEY (session_id, path)
);
CREATE TABLE IF NOT EXISTS lock (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS violations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  phase TEXT NOT NULL,
  tool TEXT NOT NULL,
  path TEXT NOT NULL,
  kind TEXT NOT NULL,
  message TEXT NOT NULL,
  dedupe TEXT
);
CREATE INDEX IF NOT EXISTS violations_session ON violations(session_id, dedupe);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export class Store {
  private constructor(
    readonly db: DatabaseSyncT,
    readonly path: string,
  ) {}

  /** Open (and create when `create`) the project database. */
  static open(root: string, opts: { create: boolean }): Store | undefined {
    const p = dbPath(root);
    if (!opts.create && !existsSync(p)) return undefined;
    mkdirSync(join(p, ".."), { recursive: true });
    const { DatabaseSync } = loadSqlite();
    const db = new DatabaseSync(p);
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
    db.exec(SCHEMA);
    const store = new Store(db, p);
    store.setMeta("root", root);
    return store;
  }

  close(): void {
    this.db.close();
  }

  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  /** Returns true when the session did not exist before. */
  touchSession(id: string, agent: string, now = Date.now()): boolean {
    const r = this.db
      .prepare("INSERT INTO sessions(id, agent, started_at, last_seen) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING")
      .run(id, agent, now, now);
    if (Number(r.changes) === 0) {
      this.db.prepare("UPDATE sessions SET last_seen = ? WHERE id = ?").run(now, id);
      return false;
    }
    return true;
  }

  sessions(): SessionRow[] {
    return (this.db.prepare("SELECT id, agent, started_at, last_seen FROM sessions ORDER BY last_seen DESC").all() as Array<Record<string, unknown>>).map(
      (r) => ({ id: String(r.id), agent: String(r.agent), startedAt: Number(r.started_at), lastSeen: Number(r.last_seen) }),
    );
  }

  getBaseline(sessionId: string, path: string): Baseline | undefined {
    const r = this.db.prepare("SELECT path, existed, content, hash, source FROM baselines WHERE session_id = ? AND path = ?").get(sessionId, path) as
      | Record<string, unknown>
      | undefined;
    return r ? toBaseline(r) : undefined;
  }

  baselines(sessionId: string): Baseline[] {
    return (this.db.prepare("SELECT path, existed, content, hash, source FROM baselines WHERE session_id = ? ORDER BY path").all(sessionId) as Array<
      Record<string, unknown>
    >).map(toBaseline);
  }

  /** Record a baseline unless one exists already (first touch wins). */
  putBaseline(sessionId: string, path: string, content: Buffer | null, source: BaselineSource): void {
    const existed = content !== null;
    const hash = content === null ? null : sha(content);
    const keep = content !== null && content.length <= MAX_BASELINE_BYTES ? content : null;
    this.db
      .prepare("INSERT INTO baselines(session_id, path, existed, content, hash, source) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING")
      .run(sessionId, path, existed ? 1 : 0, keep, hash, source);
  }

  getLock(): Lock | undefined {
    const r = this.db.prepare("SELECT json FROM lock WHERE id = 1").get() as { json: string } | undefined;
    return r ? (JSON.parse(r.json) as Lock) : undefined;
  }

  setLock(lock: Lock): void {
    this.db
      .prepare("INSERT INTO lock(id, json, created_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, created_at = excluded.created_at")
      .run(JSON.stringify(lock), lock.createdAt);
  }

  clearLock(): boolean {
    return Number(this.db.prepare("DELETE FROM lock WHERE id = 1").run().changes) > 0;
  }

  /**
   * Record a violation. With `dedupe`, a violation with the same key in the
   * same session is not recorded again; returns false in that case.
   */
  addViolation(v: Omit<ViolationRow, "id" | "ts">, dedupe?: string, now = Date.now()): boolean {
    if (dedupe) {
      const seen = this.db.prepare("SELECT 1 FROM violations WHERE session_id = ? AND dedupe = ? LIMIT 1").get(v.sessionId, dedupe);
      if (seen) return false;
    }
    this.db
      .prepare("INSERT INTO violations(session_id, ts, phase, tool, path, kind, message, dedupe) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(v.sessionId, now, v.phase, v.tool, v.path, v.kind, v.message, dedupe ?? null);
    return true;
  }

  violations(sessionId?: string): ViolationRow[] {
    const rows = (
      sessionId
        ? this.db.prepare("SELECT * FROM violations WHERE session_id = ? ORDER BY id").all(sessionId)
        : this.db.prepare("SELECT * FROM violations ORDER BY id").all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      sessionId: String(r.session_id),
      ts: Number(r.ts),
      phase: String(r.phase) as ViolationRow["phase"],
      tool: String(r.tool),
      path: String(r.path),
      kind: String(r.kind),
      message: String(r.message),
    }));
  }
}

function toBaseline(r: Record<string, unknown>): Baseline {
  const c = r.content;
  return {
    path: String(r.path),
    existed: Number(r.existed) === 1,
    content: c instanceof Uint8Array ? Buffer.from(c) : null,
    hash: r.hash === null || r.hash === undefined ? null : String(r.hash),
    source: String(r.source) as BaselineSource,
  };
}
