import { ConflictError } from "@buffaflow/core";
import type { BlobRef, JournalEntry, Json, NewEntry, RunId, RunIndexRow } from "@buffaflow/core";

/** SQLite in a Durable Object keeps a value up to 2 MB: blobs are kept in parts below that. */
const BLOB_PART = 1024 * 1024;

/**
 * One run's journal, blobs and index row, on its Durable Object's own SQLite. Synchronous underneath: a Durable
 * Object's SQLite calls don't yield, so an append is atomic and nothing else runs in the middle of one.
 * Everything that spans runs (the index, start keys, shared state) is the RunObject's, through the scope's IndexObject.
 */
/** About the most bytes of entries in one page of the journal. */
export const PAGE_BYTES = 4 * 1024 * 1024;

/** Journal rows in one INSERT: 4 values each, and a statement takes at most 100 bound values. */
const ROWS_PER_INSERT = 25;

type JournalRow = [seq: number, type: string, at: number, body: string];

/** The run's index row as this instance holds it. `stored`: SQL has this rev of it. */
interface IndexRow {
  row: RunIndexRow;
  /** its JSON when the writer had it already (the wasm core's), else made when it is stored */
  text?: string;
  rev: number;
  pushed: boolean;
  /** the journal seq it stands for; null for a row from before the column (counts as up to date) */
  seq: number | null;
  stored: boolean;
}

export class RunSql {
  private sql: SqlStorage;
  private storage: DurableObjectStorage;

  /**
   * Whether this object has its tables. They are made by `create` (a start, or a test's setup), never by a read: a
   * call for an id nobody started finds nothing, writes nothing, and leaves the object's storage empty.
   */
  made: boolean;

  /**
   * The meta table, read once when the object wakes and written through: SQL stays the source, so a new instance
   * (after an eviction) starts from what was stored. A step reads its alarm times several times, so this saves a
   * SELECT each, and a set or del that changes nothing writes nothing.
   */
  private meta = new Map<string, string>();

  /**
   * The journal's last seq, read once and moved by `insert`, the journal's only writer: an append checks it without
   * a SELECT. Dropped when a transaction throws, so the next look reads SQL again.
   */
  private last: number | undefined;

  /**
   * The index row, read once and kept: the engine writes it after every append, and SQL gets it only when it is
   * pushed (`storeIndex`). Its `seq` says when SQL's copy is behind the journal, so an object that dies before then
   * has its row rebuilt by the alarm, as one that died between an append and the row always has. Only this class
   * writes index_row, and no transaction touches it, so a rolled-back append leaves this as it is.
   */
  private ix: IndexRow | null | undefined;

  private index(): IndexRow | null {
    if (this.ix !== undefined) return this.ix;
    if (!this.made) return null;
    const r = this.sql.exec<{ row: string; rev: number; pushed: number; seq: number | null }>("SELECT row, rev, pushed, seq FROM index_row LIMIT 1").toArray()[0];
    return (this.ix = r ? { row: JSON.parse(r.row) as RunIndexRow, text: r.row, rev: r.rev, pushed: r.pushed === 1, seq: r.seq, stored: true } : null);
  }

  constructor(storage: DurableObjectStorage) {
    this.storage = storage;
    this.sql = storage.sql;
    this.made = this.tables() > 0;
    if (this.made) {
      this.readMeta();
      // the seq an index row stands for; a table from before has no column, and its rows read as up to date
      const cols = this.sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('index_row')").toArray();
      if (!cols.some((c) => c.name === "seq")) this.sql.exec("ALTER TABLE index_row ADD COLUMN seq INTEGER");
    }
  }

  private readMeta(): void {
    this.meta = new Map(this.sql.exec<{ k: string; v: string }>("SELECT k, v FROM meta").toArray().map((r) => [r.k, r.v]));
  }

  /** A transaction that throws is rolled back, and the meta it set with it: read meta again from SQL. */
  private transaction<T>(f: () => T): T {
    try {
      return this.storage.transactionSync(f);
    } catch (err) {
      this.last = undefined;
      this.readMeta();
      throw err;
    }
  }

  /** How many tables this object's database has (0: nothing was ever stored here). */
  tables(): number {
    return this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").one().n;
  }

  create(): void {
    if (this.made) return;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS journal (seq INTEGER PRIMARY KEY, type TEXT NOT NULL, at INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS blobs (id TEXT NOT NULL, part INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY (id, part));
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS index_row (run TEXT PRIMARY KEY, row TEXT NOT NULL, rev INTEGER NOT NULL, pushed INTEGER NOT NULL, seq INTEGER);
      CREATE TABLE IF NOT EXISTS node_types (name TEXT PRIMARY KEY, info TEXT NOT NULL, fetched_at INTEGER NOT NULL);
    `);
    this.made = true;
  }

  /** A write with no tables is a bug in the caller: every path that writes comes after `create`. */
  private need(): void {
    if (!this.made) throw new Error("nothing is stored in a run object before its run starts");
  }

  // ---------- meta ----------

  get(k: string): string | undefined {
    return this.meta.get(k);
  }

  getNum(k: string): number | undefined {
    const v = this.get(k);
    return v === undefined ? undefined : Number(v);
  }

  set(k: string, v: string | number): void {
    this.need();
    const text = String(v);
    if (this.meta.get(k) === text) return;
    this.sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", k, text);
    this.meta.set(k, text);
  }

  del(k: string): void {
    if (!this.made || !this.meta.has(k)) return;
    this.sql.exec("DELETE FROM meta WHERE k = ?", k);
    this.meta.delete(k);
  }

  // ---------- journal ----------

  lastSeq(): number {
    if (!this.made) return 0;
    return (this.last ??= this.sql.exec<{ n: number | null }>("SELECT max(seq) AS n FROM journal").one().n ?? 0);
  }

  /**
   * All or none; ConflictError when the journal isn't at expectSeq. With the entries, if none is set, a time to look
   * at the index row (`index_retry_at` = `retryAt`): the row is behind the journal until the engine writes it
   * (`indexBehind`), and should this object die before then, its alarm rebuilds the row.
   */
  append(run: RunId, entries: NewEntry[], expectSeq: number, retryAt?: number): JournalEntry[] {
    this.need();
    const actual = this.lastSeq();
    if (actual !== expectSeq) throw new ConflictError(run, expectSeq, actual);
    let seq = expectSeq;
    const written = entries.map((e) => ({ ...e, seq: ++seq }) as JournalEntry);
    this.insert(written.map((e) => [e.seq, e.type, e.at, JSON.stringify(e)]), retryAt);
    return written;
  }

  /**
   * The wasm core's append: its lines (entries with their seq) kept byte for byte, as `append` keeps its entries.
   * Every line is read and its order checked before anything is written. The entries as written, or the journal's
   * last seq on a conflict.
   */
  appendLines(lines: string, expectSeq: number, retryAt?: number): JournalEntry[] | { conflict: number } {
    this.need();
    const actual = this.lastSeq();
    if (actual !== expectSeq) return { conflict: actual };
    const written: JournalEntry[] = [];
    const rows: JournalRow[] = [];
    for (const line of lines.split("\n")) {
      if (!line) continue;
      const entry = JSON.parse(line) as JournalEntry;
      if (entry.seq !== expectSeq + written.length + 1) throw new Error(`line ${entry.seq} out of order after ${expectSeq + written.length}`);
      rows.push([entry.seq, entry.type, entry.at, line]);
      written.push(entry);
    }
    this.insert(rows, retryAt);
    return written;
  }

  /**
   * The only write to the journal, and the only thing that moves `last`. One INSERT per ROWS_PER_INSERT rows; more
   * than one statement (a long append, or the first since a push, which sets `index_retry_at`) is one transaction.
   */
  private insert(rows: JournalRow[], retryAt: number | undefined): void {
    if (rows.length === 0) return;
    const retry = retryAt !== undefined && this.get("index_retry_at") === undefined;
    const write = () => {
      for (let i = 0; i < rows.length; i += ROWS_PER_INSERT) {
        const part = rows.slice(i, i + ROWS_PER_INSERT);
        this.sql.exec(`INSERT INTO journal (seq, type, at, body) VALUES ${part.map(() => "(?, ?, ?, ?)").join(", ")}`, ...part.flat());
      }
      if (retry) this.set("index_retry_at", retryAt);
    };
    if (rows.length > ROWS_PER_INSERT || retry) this.transaction(write);
    else write();
    this.last = rows[rows.length - 1]![0];
  }

  /** Stored lines after `afterSeq`, as stored, joined by "\n"; `limit` 0: to the end. */
  lines(afterSeq: number, limit: number): string {
    if (!this.made) return "";
    const rows = limit > 0
      ? this.sql.exec<{ body: string }>("SELECT body FROM journal WHERE seq > ? ORDER BY seq LIMIT ?", afterSeq, limit)
      : this.sql.exec<{ body: string }>("SELECT body FROM journal WHERE seq > ? ORDER BY seq", afterSeq);
    return rows.toArray().map((r) => r.body).join("\n");
  }

  /**
   * Entries after `afterSeq`, in order. With a `limit` it is a page: at most `limit` entries and about PAGE_BYTES of
   * them (always at least one), so a page of big payloads fits in this object's memory and in one answer between
   * Workers. Every reader pages on from the last seq it got until a page comes back empty.
   */
  read(afterSeq = 0, limit?: number): JournalEntry[] {
    if (!this.made) return [];
    if (limit === undefined) {
      return this.sql.exec<{ body: string }>("SELECT body FROM journal WHERE seq > ? ORDER BY seq", afterSeq).toArray().map((r) => JSON.parse(r.body) as JournalEntry);
    }
    const out: JournalEntry[] = [];
    let bytes = 0;
    for (const r of this.sql.exec<{ body: string }>("SELECT body FROM journal WHERE seq > ? ORDER BY seq LIMIT ?", afterSeq, limit)) {
      out.push(JSON.parse(r.body) as JournalEntry);
      bytes += r.body.length;
      if (bytes >= PAGE_BYTES) break;
    }
    return out;
  }

  first(): JournalEntry | undefined {
    return this.read(0, 1)[0];
  }

  // ---------- blobs ----------

  async putBlob(data: Uint8Array): Promise<BlobRef> {
    this.need();
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
    const id = "sha256:" + [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
    const have = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM blobs WHERE id = ?", id).one().n;
    if (have === 0) {
      this.storage.transactionSync(() => {
        for (let i = 0, part = 0; i < data.length || part === 0; i += BLOB_PART, part++) {
          this.sql.exec("INSERT INTO blobs (id, part, bytes) VALUES (?, ?, ?)", id, part, data.slice(i, i + BLOB_PART));
        }
      });
    }
    return { blob: id, bytes: data.length };
  }

  /** A blob under the ref its writer hashed (the wasm core hashes its own: crypto.subtle is async). */
  putBlobAt(id: string, data: Uint8Array): void {
    this.need();
    const have = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM blobs WHERE id = ?", id).one().n;
    if (have > 0) return;
    this.storage.transactionSync(() => {
      for (let i = 0, part = 0; i < data.length || part === 0; i += BLOB_PART, part++) {
        this.sql.exec("INSERT INTO blobs (id, part, bytes) VALUES (?, ?, ?)", id, part, data.slice(i, i + BLOB_PART));
      }
    });
  }

  getBlob(ref: BlobRef): Uint8Array {
    if (!this.made) throw new Error(`blob ${ref.blob} not found`);
    const parts = this.sql
      .exec<{ bytes: ArrayBuffer }>("SELECT bytes FROM blobs WHERE id = ? ORDER BY part", ref.blob)
      .toArray()
      .map((r) => new Uint8Array(r.bytes));
    if (parts.length === 0) throw new Error(`blob ${ref.blob} not found`);
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  }

  // ---------- the run's index row, and its outbox to the scope's IndexObject ----------

  /**
   * The seq the index row must reach, when it is behind the journal: the row stands for an older seq (or there is
   * none yet and the journal has entries). A row from before the `seq` column counts as up to date, unless the meta
   * `index_behind` those objects kept says otherwise; `index_given_up` is a seq no row could be built for.
   */
  indexBehind(): number | undefined {
    const legacy = this.getNum("index_behind");
    if (legacy !== undefined) return legacy;
    if (!this.made) return undefined;
    const last = this.lastSeq();
    const r = this.index();
    const at = r ? (r.seq ?? last) : 0;
    return last > Math.max(at, this.getNum("index_given_up") ?? 0) ? last : undefined;
  }

  /** No row can be built from the journal as it is: don't look again until it has more. */
  giveUpIndex(): void {
    this.del("index_behind");
    if (this.made) this.set("index_given_up", this.lastSeq());
  }

  /**
   * Keep the row (in memory: see `ix`) and mark it unpushed. Returns its rev. The row stands for the journal as it is
   * now (the engine writes it under the run's lock, right after its append), so it is no longer behind. `text`, when
   * given, is its JSON, kept as it is.
   */
  putIndex(row: RunIndexRow, text?: string): number {
    this.need();
    this.del("index_behind");
    this.del("index_given_up");
    const rev = (this.index()?.rev ?? 0) + 1;
    this.ix = { row, ...(text !== undefined ? { text } : {}), rev, pushed: false, seq: this.lastSeq(), stored: false };
    return rev;
  }

  /** Write the row to SQL if this rev of it isn't there yet: before each push, so what is pushed is also kept. */
  storeIndex(): void {
    const r = this.index();
    if (!r || r.stored) return;
    r.text ??= JSON.stringify(r.row);
    this.sql.exec(
      `INSERT INTO index_row (run, row, rev, pushed, seq) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (run) DO UPDATE SET row = excluded.row, rev = excluded.rev, pushed = excluded.pushed, seq = excluded.seq`,
      r.row.run,
      r.text,
      r.rev,
      r.pushed ? 1 : 0,
      r.seq,
    );
    r.stored = true;
  }

  getIndex(run: RunId): RunIndexRow | undefined {
    const r = this.index();
    return r && r.row.run === run ? r.row : undefined;
  }

  /** The row's JSON, as the wasm core gave it when it did. */
  getIndexText(run: RunId): string | undefined {
    const r = this.index();
    return r && r.row.run === run ? (r.text ??= JSON.stringify(r.row)) : undefined;
  }

  unpushed(): { row: RunIndexRow; rev: number } | undefined {
    const r = this.index();
    return r && !r.pushed ? { row: r.row, rev: r.rev } : undefined;
  }

  markPushed(run: RunId, rev: number): void {
    const r = this.index();
    if (!r || r.row.run !== run || r.rev !== rev) return; // a newer rev came while it was on its way: still unpushed
    r.pushed = true;
    if (r.stored) this.sql.exec("UPDATE index_row SET pushed = 1 WHERE run = ? AND rev = ?", run, rev);
  }

  // ---------- node types ----------

  nodeTypes(): Map<string, { info: Json; fetchedAt: number }> {
    const out = new Map<string, { info: Json; fetchedAt: number }>();
    if (!this.made) return out;
    for (const r of this.sql.exec<{ name: string; info: string; fetched_at: number }>("SELECT * FROM node_types")) {
      out.set(r.name, { info: JSON.parse(r.info) as Json, fetchedAt: r.fetched_at });
    }
    return out;
  }

  putNodeType(name: string, info: Json, at: number): void {
    this.need();
    this.sql.exec(
      `INSERT INTO node_types (name, info, fetched_at) VALUES (?, ?, ?)
       ON CONFLICT (name) DO UPDATE SET info = excluded.info, fetched_at = excluded.fetched_at`,
      name,
      JSON.stringify(info),
      at,
    );
  }
}
