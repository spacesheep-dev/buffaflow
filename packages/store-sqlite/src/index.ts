// RunStore, Timer, Lock and Limiter on one SQLite file, through node:sqlite (Node 22.5+: no native dependencies).
// Several processes may open the same file: appends, start keys, wakes, locks and limits stay correct across them.
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import {
  ConflictError,
  apply,
  indexRowOf,
  setOwn,
  waitingSql,
  waitRank,
  WAIT_ORDER,
  WAITING_SQL_KEY,
  type BlobRef,
  type Clock,
  type JournalEntry,
  type Json,
  type Limiter,
  type ListRunsQuery,
  type Lock,
  type NewEntry,
  type RunId,
  type RunIndexRow,
  type RunStatus,
  type RunStore,
  type Timer,
} from "@buffaflow/core";

/** Limits per node type, per scope. "*" covers types not named; a type with neither is unlimited. */
export type LimitConfig = Record<string, { concurrent?: number; perMinute?: number }>;

export interface SqliteOptions {
  /** The engine's clock: wake times and the limiter's minute use it. Default: Date.now. */
  clock?: Clock;
  limits?: LimitConfig;
  /** How long a lock outlives a holder that died (ms). Held locks renew every leaseMs / 3. Default 10s. */
  leaseMs?: number;
  /** "normal" (default) survives a process crash; "full" also survives power loss, slower per append. */
  durability?: "normal" | "full";
  /** A wake whose handler threw, or whose process died, comes again after this long (ms). Default 30s. */
  redeliverMs?: number;
  /** A limiter slot whose holder never released it (a crash) frees itself after this long (ms). Default 15 min. */
  slotTtlMs?: number;
  /** When `concurrent` is full, retryAt is now + this (ms). Default 1s. */
  busyRetryMs?: number;
  /**
   * Group commit (default true): one commit per append instead of four. A `putIndex` that changes only `steps` and
   * `updatedAt` is kept in memory and written inside the next append's transaction, or when the current tick ends,
   * whichever is first; this connection reads it back at once. Any other change (status, endedAt, summary, a new
   * row) is written before `putIndex` resolves. A run's lock lease is kept until the tick ends, so back-to-back
   * transactions on a run take it once. An append is still committed before its promise resolves.
   * false: every write commits by itself.
   *
   * Either way an append marks its run's index row as behind, in the append's own transaction, and the row's write
   * clears the mark. Opening the file rebuilds every marked row from its journal, so a crash between an append
   * and its index write never leaves a row wrong for good.
   */
  groupCommit?: boolean;
  /**
   * How often (ms) a process that stays up looks for index rows an append left behind and rebuilds them, as
   * opening the file does. Default 30s; 0: only on open.
   */
  sweepMs?: number;
}

/** A Timer that a process drives: start() delivers due wakes to onWake until stop() is called. */
export interface PollingTimer extends Timer {
  /** Deliver due wakes to onWake. A wake is removed once onWake resolves; if it throws, it comes again later. */
  start(onWake: (run: RunId) => void | Promise<void>, everyMs?: number): () => void;
}

export interface SqliteBackend {
  store: RunStore;
  timer: PollingTimer;
  lock: Lock;
  limiter: Limiter;
  /** The underlying connection, for tools that want to look inside. */
  db: DatabaseSync;
  close(): Promise<void>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS journal (
  run TEXT NOT NULL, seq INTEGER NOT NULL, entry TEXT NOT NULL,
  PRIMARY KEY (run, seq)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS runs (
  run TEXT PRIMARY KEY, scope TEXT NOT NULL, workflow TEXT NOT NULL, graph_version TEXT NOT NULL,
  status TEXT NOT NULL, failed INTEGER NOT NULL, started_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  ended_at INTEGER, summary TEXT, steps INTEGER NOT NULL,
  seq INTEGER NOT NULL DEFAULT 0, stale INTEGER NOT NULL DEFAULT 0, deadline INTEGER, waiting_on INTEGER
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS unindexed (run TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS runs_by_start ON runs (started_at DESC, run DESC);
CREATE INDEX IF NOT EXISTS runs_by_failed ON runs (failed DESC, started_at DESC, run DESC);
CREATE INDEX IF NOT EXISTS runs_by_scope ON runs (scope, started_at DESC, run DESC);
CREATE INDEX IF NOT EXISTS runs_by_scope_failed ON runs (scope, failed DESC, started_at DESC, run DESC);
CREATE INDEX IF NOT EXISTS runs_by_workflow ON runs (scope, workflow, started_at DESC, run DESC);
CREATE TABLE IF NOT EXISTS start_keys (
  scope TEXT NOT NULL, key TEXT NOT NULL, run TEXT NOT NULL, PRIMARY KEY (scope, key)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS blobs (id TEXT PRIMARY KEY, bytes INTEGER NOT NULL, data BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS shared_state (
  scope TEXT NOT NULL, workflow TEXT NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL,
  PRIMARY KEY (scope, workflow, field)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS wakes (run TEXT PRIMARY KEY, at INTEGER NOT NULL, claim TEXT);
CREATE INDEX IF NOT EXISTS wakes_by_at ON wakes (at);
CREATE TABLE IF NOT EXISTS leases (name TEXT PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS limiter_slots (
  scope TEXT NOT NULL, type TEXT NOT NULL, id TEXT NOT NULL, expires INTEGER NOT NULL,
  PRIMARY KEY (scope, type, id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS limiter_starts (scope TEXT NOT NULL, type TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS limiter_starts_by_at ON limiter_starts (scope, type, at);
`;

const systemClock: Clock = { now: () => Date.now() };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Open (or create) a SQLite file and give the four parts an engine needs. ":memory:" works for tests. */
export function openSqlite(path: string, opts: SqliteOptions = {}): SqliteBackend {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout = 10000`);
  if (path !== ":memory:") db.exec(`PRAGMA journal_mode = WAL`);
  db.exec(`PRAGMA synchronous = ${opts.durability === "full" ? "FULL" : "NORMAL"}`);
  db.exec(`PRAGMA temp_store = MEMORY`);
  db.exec(`PRAGMA cache_size = -32000`);
  tx(db, () => {
    db.exec(SCHEMA);
    // Files from before the index rows knew their journal seq.
    const cols = (db.prepare(`PRAGMA table_info(runs)`).all() as Array<{ name: string }>).map((c) => c.name);
    if (!cols.includes("seq")) db.exec(`ALTER TABLE runs ADD COLUMN seq INTEGER NOT NULL DEFAULT 0`);
    if (!cols.includes("stale")) db.exec(`ALTER TABLE runs ADD COLUMN stale INTEGER NOT NULL DEFAULT 0`);
    if (!cols.includes("deadline")) db.exec(`ALTER TABLE runs ADD COLUMN deadline INTEGER`);
    // What a waiting run waits on, as its place in the list (waitRank). Rows from before it are left without one.
    if (!cols.includes("waiting_on")) db.exec(`ALTER TABLE runs ADD COLUMN waiting_on INTEGER`);
    db.exec(`CREATE INDEX IF NOT EXISTS runs_stale ON runs (run) WHERE stale = 1`);
    db.exec(`CREATE INDEX IF NOT EXISTS runs_waiting ON runs (${WAITING_SQL_KEY}) WHERE status = 'waiting'`);
  });

  const clock = opts.clock ?? systemClock;
  const group = opts.groupCommit !== false;
  const store = new SqliteRunStore(db, group);
  const timer = new SqliteTimer(db, clock, opts.redeliverMs ?? 30_000);
  const lock = new SqliteLock(db, opts.leaseMs ?? 10_000, group);
  const limiter = new SqliteLimiter(db, clock, opts.limits ?? {}, opts.slotTtlMs ?? 15 * 60_000, opts.busyRetryMs ?? 1000);
  const sweep = (): void => {
    try {
      if (db.isOpen) store.reconcile(SWEEP_QUIET_MS);
    } catch {
      // busy: the rows stay marked, and the next sweep or open tries again
    }
  };
  try {
    store.reconcile();
  } catch {
    // busy, as above
  }
  const sweepMs = opts.sweepMs ?? 30_000;
  const sweeping = sweepMs > 0 ? setInterval(sweep, sweepMs) : undefined;
  sweeping?.unref?.();
  let closed = false;
  return {
    store,
    timer,
    lock,
    limiter,
    db,
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(sweeping);
      timer.stopAll();
      await lock.drain();
      store.flush();
      db.close();
    },
  };
}

/** A sweep leaves alone a run this connection appended to this recently: its own index write is on its way. */
const SWEEP_QUIET_MS = 5000;

/** Run fn in a write transaction (BEGIN IMMEDIATE: takes the write lock up front, so no upgrade deadlocks). */
function tx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw e;
  }
}

// ---------- the store ----------

type Row = Record<string, unknown>;

export class SqliteRunStore implements RunStore {
  private db: DatabaseSync;
  private q: Record<string, StatementSync>;
  private listCache = new Map<string, StatementSync>();
  private group: boolean;
  /** Index rows not yet written (group commit): the next append's transaction, or the end of this tick, writes them. */
  private pending = new Map<RunId, { row: RunIndexRow; seq: number }>();
  /** The last row this connection was given per run: tells a steps-only change from one that must be written now. */
  private last = new Map<RunId, RunIndexRow>();
  /** The journal's last seq per run as this connection last saw it: the seq an index row stands for. */
  private known = new Map<RunId, number>();
  /** When this connection last appended to a run (wall clock). */
  private appendedAt = new Map<RunId, number>();
  private flushAt: ReturnType<typeof setImmediate> | undefined;

  constructor(db: DatabaseSync, groupCommit = false) {
    this.group = groupCommit;
    this.db = db;
    const p = (sql: string) => db.prepare(sql);
    this.q = {
      lastSeq: p(`SELECT coalesce(max(seq), 0) AS s FROM journal WHERE run = ?`),
      insert: p(`INSERT INTO journal (run, seq, entry) VALUES (?, ?, ?)`),
      read: p(`SELECT entry FROM journal WHERE run = ? AND seq > ? ORDER BY seq LIMIT ?`),
      // A page as one JSON array: one string and one parse, a third faster than a row and a parse per entry.
      readPage: p(`SELECT '[' || group_concat(entry, ',') || ']' AS j
        FROM (SELECT entry FROM journal WHERE run = ? AND seq > ? ORDER BY seq LIMIT ?)`),
      // A row stands for the journal up to `seq`, and never replaces one that stands for more.
      putIndex: p(`INSERT INTO runs (run, scope, workflow, graph_version, status, failed, started_at, updated_at, ended_at, summary, steps, seq, deadline, waiting_on, stale)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
        ON CONFLICT (run) DO UPDATE SET scope = excluded.scope, workflow = excluded.workflow,
          graph_version = excluded.graph_version, status = excluded.status, failed = excluded.failed,
          started_at = excluded.started_at, updated_at = excluded.updated_at, ended_at = excluded.ended_at,
          summary = excluded.summary, steps = excluded.steps, seq = excluded.seq, deadline = excluded.deadline,
          waiting_on = excluded.waiting_on
        WHERE runs.seq <= excluded.seq`),
      // An append leaves its run's row behind the journal (stale), or with no row at all (unindexed).
      markStale: p(`UPDATE runs SET stale = 1 WHERE run = ? AND stale = 0`),
      markNew: p(`INSERT INTO unindexed (run) VALUES (?) ON CONFLICT DO NOTHING`),
      indexed: p(`DELETE FROM unindexed WHERE run = ?`),
      // The row has caught up with the journal.
      settle: p(`UPDATE runs SET stale = 0 WHERE run = ? AND stale = 1
        AND seq >= (SELECT coalesce(max(seq), 0) FROM journal WHERE run = ?)`),
      behind: p(`SELECT run FROM unindexed UNION SELECT run FROM runs WHERE stale = 1`),
      // The usual change (a step went by) touches no indexed column: this leaves the five indexes alone, which
      // halves the cost of a commit. No row changed: the full statement above runs.
      touchIndex: p(`UPDATE runs SET updated_at = ?, ended_at = ?, summary = ?, steps = ?, seq = ?, deadline = ?, waiting_on = ?
        WHERE run = ? AND seq <= ? AND scope = ? AND workflow = ? AND graph_version = ? AND status = ? AND started_at = ?`),
      getIndex: p(`SELECT * FROM runs WHERE run = ?`),
      claim: p(`INSERT INTO start_keys (scope, key, run) VALUES (?, ?, ?) ON CONFLICT DO NOTHING`),
      claimed: p(`SELECT run FROM start_keys WHERE scope = ? AND key = ?`),
      putBlob: p(`INSERT INTO blobs (id, bytes, data) VALUES (?, ?, ?) ON CONFLICT DO NOTHING`),
      getBlob: p(`SELECT data FROM blobs WHERE id = ?`),
      getState: p(`SELECT field, value FROM shared_state WHERE scope = ? AND workflow = ?`),
      setState: p(`INSERT INTO shared_state (scope, workflow, field, value) VALUES (?, ?, ?, ?)
        ON CONFLICT DO UPDATE SET value = excluded.value`),
    };
  }

  async append(run: RunId, entries: NewEntry[], expectSeq: number): Promise<number> {
    // Serialize before the transaction: a value JSON can't hold fails here, with nothing written.
    const rows = entries.map((e, i) => JSON.stringify({ seq: expectSeq + 1 + i, ...e }));
    // Index rows waiting to be written go in this transaction too. They stay written when the append conflicts.
    let conflict: ConflictError | undefined;
    const end = tx(this.db, () => {
      const actual = (this.q.lastSeq!.get(run) as { s: number }).s;
      if (actual !== expectSeq) conflict = new ConflictError(run, expectSeq, actual);
      for (const [id, w] of this.pending) {
        this.writeIndex(w.row, w.seq);
        // This run's row is about to fall behind again: its mark stays.
        if (conflict || id !== run) this.q.settle!.run(id, id);
      }
      if (conflict) return actual;
      for (let i = 0; i < rows.length; i++) this.q.insert!.run(run, expectSeq + 1 + i, rows[i]!);
      // In the same transaction: the index row is now behind the journal. Its next write, or the next open, mends it.
      if (rows.length) {
        if (expectSeq === 0) this.q.markNew!.run(run);
        this.q.markStale!.run(run);
      }
      return expectSeq + rows.length;
    });
    this.pending.clear();
    this.know(run, end);
    if (conflict) throw conflict;
    if (this.appendedAt.size > 50_000) this.appendedAt.clear();
    this.appendedAt.set(run, Date.now());
    return end;
  }

  private know(run: RunId, seq: number): void {
    if (this.known.size > 50_000) this.known.clear();
    this.known.set(run, seq);
  }

  /** Inside a transaction: write a row that stands for the journal up to `seq`. */
  private writeIndex(r: RunIndexRow, seq: number): void {
    const touched = this.q.touchIndex!.run(
      r.updatedAt, r.endedAt ?? null, r.summary ?? null, r.steps, seq, r.deadline ?? null, rankOf(r),
      r.run, seq, r.scope, r.workflow, r.graphVersion, r.status, r.startedAt,
    );
    if (touched.changes === 1) return;
    this.q.putIndex!.run(
      r.run, r.scope, r.workflow, r.graphVersion, r.status, r.status === "failed" ? 1 : 0,
      r.startedAt, r.updatedAt, r.endedAt ?? null, r.summary ?? null, r.steps, seq, r.deadline ?? null, rankOf(r),
    );
    this.q.indexed!.run(r.run);
  }

  /** Write the index rows still in memory (group commit). close() calls it. */
  flush(): void {
    if (this.flushAt !== undefined) {
      clearImmediate(this.flushAt);
      this.flushAt = undefined;
    }
    if (!this.pending.size || !this.db.isOpen) return;
    tx(this.db, () => {
      for (const [id, w] of this.pending) {
        this.writeIndex(w.row, w.seq);
        this.q.settle!.run(id, id);
      }
    });
    this.pending.clear();
  }

  /**
   * Rebuild, from its journal, every index row an append left behind (a crash between an append and its index
   * write). openSqlite calls it, then every `sweepMs`. A run another process is writing right now is left to that
   * process: a row is only written if the journal hasn't moved since it was read. `quietMs`: skip runs this
   * connection appended to that recently. Returns how many rows it wrote.
   */
  reconcile(quietMs = 0): number {
    let mended = 0;
    const now = Date.now();
    for (const { run } of this.q.behind!.all() as Array<{ run: string }>) {
      if (this.pending.has(run)) continue;
      if (quietMs > 0 && now - (this.appendedAt.get(run) ?? -Infinity) < quietMs) continue;
      let row: RunIndexRow;
      let seq = 0;
      try {
        let st: ReturnType<typeof apply> | undefined;
        for (;;) {
          const page = this.q.read!.all(run, seq, 2000) as Array<{ entry: string }>;
          if (!page.length) break;
          for (const r of page) {
            const e = JSON.parse(r.entry) as JournalEntry;
            st = apply(st, e);
            seq = e.seq;
          }
        }
        if (!st) continue;
        row = indexRowOf(st);
      } catch {
        continue; // not a journal this engine can read: nothing to rebuild a row from
      }
      mended += tx(this.db, () => {
        if ((this.q.lastSeq!.get(run) as { s: number }).s !== seq) return 0;
        this.writeIndex(row, seq);
        this.q.settle!.run(run, run);
        return 1;
      });
    }
    return mended;
  }

  async read(run: RunId, afterSeq = 0, limit?: number): Promise<JournalEntry[]> {
    const j = (this.q.readPage!.get(run, afterSeq, limit ?? -1) as { j: string | null } | undefined)?.j;
    if (j == null) return [];
    const page = JSON.parse(j) as JournalEntry[];
    // SQLite joins the rows in the order the inner query gives them, but doesn't promise to. A journal has no gaps,
    // so the order is checked for free; should it ever be off, read the plain way.
    let inOrder = true;
    for (let i = 0, seq = page[0]!.seq; i < page.length; i++, seq++) {
      if (page[i]!.seq !== seq) {
        inOrder = false;
        break;
      }
    }
    if (inOrder && page[0]!.seq > afterSeq) return page;
    const rows = this.q.read!.all(run, afterSeq, limit ?? -1) as Array<{ entry: string }>;
    const out = new Array<JournalEntry>(rows.length);
    for (let i = 0; i < rows.length; i++) out[i] = JSON.parse(rows[i]!.entry) as JournalEntry;
    return out;
  }

  async lastSeq(run: RunId): Promise<number> {
    const seq = (this.q.lastSeq!.get(run) as { s: number }).s;
    this.know(run, seq);
    return seq;
  }

  async putIndex(r: RunIndexRow): Promise<void> {
    const seq = this.known.get(r.run) ?? (await this.lastSeq(r.run));
    const prev = this.last.get(r.run);
    if (this.last.size > 20_000) this.last.clear();
    this.last.set(r.run, { ...r });
    // Only steps and updatedAt moved: it can wait for the next append's transaction. Anything a list filters or
    // shows a person (a status, an end, a summary, a deadline, what it waits on), and a run's first row, is in the file before this resolves.
    const small = this.group && prev !== undefined && prev.status === r.status && prev.endedAt === r.endedAt &&
      prev.summary === r.summary && prev.deadline === r.deadline && prev.waitingOn === r.waitingOn && prev.scope === r.scope && prev.workflow === r.workflow &&
      prev.graphVersion === r.graphVersion && prev.startedAt === r.startedAt;
    if (!small) {
      this.pending.delete(r.run);
      tx(this.db, () => {
        this.writeIndex(r, seq);
        this.q.settle!.run(r.run, r.run);
      });
      return;
    }
    this.pending.set(r.run, { row: { ...r }, seq });
    this.flushAt ??= setImmediate(() => {
      this.flushAt = undefined;
      try {
        this.flush();
      } catch {
        // busy or closed: the rows stay in memory for the next append, read or close
      }
    });
  }

  async getIndex(run: RunId): Promise<RunIndexRow | undefined> {
    const waiting = this.pending.get(run);
    if (waiting) return { ...waiting.row };
    const row = this.q.getIndex!.get(run) as Row | undefined;
    return row && toIndexRow(row);
  }

  async listRuns(q: ListRunsQuery): Promise<{ runs: RunIndexRow[]; cursor?: string }> {
    this.flush();
    const built = buildListQuery(q, () => "?");
    let stmt = this.listCache.get(built.sql);
    if (!stmt) {
      stmt = this.db.prepare(built.sql);
      if (this.listCache.size > 64) this.listCache.clear();
      this.listCache.set(built.sql, stmt);
    }
    const rows = (stmt.all(...(built.params as Array<string | number>)) as Row[]).map(toIndexRow);
    return built.page(rows);
  }

  async claimStartKey(scope: string, startKey: string, run: RunId): Promise<RunId> {
    this.q.claim!.run(scope, startKey, run);
    return (this.q.claimed!.get(scope, startKey) as { run: string }).run;
  }

  async putBlob(data: Uint8Array): Promise<BlobRef> {
    const id = `sha256:${createHash("sha256").update(data).digest("hex")}`;
    this.q.putBlob!.run(id, data.byteLength, data);
    return { blob: id, bytes: data.byteLength };
  }

  async getBlob(ref: BlobRef): Promise<Uint8Array> {
    const row = this.q.getBlob!.get(ref.blob) as { data: Uint8Array } | undefined;
    if (!row) throw new Error(`no blob ${ref.blob}`);
    return row.data;
  }

  async getSharedState(scope: string, workflow: string): Promise<Record<string, Json>> {
    const out: Record<string, Json> = {};
    for (const r of this.q.getState!.all(scope, workflow) as Array<{ field: string; value: string }>) {
      setOwn(out, r.field, JSON.parse(r.value) as Json); // a field may be called __proto__
    }
    return out;
  }

  async setSharedState(scope: string, workflow: string, field: string, value: Json): Promise<void> {
    this.q.setState!.run(scope, workflow, field, JSON.stringify(value));
  }
}

function toIndexRow(r: Row): RunIndexRow {
  const out: RunIndexRow = {
    run: r.run as string,
    scope: r.scope as string,
    workflow: r.workflow as string,
    graphVersion: r.graph_version as string,
    status: r.status as RunStatus,
    startedAt: Number(r.started_at),
    updatedAt: Number(r.updated_at),
    steps: Number(r.steps),
  };
  if (r.ended_at != null) out.endedAt = Number(r.ended_at);
  if (r.summary != null) out.summary = r.summary as string;
  if (r.deadline != null) out.deadline = Number(r.deadline);
  const on = r.waiting_on == null ? undefined : WAIT_ORDER[Number(r.waiting_on)];
  if (on) out.waitingOn = on;
  return out;
}

/** The `waiting_on` column: where the row's kind of wait comes in a list of waiting runs. Null: it isn't waiting. */
const rankOf = (r: RunIndexRow): number | null => (r.waitingOn === undefined ? null : waitRank(r.waitingOn));

const LIST_COLUMNS = "run, scope, workflow, graph_version, status, started_at, updated_at, ended_at, summary, steps, deadline, waiting_on";

// ---------- listRuns: keyset paging, shared shape with the Postgres store ----------

interface Cursor {
  f?: 0 | 1; // failedFirst only: the last row's failed flag
  t: number; // its startedAt
  r: string; // its run id
}

/** The SQL for one page, newest first (failed first when asked), with `?` or `$n` placeholders. */
export function buildListQuery(q: ListRunsQuery, ph: (n: number) => string) {
  if (q.order === "waiting") {
    const w = waitingSql(q, ph);
    return { sql: `SELECT ${LIST_COLUMNS} FROM runs${w.tail}`, params: w.params as unknown[], page: w.page };
  }
  const where: string[] = [];
  const params: unknown[] = [];
  const p = (v: unknown) => ph(params.push(v));
  if (q.scope !== undefined) where.push(`scope = ${p(q.scope)}`);
  if (q.workflow !== undefined) where.push(`workflow = ${p(q.workflow)}`);
  if (q.status && q.status.length > 0) where.push(`status IN (${q.status.map((s) => p(s)).join(", ")})`);
  if (q.before !== undefined) where.push(`started_at < ${p(q.before)}`);
  const ff = q.failedFirst === true;
  if (q.cursor) {
    const c = decodeCursor(q.cursor);
    if (ff) where.push(`(failed, started_at, run) < (${p(c.f ?? 0)}, ${p(c.t)}, ${p(c.r)})`);
    else where.push(`(started_at, run) < (${p(c.t)}, ${p(c.r)})`);
  }
  const limit = Math.min(Math.max(Math.trunc(q.limit ?? 50), 1), 500);
  const sql =
    `SELECT ${LIST_COLUMNS} FROM runs` +
    (where.length ? ` WHERE ${where.join(" AND ")}` : "") +
    ` ORDER BY ${ff ? "failed DESC, " : ""}started_at DESC, run DESC LIMIT ${p(limit + 1)}`;
  return {
    sql,
    params,
    page(rows: RunIndexRow[]): { runs: RunIndexRow[]; cursor?: string } {
      if (rows.length <= limit) return { runs: rows };
      const runs = rows.slice(0, limit);
      const last = runs[runs.length - 1]!;
      const c: Cursor = { t: last.startedAt, r: last.run };
      if (ff) c.f = last.status === "failed" ? 1 : 0;
      return { runs, cursor: Buffer.from(JSON.stringify(c)).toString("base64url") };
    },
  };
}

function decodeCursor(s: string): Cursor {
  try {
    const c = JSON.parse(Buffer.from(s, "base64url").toString("utf8")) as Cursor;
    if (typeof c.t === "number" && typeof c.r === "string") return c;
  } catch {
    // fall through
  }
  throw new Error(`bad cursor: ${s}`);
}

// ---------- the timer: a wakes table, polled ----------

export class SqliteTimer implements PollingTimer {
  private db: DatabaseSync;
  private clock: Clock;
  private redeliverMs: number;
  private q: Record<string, StatementSync>;
  private loops = new Set<{ kick(at: number): void; stop(): void }>();

  constructor(db: DatabaseSync, clock: Clock, redeliverMs: number) {
    this.db = db;
    this.clock = clock;
    this.redeliverMs = redeliverMs;
    this.q = {
      set: db.prepare(`INSERT INTO wakes (run, at, claim) VALUES (?, ?, NULL)
        ON CONFLICT (run) DO UPDATE SET at = excluded.at, claim = NULL`),
      clear: db.prepare(`DELETE FROM wakes WHERE run = ?`),
      // Claiming pushes the wake forward by redeliverMs: if this process dies before onWake finishes, it comes again.
      claim: db.prepare(`UPDATE wakes SET at = ?, claim = ? WHERE run IN (
        SELECT run FROM wakes WHERE at <= ? ORDER BY at LIMIT 256) RETURNING run`),
      done: db.prepare(`DELETE FROM wakes WHERE run = ? AND claim = ?`),
      next: db.prepare(`SELECT min(at) AS at FROM wakes`),
    };
  }

  async wakeAt(run: RunId, at: number): Promise<void> {
    this.q.set!.run(run, Math.ceil(at));
    for (const l of this.loops) l.kick(at);
  }

  async clear(run: RunId): Promise<void> {
    this.q.clear!.run(run);
  }

  start(onWake: (run: RunId) => void | Promise<void>, everyMs = 250): () => void {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let dueAt = Infinity;
    let stopped = false;
    const schedule = (at: number) => {
      if (stopped) return;
      const at2 = Math.min(at, Date.now() + everyMs);
      if (timer && at2 >= dueAt) return;
      if (timer) clearTimeout(timer);
      dueAt = at2;
      timer = setTimeout(tick, Math.max(0, at2 - Date.now()));
      timer.unref?.();
    };
    const tick = () => {
      timer = undefined;
      dueAt = Infinity;
      if (stopped) return;
      try {
        const now = this.clock.now();
        const claim = randomUUID();
        const runs = this.q.claim!.all(now + this.redeliverMs, claim, now) as Array<{ run: string }>;
        for (const { run } of runs) {
          Promise.resolve()
            .then(() => onWake(run))
            .then(
              () => {
                if (this.db.isOpen) this.q.done!.run(run, claim);
              },
              () => {}, // stays claimed: it comes again after redeliverMs
            );
        }
        const next = (this.q.next!.get() as { at: number | null }).at;
        // A full batch means more are due now.
        schedule(runs.length === 256 ? Date.now() : next == null ? Infinity : Date.now() + (next - this.clock.now()));
      } catch {
        if (this.db.isOpen) schedule(Date.now() + everyMs);
      }
    };
    const loop = {
      kick: (at: number) => schedule(Date.now() + (at - this.clock.now())),
      stop: () => {
        stopped = true;
        if (timer) clearTimeout(timer);
        this.loops.delete(loop);
      },
    };
    this.loops.add(loop);
    schedule(Date.now());
    return loop.stop;
  }

  stopAll(): void {
    for (const l of [...this.loops]) l.stop();
  }
}

// ---------- the lock: a lease row per run, renewed while held ----------

interface Lease {
  owner: string;
  renewedAt: number;
  renew: ReturnType<typeof setInterval> | undefined;
  drop: ReturnType<typeof setImmediate> | undefined;
}

export class SqliteLock implements Lock {
  private leaseMs: number;
  private q: Record<string, StatementSync>;
  private tails = new Map<string, Promise<void>>();
  private db: DatabaseSync;
  private group: boolean;
  /** Leases this process has. `idle`: nobody is inside; it is given back when the tick ends unless taken again. */
  private held = new Map<string, Lease>();

  constructor(db: DatabaseSync, leaseMs: number, groupCommit = false) {
    this.db = db;
    this.group = groupCommit;
    this.leaseMs = leaseMs;
    this.q = {
      take: db.prepare(`INSERT INTO leases (name, owner, expires) VALUES (?, ?, ?)
        ON CONFLICT (name) DO UPDATE SET owner = excluded.owner, expires = excluded.expires
        WHERE leases.expires <= ?`),
      renew: db.prepare(`UPDATE leases SET expires = ? WHERE name = ? AND owner = ?`),
      drop: db.prepare(`DELETE FROM leases WHERE name = ? AND owner = ?`),
    };
  }

  async withRun<T>(run: RunId, fn: () => Promise<T>): Promise<T> {
    // In this process, writers queue in order; only the queue's head competes for the lease row.
    const prev = this.tails.get(run) ?? Promise.resolve();
    let done!: () => void;
    const tail = prev.then(() => new Promise<void>((r) => (done = r)));
    this.tails.set(run, tail);
    await prev;
    try {
      return await this.hold(run, fn);
    } finally {
      done();
      if (this.tails.get(run) === tail) this.tails.delete(run);
    }
  }

  private async hold<T>(run: RunId, fn: () => Promise<T>): Promise<T> {
    const name = `run:${run}`;
    let lease = this.held.get(name);
    if (lease) {
      // Ours from a moment ago (the in-process queue lets one caller in at a time). Still ours in the table?
      if (lease.drop !== undefined) clearImmediate(lease.drop);
      lease.drop = undefined;
      const now = Date.now();
      if (now - lease.renewedAt > this.leaseMs / 3) {
        let ours = false;
        try {
          ours = this.q.renew!.run(now + this.leaseMs, name, lease.owner).changes === 1;
        } catch {
          // busy: take it again below
        }
        if (ours) lease.renewedAt = now;
        else {
          this.forget(name, lease, false);
          lease = undefined;
        }
      }
    }
    if (!lease) {
      const owner = `${process.pid}:${randomUUID()}`;
      // Lease times are wall-clock: they must agree between processes, whatever clock the engine was given.
      let now = Date.now();
      for (let wait = 1; ; wait = Math.min(wait * 2, 25)) {
        now = Date.now();
        if (this.q.take!.run(name, owner, now + this.leaseMs, now).changes === 1) break;
        await sleep(wait);
      }
      const mine: Lease = { owner, renewedAt: now, renew: undefined, drop: undefined };
      mine.renew = setInterval(() => {
        try {
          if (this.db.isOpen && this.q.renew!.run(Date.now() + this.leaseMs, name, owner).changes === 1) mine.renewedAt = Date.now();
        } catch {
          // busy for longer than busy_timeout: try again next tick, the lease still has two thirds left
        }
      }, Math.max(1, Math.floor(this.leaseMs / 3)));
      mine.renew.unref?.();
      this.held.set(name, mine);
      lease = mine;
    }
    const mine = lease;
    try {
      return await fn();
    } finally {
      if (this.group) mine.drop = setImmediate(() => this.forget(name, mine, true));
      else this.forget(name, mine, true);
    }
  }

  private forget(name: string, lease: Lease, drop: boolean): void {
    if (lease.drop !== undefined) clearImmediate(lease.drop);
    lease.drop = undefined;
    clearInterval(lease.renew);
    if (this.held.get(name) === lease) this.held.delete(name);
    try {
      if (drop && this.db.isOpen) this.q.drop!.run(name, lease.owner);
    } catch {
      // busy: the lease runs out by itself
    }
  }

  /** Wait for every holder in this process to finish (close() calls it). */
  async drain(): Promise<void> {
    await Promise.all([...this.tails.values()]);
    for (const [name, lease] of [...this.held]) this.forget(name, lease, true);
  }
}

// ---------- the limiter: slots and starts tables, counted in one write transaction ----------

export class SqliteLimiter implements Limiter {
  private db: DatabaseSync;
  private clock: Clock;
  private limits: LimitConfig;
  private slotTtlMs: number;
  private busyRetryMs: number;
  private q: Record<string, StatementSync>;

  constructor(db: DatabaseSync, clock: Clock, limits: LimitConfig, slotTtlMs: number, busyRetryMs: number) {
    this.db = db;
    this.clock = clock;
    this.limits = limits;
    this.slotTtlMs = slotTtlMs;
    this.busyRetryMs = busyRetryMs;
    this.q = {
      expireSlots: db.prepare(`DELETE FROM limiter_slots WHERE scope = ? AND type = ? AND expires <= ?`),
      countSlots: db.prepare(`SELECT count(*) AS n FROM limiter_slots WHERE scope = ? AND type = ?`),
      addSlot: db.prepare(`INSERT INTO limiter_slots (scope, type, id, expires) VALUES (?, ?, ?, ?)`),
      dropSlot: db.prepare(`DELETE FROM limiter_slots WHERE scope = ? AND type = ? AND id = ?`),
      expireStarts: db.prepare(`DELETE FROM limiter_starts WHERE scope = ? AND type = ? AND at <= ?`),
      countStarts: db.prepare(`SELECT count(*) AS n, min(at) AS first FROM limiter_starts WHERE scope = ? AND type = ?`),
      addStart: db.prepare(`INSERT INTO limiter_starts (scope, type, at) VALUES (?, ?, ?)`),
    };
  }

  async acquire(scope: string, nodeType: string) {
    const lim = (Object.hasOwn(this.limits, nodeType) ? this.limits[nodeType] : undefined) ?? this.limits["*"]; // "constructor" is a type, not Object's
    const conc = lim?.concurrent;
    const rate = lim?.perMinute;
    if (conc == null && rate == null) return { ok: true as const, release: async () => {} };
    const now = this.clock.now();
    const id = randomUUID();
    const res = tx(this.db, (): { ok: false; retryAt: number } | null => {
      let retryAt = 0;
      if (conc != null) {
        this.q.expireSlots!.run(scope, nodeType, now);
        const n = (this.q.countSlots!.get(scope, nodeType) as { n: number }).n;
        if (n >= conc) retryAt = now + this.busyRetryMs;
      }
      if (rate != null) {
        this.q.expireStarts!.run(scope, nodeType, now - 60_000);
        const s = this.q.countStarts!.get(scope, nodeType) as { n: number; first: number | null };
        if (s.n >= rate) retryAt = Math.max(retryAt, (s.first ?? now) + 60_000);
      }
      if (retryAt > 0) return { ok: false, retryAt };
      if (conc != null) this.q.addSlot!.run(scope, nodeType, id, now + this.slotTtlMs);
      if (rate != null) this.q.addStart!.run(scope, nodeType, now);
      return null;
    });
    if (res) return res;
    let released = conc == null;
    return {
      ok: true as const,
      release: async () => {
        if (released) return;
        released = true;
        if (this.db.isOpen) this.q.dropSlot!.run(scope, nodeType, id);
      },
    };
  }
}
