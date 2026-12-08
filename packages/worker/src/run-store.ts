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

  constructor(storage: DurableObjectStorage) {
    this.storage = storage;
    this.sql = storage.sql;
    this.made = this.tables() > 0;
    if (this.made) this.readMeta();
  }

  private readMeta(): void {
    this.meta = new Map(this.sql.exec<{ k: string; v: string }>("SELECT k, v FROM meta").toArray().map((r) => [r.k, r.v]));
  }

  /** A transaction that throws is rolled back, and the meta it set with it: read meta again from SQL. */
  private transaction<T>(f: () => T): T {
    try {
      return this.storage.transactionSync(f);
    } catch (err) {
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
      CREATE TABLE IF NOT EXISTS index_row (run TEXT PRIMARY KEY, row TEXT NOT NULL, rev INTEGER NOT NULL, pushed INTEGER NOT NULL);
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
    return this.sql.exec<{ n: number | null }>("SELECT max(seq) AS n FROM journal").one().n ?? 0;
  }

  /**
   * All or none; ConflictError when the journal isn't at expectSeq. In the same transaction the index row is
   * marked as behind the journal (`index_behind`: the seq it must reach) and, if none is set, a time to look at it
   * (`index_retry_at` = `retryAt`): should this object die before the row is written, its alarm rebuilds the row.
   */
  append(run: RunId, entries: NewEntry[], expectSeq: number, retryAt?: number): JournalEntry[] {
    this.need();
    return this.transaction(() => {
      const actual = this.lastSeq();
      if (actual !== expectSeq) throw new ConflictError(run, expectSeq, actual);
      const written: JournalEntry[] = [];
      let seq = expectSeq;
      for (const e of entries) {
        seq++;
        const entry = { ...e, seq } as JournalEntry;
        this.sql.exec("INSERT INTO journal (seq, type, at, body) VALUES (?, ?, ?, ?)", seq, entry.type, entry.at, JSON.stringify(entry));
        written.push(entry);
      }
      if (written.length) {
        this.set("index_behind", seq);
        if (retryAt !== undefined && this.get("index_retry_at") === undefined) this.set("index_retry_at", retryAt);
      }
      return written;
    });
  }

  /**
   * The wasm core's append: its lines (entries with their seq) kept byte for byte, as `append` keeps its entries, in
   * the same transaction as `index_behind`. The entries as written, or the journal's last seq on a conflict.
   */
  appendLines(lines: string, expectSeq: number, retryAt?: number): JournalEntry[] | { conflict: number } {
    this.need();
    return this.transaction(() => {
      const actual = this.lastSeq();
      if (actual !== expectSeq) return { conflict: actual };
      const written: JournalEntry[] = [];
      for (const line of lines.split("\n")) {
        if (!line) continue;
        const entry = JSON.parse(line) as JournalEntry;
        if (entry.seq !== expectSeq + written.length + 1) throw new Error(`line ${entry.seq} out of order after ${expectSeq + written.length}`);
        this.sql.exec("INSERT INTO journal (seq, type, at, body) VALUES (?, ?, ?, ?)", entry.seq, entry.type, entry.at, line);
        written.push(entry);
      }
      if (written.length) {
        this.set("index_behind", written[written.length - 1]!.seq);
        if (retryAt !== undefined && this.get("index_retry_at") === undefined) this.set("index_retry_at", retryAt);
      }
      return written;
    });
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

  /** The seq the index row must reach, when it is behind the journal. */
  indexBehind(): number | undefined {
    return this.getNum("index_behind");
  }

  /**
   * Keep the row and mark it unpushed. Returns its rev. The row stands for the journal as it is now (the engine
   * writes it under the run's lock, right after its append), so it is no longer behind.
   */
  putIndex(row: RunIndexRow): number {
    this.need();
    this.del("index_behind");
    const rev = (this.sql.exec<{ rev: number }>("SELECT rev FROM index_row WHERE run = ?", row.run).toArray()[0]?.rev ?? 0) + 1;
    this.sql.exec(
      `INSERT INTO index_row (run, row, rev, pushed) VALUES (?, ?, ?, 0)
       ON CONFLICT (run) DO UPDATE SET row = excluded.row, rev = excluded.rev, pushed = 0`,
      row.run,
      JSON.stringify(row),
      rev,
    );
    return rev;
  }

  getIndex(run: RunId): RunIndexRow | undefined {
    if (!this.made) return undefined;
    const r = this.sql.exec<{ row: string }>("SELECT row FROM index_row WHERE run = ?", run).toArray()[0];
    return r ? (JSON.parse(r.row) as RunIndexRow) : undefined;
  }

  unpushed(): { row: RunIndexRow; rev: number } | undefined {
    if (!this.made) return undefined;
    const r = this.sql.exec<{ row: string; rev: number }>("SELECT row, rev FROM index_row WHERE pushed = 0 LIMIT 1").toArray()[0];
    return r ? { row: JSON.parse(r.row) as RunIndexRow, rev: r.rev } : undefined;
  }

  markPushed(run: RunId, rev: number): void {
    if (!this.made) return;
    this.sql.exec("UPDATE index_row SET pushed = 1 WHERE run = ? AND rev = ?", run, rev);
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
