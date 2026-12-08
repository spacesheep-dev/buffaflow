// RunStore, Timer, Lock and Limiter on Postgres: node-postgres (pg.Pool) in production, PGlite in tests.
// Many processes may share one database: appends, start keys, wakes, locks and limits stay correct across them.
import { createHash, randomUUID } from "node:crypto";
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

// ---------- the driver: what we need from a Postgres client ----------

export interface Queryable {
  query<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: R[] }>;
}

/** PGlite matches this as it is; wrap a pg.Pool with fromPool(). */
export interface PgDriver extends Queryable {
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  /** LISTEN on a channel. Optional: without it, waiters poll. */
  listen?(channel: string, cb: (payload: string) => void): Promise<(...args: never[]) => Promise<void>>;
}

/** The parts of a node-postgres Pool we use (structural, so pg isn't a dependency). */
export interface PoolLike {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
  connect(): Promise<{
    query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
    release(err?: Error | boolean): void;
    on(event: "notification", cb: (m: { channel: string; payload?: string }) => void): unknown;
  }>;
}

/** A PgDriver over a node-postgres Pool: transactions on one checked-out client, LISTEN on another. */
export function fromPool(pool: PoolLike): PgDriver {
  return {
    query: (sql, params) => pool.query(sql, params),
    async transaction(fn) {
      const c = await pool.connect();
      let broken: Error | undefined;
      try {
        await c.query("BEGIN");
        const out = await fn({ query: (sql, params) => c.query(sql, params) });
        await c.query("COMMIT");
        return out;
      } catch (e) {
        await c.query("ROLLBACK").catch((err: Error) => (broken = err));
        throw e;
      } finally {
        c.release(broken);
      }
    },
    async listen(channel, cb) {
      const c = await pool.connect();
      c.on("notification", (m) => {
        if (m.channel === channel) cb(m.payload ?? "");
      });
      await c.query(`LISTEN ${quoteIdent(channel)}`);
      return async () => {
        await c.query(`UNLISTEN ${quoteIdent(channel)}`).catch(() => {});
        c.release();
      };
    },
  };
}

// ---------- options and the backend ----------

/** Limits per node type, per scope. "*" covers types not named; a type with neither is unlimited. */
export type LimitConfig = Record<string, { concurrent?: number; perMinute?: number }>;

export interface PostgresOptions {
  /** The engine's clock: wake times and the limiter's minute use it. Default: Date.now. */
  clock?: Clock;
  limits?: LimitConfig;
  /** Tables live in this schema (created if missing). Default "buffaflow". */
  schema?: string;
  /** How long a lock outlives a holder that died (ms). Held locks renew every leaseMs / 3. Default 10s. */
  leaseMs?: number;
  /** A wake whose handler threw, or whose process died, comes again after this long (ms). Default 30s. */
  redeliverMs?: number;
  /** A limiter slot never released (a crash) frees itself after this long (ms). Default 15 min. */
  slotTtlMs?: number;
  /** When `concurrent` is full, retryAt is now + this (ms). Default 1s. */
  busyRetryMs?: number;
  /** Use LISTEN/NOTIFY to hear wakes and lock releases from other processes at once. Default true. */
  listen?: boolean;
  /**
   * An append marks its run as dirty, on the head row it moves anyway (no extra write). Opening looks at every
   * dirty run, and so does a sweep every `sweepMs` (default 30s; 0: only on open): a run whose index row stands for
   * the whole journal is cleaned, and one whose row is behind (a crash between an append and its index write) has
   * its row rebuilt from the journal. So no row stays wrong for good, and nobody has to touch the run.
   */
  sweepMs?: number;
}

export interface PollingTimer extends Timer {
  /** Deliver due wakes to onWake. A wake is removed once onWake resolves; if it throws, it comes again later. */
  start(onWake: (run: RunId) => void | Promise<void>, everyMs?: number): () => void;
}

export interface PostgresBackend {
  store: RunStore;
  timer: PollingTimer;
  lock: Lock;
  limiter: Limiter;
  /** Stops the timer and listeners; the driver stays open (it's the caller's). */
  close(): Promise<void>;
}

const systemClock: Clock = { now: () => Date.now() };
/** A sweep leaves alone a run this process appended to this recently: its own index write is on its way. */
const SWEEP_QUIET_MS = 5000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function quoteIdent(s: string): string {
  return `"${s.replace(/"/g, '""')}"`;
}

function schemaSql(s: string): string {
  return `
CREATE SCHEMA IF NOT EXISTS ${s};
CREATE TABLE IF NOT EXISTS ${s}.heads (run text PRIMARY KEY, last_seq integer NOT NULL, dirty smallint NOT NULL DEFAULT 0);
ALTER TABLE ${s}.heads ADD COLUMN IF NOT EXISTS dirty smallint NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS heads_dirty ON ${s}.heads (run) WHERE dirty = 1;
CREATE TABLE IF NOT EXISTS ${s}.journal (run text NOT NULL, seq integer NOT NULL, entry text NOT NULL, PRIMARY KEY (run, seq));
CREATE TABLE IF NOT EXISTS ${s}.runs (
  run text PRIMARY KEY, scope text NOT NULL, workflow text NOT NULL, graph_version text NOT NULL,
  status text NOT NULL, failed smallint NOT NULL, started_at double precision NOT NULL,
  updated_at double precision NOT NULL, ended_at double precision, summary text, steps integer NOT NULL,
  seq integer NOT NULL DEFAULT 0);
ALTER TABLE ${s}.runs ADD COLUMN IF NOT EXISTS seq integer NOT NULL DEFAULT 0;
ALTER TABLE ${s}.runs ADD COLUMN IF NOT EXISTS deadline double precision;
ALTER TABLE ${s}.runs ADD COLUMN IF NOT EXISTS waiting_on smallint;
CREATE INDEX IF NOT EXISTS runs_waiting ON ${s}.runs (${WAITING_SQL_KEY}) WHERE status = 'waiting';
CREATE INDEX IF NOT EXISTS runs_by_start ON ${s}.runs (started_at DESC, run DESC);
CREATE INDEX IF NOT EXISTS runs_by_failed ON ${s}.runs (failed DESC, started_at DESC, run DESC);
CREATE INDEX IF NOT EXISTS runs_by_scope ON ${s}.runs (scope, started_at DESC, run DESC);
CREATE INDEX IF NOT EXISTS runs_by_scope_failed ON ${s}.runs (scope, failed DESC, started_at DESC, run DESC);
CREATE INDEX IF NOT EXISTS runs_by_workflow ON ${s}.runs (scope, workflow, started_at DESC, run DESC);
CREATE TABLE IF NOT EXISTS ${s}.start_keys (scope text NOT NULL, key text NOT NULL, run text NOT NULL, PRIMARY KEY (scope, key));
CREATE TABLE IF NOT EXISTS ${s}.blobs (id text PRIMARY KEY, bytes integer NOT NULL, data bytea NOT NULL);
CREATE TABLE IF NOT EXISTS ${s}.shared_state (
  scope text NOT NULL, workflow text NOT NULL, field text NOT NULL, value text NOT NULL, PRIMARY KEY (scope, workflow, field));
CREATE TABLE IF NOT EXISTS ${s}.wakes (run text PRIMARY KEY, at double precision NOT NULL, claim text);
CREATE INDEX IF NOT EXISTS wakes_by_at ON ${s}.wakes (at);
CREATE TABLE IF NOT EXISTS ${s}.leases (name text PRIMARY KEY, owner text NOT NULL, expires double precision NOT NULL);
CREATE TABLE IF NOT EXISTS ${s}.limiter_slots (
  scope text NOT NULL, type text NOT NULL, id text NOT NULL, expires double precision NOT NULL, PRIMARY KEY (scope, type, id));
CREATE TABLE IF NOT EXISTS ${s}.limiter_starts (scope text NOT NULL, type text NOT NULL, at double precision NOT NULL);
CREATE INDEX IF NOT EXISTS limiter_starts_by_at ON ${s}.limiter_starts (scope, type, at);
`;
}

/** Create the tables if needed and give the four parts an engine needs. */
export async function openPostgres(driver: PgDriver, opts: PostgresOptions = {}): Promise<PostgresBackend> {
  const schema = opts.schema ?? "buffaflow";
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error(`bad schema name: ${schema}`);
  await driver.transaction(async (tx) => {
    // Two processes creating the tables at once would race on the catalog: take a lock for it.
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`buffaflow:schema:${schema}`]);
    for (const stmt of schemaSql(schema).split(";").map((x) => x.trim()).filter(Boolean)) await tx.query(stmt);
  });

  const clock = opts.clock ?? systemClock;
  const events = new Events(driver, `${schema}_events`, opts.listen !== false);
  await events.start();
  const store = new PgRunStore(driver, schema);
  const timer = new PgTimer(driver, schema, clock, opts.redeliverMs ?? 30_000, events);
  const lock = new PgLock(driver, schema, opts.leaseMs ?? 10_000, events);
  const limiter = new PgLimiter(driver, schema, clock, opts.limits ?? {}, opts.slotTtlMs ?? 15 * 60_000, opts.busyRetryMs ?? 1000);
  let closed = false;
  let sweepingNow: Promise<unknown> | undefined;
  const sweep = (quietMs: number): Promise<unknown> =>
    (sweepingNow ??= store
      .reconcile(quietMs)
      .catch(() => {}) // the database is away: the rows stay marked for the next sweep or open
      .finally(() => (sweepingNow = undefined)));
  await sweep(0);
  const sweepMs = opts.sweepMs ?? 30_000;
  const sweeping = sweepMs > 0 ? setInterval(() => void (closed || sweep(SWEEP_QUIET_MS)), sweepMs) : undefined;
  (sweeping as { unref?: () => void } | undefined)?.unref?.();
  return {
    store,
    timer,
    lock,
    limiter,
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(sweeping);
      await sweepingNow;
      timer.stopAll();
      await lock.drain();
      await events.stop();
    },
  };
}

/** One LISTEN channel per backend, shared by the timer ("wake") and the lock ("lock:<name>"). */
class Events {
  private subs = new Set<(payload: string) => void>();
  private unlisten?: () => Promise<void>;
  private driver: PgDriver;
  readonly channel: string;
  private enabled: boolean;
  constructor(driver: PgDriver, channel: string, enabled: boolean) {
    this.driver = driver;
    this.channel = channel;
    this.enabled = enabled && typeof driver.listen === "function";
  }
  async start() {
    if (!this.enabled) return;
    const un = await this.driver.listen!(this.channel, (p) => {
      for (const s of this.subs) s(p);
    });
    this.unlisten = () => un();
  }
  on(fn: (payload: string) => void): () => void {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  }
  /** Tell other processes (and this one, through Postgres) that something happened. */
  notify(q: Queryable, payload: string): Promise<unknown> {
    return q.query(`SELECT pg_notify($1, $2)`, [this.channel, payload]);
  }
  async stop() {
    this.subs.clear();
    await this.unlisten?.().catch(() => {});
  }
}

// ---------- the store ----------

type Row = Record<string, unknown>;

export class PgRunStore implements RunStore {
  private db: PgDriver;
  private s: string;
  /** The journal's last seq per run as this process last saw it: the seq an index row stands for. */
  private known = new Map<RunId, number>();
  /** When this process last appended to a run (wall clock). */
  private appendedAt = new Map<RunId, number>();
  constructor(db: PgDriver, schema: string) {
    this.db = db;
    this.s = schema;
  }

  private know(run: RunId, seq: number): void {
    if (this.known.size > 50_000) this.known.clear();
    this.known.set(run, seq);
  }

  async append(run: RunId, entries: NewEntry[], expectSeq: number): Promise<number> {
    const rows = entries.map((e, i) => JSON.stringify({ seq: expectSeq + 1 + i, ...e }));
    const last = expectSeq + rows.length;
    if (rows.length === 0) {
      const actual = await this.lastSeq(run);
      if (actual !== expectSeq) throw new ConflictError(run, expectSeq, actual);
      return expectSeq;
    }
    const s = this.s;
    // One statement, so one round trip and atomic without BEGIN/COMMIT. Moving the head is the compare-and-set: the
    // row lock it takes makes a racing writer wait, then match no row; a first append inserts the head instead.
    const head =
      expectSeq === 0
        ? `INSERT INTO ${s}.heads (run, last_seq, dirty) VALUES ($1, $2::int, 1) ON CONFLICT DO NOTHING RETURNING run`
        : `UPDATE ${s}.heads SET last_seq = $2::int, dirty = 1 WHERE run = $1 AND last_seq = $3::int RETURNING run`;
    const r = await this.db.query<{ n: number }>(
      // The head is marked dirty as it moves: the run's index row is now behind the journal until its next write.
      `WITH h AS (${head}), ins AS (
         INSERT INTO ${s}.journal (run, seq, entry)
         SELECT h.run, $3::int + t.o::int, t.e FROM h, unnest($4::text[]) WITH ORDINALITY AS t(e, o) RETURNING 1)
       SELECT count(*)::int AS n FROM ins`,
      [run, last, expectSeq, rows],
    );
    if (r.rows[0]!.n !== rows.length) throw new ConflictError(run, expectSeq, await this.lastSeq(run));
    this.know(run, last);
    if (this.appendedAt.size > 50_000) this.appendedAt.clear();
    this.appendedAt.set(run, Date.now());
    return last;
  }

  async read(run: RunId, afterSeq = 0, limit?: number): Promise<JournalEntry[]> {
    // One row back, parsed once: far cheaper than a row per entry through the driver.
    // A page is a seq range, not ORDER BY ... LIMIT: seqs have no gaps (append numbers them), and with a LIMIT a
    // planner that has no statistics yet (a fresh table, PGlite always) fetches and sorts the whole rest of the
    // journal for every page: 100,000 entries in pages of 2,000 took 660 ms that way and 40 ms this way.
    const r = await this.db.query<{ j: string | null }>(
      `SELECT '[' || string_agg(entry, ',' ORDER BY seq) || ']' AS j
       FROM ${this.s}.journal WHERE run = $1 AND seq > $2::int AND ($3::int IS NULL OR seq <= $2::int + $3::int)`,
      [run, afterSeq, limit ?? null],
    );
    const j = r.rows[0]?.j;
    return j ? (JSON.parse(j) as JournalEntry[]) : [];
  }

  async lastSeq(run: RunId): Promise<number> {
    const r = await this.db.query<{ last_seq: number }>(`SELECT last_seq FROM ${this.s}.heads WHERE run = $1`, [run]);
    const seq = r.rows[0]?.last_seq ?? 0;
    this.know(run, seq);
    return seq;
  }

  async putIndex(x: RunIndexRow): Promise<void> {
    await this.writeIndex(x, this.known.get(x.run) ?? (await this.lastSeq(x.run)));
  }

  /** Write a row that stands for the journal up to `seq`. It never replaces a row that stands for more. */
  private async writeIndex(x: RunIndexRow, seq: number): Promise<void> {
    const s = this.s;
    // One statement. Columns whose value doesn't change cost Postgres no index work (a heap-only update), so there
    // is no narrower form to try first: measured on PGlite, that was slower.
    await this.db.query(
      `INSERT INTO ${s}.runs (run, scope, workflow, graph_version, status, failed, started_at, updated_at, ended_at, summary, steps, seq, deadline, waiting_on)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::int, $13, $14::smallint)
       ON CONFLICT (run) DO UPDATE SET scope = excluded.scope, workflow = excluded.workflow,
         graph_version = excluded.graph_version, status = excluded.status, failed = excluded.failed,
         started_at = excluded.started_at, updated_at = excluded.updated_at, ended_at = excluded.ended_at,
         summary = excluded.summary, steps = excluded.steps, seq = excluded.seq, deadline = excluded.deadline,
         waiting_on = excluded.waiting_on
       WHERE ${s}.runs.seq <= excluded.seq`,
      [x.run, x.scope, x.workflow, x.graphVersion, x.status, x.status === "failed" ? 1 : 0, x.startedAt, x.updatedAt,
        x.endedAt ?? null, x.summary ?? null, x.steps, seq, x.deadline ?? null, x.waitingOn === undefined ? null : waitRank(x.waitingOn)],
    );
  }

  /**
   * Look at every dirty run (openPostgres calls this, then every `sweepMs`). Its index row stands for the whole
   * journal: clean it. Its row is behind or missing (a crash between an append and its index write): rebuild the
   * row from the journal. `quietMs`: leave a behind run alone if this process appended to it that recently.
   * Returns how many rows it rebuilt.
   */
  async reconcile(quietMs = 0): Promise<number> {
    const s = this.s;
    const dirty = await this.db.query<{ run: string; last_seq: number; seq: number | null }>(
      `SELECT h.run, h.last_seq, r.seq FROM ${s}.heads h LEFT JOIN ${s}.runs r ON r.run = h.run WHERE h.dirty = 1`,
    );
    // Clean only if the journal is still where we saw it: an append meanwhile keeps the run dirty.
    const clean = (run: string, at: number) =>
      this.db.query(`UPDATE ${s}.heads SET dirty = 0 WHERE run = $1 AND last_seq = $2::int AND dirty = 1`, [run, at]);
    const now = Date.now();
    let mended = 0;
    for (const d of dirty.rows) {
      if (d.seq !== null && d.seq >= d.last_seq) {
        await clean(d.run, d.last_seq);
        continue;
      }
      if (quietMs > 0 && now - (this.appendedAt.get(d.run) ?? -Infinity) < quietMs) continue;
      let seq = 0;
      try {
        let st: ReturnType<typeof apply> | undefined;
        for (;;) {
          const page = await this.read(d.run, seq, 2000);
          if (!page.length) break;
          for (const e of page) {
            st = apply(st, e);
            seq = e.seq;
          }
        }
        if (st) {
          await this.writeIndex(indexRowOf(st), seq);
          mended++;
        }
      } catch {
        seq = d.last_seq; // not a journal this engine can read: there is no row to rebuild
      }
      await clean(d.run, seq);
    }
    return mended;
  }

  async getIndex(run: RunId): Promise<RunIndexRow | undefined> {
    const r = await this.db.query<Row>(`SELECT * FROM ${this.s}.runs WHERE run = $1`, [run]);
    return r.rows[0] && toIndexRow(r.rows[0]);
  }

  async listRuns(q: ListRunsQuery): Promise<{ runs: RunIndexRow[]; cursor?: string }> {
    const built = buildListQuery(q, `${this.s}.runs`, (n) => `$${n}`);
    const r = await this.db.query<Row>(built.sql, built.params);
    return built.page(r.rows.map(toIndexRow));
  }

  async claimStartKey(scope: string, startKey: string, run: RunId): Promise<RunId> {
    // Two statements on purpose: a racing INSERT waits for the winner to commit, and the SELECT then sees it.
    await this.db.query(`INSERT INTO ${this.s}.start_keys (scope, key, run) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [scope, startKey, run]);
    const r = await this.db.query<{ run: string }>(`SELECT run FROM ${this.s}.start_keys WHERE scope = $1 AND key = $2`, [scope, startKey]);
    return r.rows[0]!.run;
  }

  async putBlob(data: Uint8Array): Promise<BlobRef> {
    const id = `sha256:${createHash("sha256").update(data).digest("hex")}`;
    await this.db.query(`INSERT INTO ${this.s}.blobs (id, bytes, data) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [id, data.byteLength, data]);
    return { blob: id, bytes: data.byteLength };
  }

  async getBlob(ref: BlobRef): Promise<Uint8Array> {
    const r = await this.db.query<{ data: Uint8Array }>(`SELECT data FROM ${this.s}.blobs WHERE id = $1`, [ref.blob]);
    const d = r.rows[0]?.data;
    if (!d) throw new Error(`no blob ${ref.blob}`);
    return new Uint8Array(d.buffer, d.byteOffset, d.byteLength); // a plain Uint8Array, not pg's Buffer
  }

  async getSharedState(scope: string, workflow: string): Promise<Record<string, Json>> {
    const r = await this.db.query<{ field: string; value: string }>(
      `SELECT field, value FROM ${this.s}.shared_state WHERE scope = $1 AND workflow = $2`,
      [scope, workflow],
    );
    const out: Record<string, Json> = {};
    for (const x of r.rows) setOwn(out, x.field, JSON.parse(x.value) as Json); // a field may be called __proto__
    return out;
  }

  async setSharedState(scope: string, workflow: string, field: string, value: Json): Promise<void> {
    await this.db.query(
      `INSERT INTO ${this.s}.shared_state (scope, workflow, field, value) VALUES ($1, $2, $3, $4)
       ON CONFLICT (scope, workflow, field) DO UPDATE SET value = excluded.value`,
      [scope, workflow, field, JSON.stringify(value)],
    );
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

const LIST_COLUMNS = "run, scope, workflow, graph_version, status, started_at, updated_at, ended_at, summary, steps, deadline, waiting_on";

// ---------- listRuns: keyset paging (the same shape as the SQLite store's) ----------

interface Cursor {
  f?: 0 | 1;
  t: number;
  r: string;
}

export function buildListQuery(q: ListRunsQuery, table: string, ph: (n: number) => string) {
  if (q.order === "waiting") {
    const w = waitingSql(q, ph);
    return { sql: `SELECT ${LIST_COLUMNS} FROM ${table}${w.tail}`, params: w.params as unknown[], page: w.page };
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
    `SELECT ${LIST_COLUMNS} FROM ${table}` +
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

// ---------- the timer: a wakes table, polled, and NOTIFY for wakes set elsewhere ----------

export class PgTimer implements PollingTimer {
  private db: PgDriver;
  private s: string;
  private clock: Clock;
  private redeliverMs: number;
  private events: Events;
  private loops = new Set<{ kick(at: number): void; stop(): void }>();

  constructor(db: PgDriver, schema: string, clock: Clock, redeliverMs: number, events: Events) {
    this.db = db;
    this.s = schema;
    this.clock = clock;
    this.redeliverMs = redeliverMs;
    this.events = events;
  }

  async wakeAt(run: RunId, at: number): Promise<void> {
    await this.db.query(
      `INSERT INTO ${this.s}.wakes (run, at, claim) VALUES ($1, $2, NULL)
       ON CONFLICT (run) DO UPDATE SET at = excluded.at, claim = NULL`,
      [run, Math.ceil(at)],
    );
    for (const l of this.loops) l.kick(at);
    await this.events.notify(this.db, `wake:${Math.ceil(at)}`);
  }

  async clear(run: RunId): Promise<void> {
    await this.db.query(`DELETE FROM ${this.s}.wakes WHERE run = $1`, [run]);
  }

  start(onWake: (run: RunId) => void | Promise<void>, everyMs = 250): () => void {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let dueAt = Infinity;
    let stopped = false;
    let ticking = false;
    let again = false;
    const s = this.s;
    const schedule = (at: number) => {
      if (stopped) return;
      if (ticking) {
        again = true;
        return;
      }
      const at2 = Math.min(at, Date.now() + everyMs);
      if (timer && at2 >= dueAt) return;
      if (timer) clearTimeout(timer);
      dueAt = at2;
      timer = setTimeout(() => void tick(), Math.max(0, at2 - Date.now()));
      timer.unref?.();
    };
    const tick = async () => {
      timer = undefined;
      dueAt = Infinity;
      if (stopped) return;
      ticking = true;
      let nextAt = Date.now() + everyMs;
      try {
        const now = this.clock.now();
        const claim = randomUUID();
        // Claiming pushes the wake forward by redeliverMs: if this process dies before onWake finishes, it comes again.
        const r = await this.db.query<{ run: string }>(
          `UPDATE ${s}.wakes SET at = $1, claim = $2 WHERE run IN (
             SELECT run FROM ${s}.wakes WHERE at <= $3 ORDER BY at LIMIT 256 FOR UPDATE SKIP LOCKED) RETURNING run`,
          [now + this.redeliverMs, claim, now],
        );
        for (const { run } of r.rows) {
          Promise.resolve()
            .then(() => onWake(run))
            .then(
              () => (stopped ? undefined : this.db.query(`DELETE FROM ${s}.wakes WHERE run = $1 AND claim = $2`, [run, claim])),
              () => {}, // stays claimed: it comes again after redeliverMs
            )
            .catch(() => {});
        }
        const n = await this.db.query<{ at: number | null }>(`SELECT min(at) AS at FROM ${s}.wakes`);
        const next = n.rows[0]?.at;
        if (r.rows.length === 256) nextAt = Date.now();
        else if (next != null) nextAt = Date.now() + (Number(next) - this.clock.now());
      } catch {
        // the database is busy or gone: try again in everyMs
      } finally {
        ticking = false;
      }
      if (again) {
        again = false;
        nextAt = Date.now();
      }
      schedule(nextAt);
    };
    const off = this.events.on((p) => {
      if (p.startsWith("wake:")) schedule(Date.now() + (Number(p.slice(5)) - this.clock.now()));
    });
    const loop = {
      kick: (at: number) => schedule(Date.now() + (at - this.clock.now())),
      stop: () => {
        stopped = true;
        off();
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

// ---------- the lock: a lease row per run on the database's clock, renewed while held ----------

const DB_NOW = `(extract(epoch from clock_timestamp()) * 1000)`;

export class PgLock implements Lock {
  private db: PgDriver;
  private s: string;
  private leaseMs: number;
  private events: Events;
  private tails = new Map<string, Promise<void>>();
  private waiters = new Map<string, Set<() => void>>();

  constructor(db: PgDriver, schema: string, leaseMs: number, events: Events) {
    this.db = db;
    this.s = schema;
    this.leaseMs = leaseMs;
    this.events = events;
    events.on((p) => {
      if (!p.startsWith("lock:")) return;
      for (const w of this.waiters.get(p.slice(5)) ?? []) w();
    });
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

  private async take(name: string, owner: string): Promise<boolean> {
    // Times come from the database's clock, so processes on different machines agree on expiry.
    const r = await this.db.query(
      `INSERT INTO ${this.s}.leases AS l (name, owner, expires) VALUES ($1, $2, ${DB_NOW} + $3)
       ON CONFLICT (name) DO UPDATE SET owner = excluded.owner, expires = excluded.expires
       WHERE l.expires <= ${DB_NOW} RETURNING owner`,
      [name, owner, this.leaseMs],
    );
    return r.rows.length === 1;
  }

  private async hold<T>(run: RunId, fn: () => Promise<T>): Promise<T> {
    const name = `run:${run}`;
    const owner = `${process.pid}:${randomUUID()}`;
    for (let wait = 2; !(await this.take(name, owner)); wait = Math.min(wait * 2, 50)) {
      // Sleep until the holder's NOTIFY says it let go, or the backoff runs out (a crashed holder never says).
      await new Promise<void>((resolve) => {
        const set = this.waiters.get(name) ?? new Set();
        this.waiters.set(name, set);
        const wake = () => {
          clearTimeout(t);
          set.delete(wake);
          if (set.size === 0) this.waiters.delete(name);
          resolve();
        };
        const t = setTimeout(wake, wait);
        set.add(wake);
      });
    }
    let renewing: Promise<unknown> = Promise.resolve();
    const renew = setInterval(() => {
      renewing = this.db
        .query(`UPDATE ${this.s}.leases SET expires = ${DB_NOW} + $1 WHERE name = $2 AND owner = $3`, [this.leaseMs, name, owner])
        .catch(() => {}); // try again next tick: the lease still has two thirds left
    }, Math.max(1, Math.floor(this.leaseMs / 3)));
    renew.unref?.();
    try {
      return await fn();
    } finally {
      clearInterval(renew);
      await renewing;
      try {
        await this.db.query(`DELETE FROM ${this.s}.leases WHERE name = $1 AND owner = $2`, [name, owner]);
        await this.events.notify(this.db, `lock:${name}`);
      } catch {
        // if this fails the lease still runs out
      }
    }
  }

  async drain(): Promise<void> {
    await Promise.all([...this.tails.values()]);
  }
}

// ---------- the limiter: counted under an advisory lock per scope and type ----------

export class PgLimiter implements Limiter {
  private db: PgDriver;
  private s: string;
  private clock: Clock;
  private limits: LimitConfig;
  private slotTtlMs: number;
  private busyRetryMs: number;

  constructor(db: PgDriver, schema: string, clock: Clock, limits: LimitConfig, slotTtlMs: number, busyRetryMs: number) {
    this.db = db;
    this.s = schema;
    this.clock = clock;
    this.limits = limits;
    this.slotTtlMs = slotTtlMs;
    this.busyRetryMs = busyRetryMs;
  }

  async acquire(scope: string, nodeType: string) {
    const lim = (Object.hasOwn(this.limits, nodeType) ? this.limits[nodeType] : undefined) ?? this.limits["*"]; // "constructor" is a type, not Object's
    const conc = lim?.concurrent;
    const rate = lim?.perMinute;
    if (conc == null && rate == null) return { ok: true as const, release: async () => {} };
    const s = this.s;
    const now = this.clock.now();
    const id = randomUUID();
    const res = await this.db.transaction(async (tx): Promise<{ ok: false; retryAt: number } | null> => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`buffaflow:limit:${s}:${scope}:${nodeType}`]);
      let retryAt = 0;
      if (conc != null) {
        await tx.query(`DELETE FROM ${s}.limiter_slots WHERE scope = $1 AND type = $2 AND expires <= $3`, [scope, nodeType, now]);
        const r = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${s}.limiter_slots WHERE scope = $1 AND type = $2`, [scope, nodeType]);
        if (r.rows[0]!.n >= conc) retryAt = now + this.busyRetryMs;
      }
      if (rate != null) {
        await tx.query(`DELETE FROM ${s}.limiter_starts WHERE scope = $1 AND type = $2 AND at <= $3`, [scope, nodeType, now - 60_000]);
        const r = await tx.query<{ n: number; first: number | null }>(
          `SELECT count(*)::int AS n, min(at) AS first FROM ${s}.limiter_starts WHERE scope = $1 AND type = $2`,
          [scope, nodeType],
        );
        if (r.rows[0]!.n >= rate) retryAt = Math.max(retryAt, Number(r.rows[0]!.first ?? now) + 60_000);
      }
      if (retryAt > 0) return { ok: false, retryAt };
      if (conc != null) {
        await tx.query(`INSERT INTO ${s}.limiter_slots (scope, type, id, expires) VALUES ($1, $2, $3, $4)`, [scope, nodeType, id, now + this.slotTtlMs]);
      }
      if (rate != null) await tx.query(`INSERT INTO ${s}.limiter_starts (scope, type, at) VALUES ($1, $2, $3)`, [scope, nodeType, now]);
      return null;
    });
    if (res) return res;
    let released = conc == null;
    return {
      ok: true as const,
      release: async () => {
        if (released) return;
        released = true;
        await this.db.query(`DELETE FROM ${s}.limiter_slots WHERE scope = $1 AND type = $2 AND id = $3`, [scope, nodeType, id]);
      },
    };
  }
}
