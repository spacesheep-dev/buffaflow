// Everything an engine needs, in memory: a RunStore, a Timer, a Lock, a Limiter, a clock you move by hand and run
// ids that count up. For unit tests, the golden journals, and as the reference the other stores are checked against.
import type { BlobRef, Clock, Ids, JournalEntry, Json, Limiter, ListRunsQuery, Lock, NewEntry, RunId, RunIndexRow, RunStore, Timer } from "./contract.ts";
import { ConflictError } from "./contract.ts";
import { compareWaiting, waitingCursor, waitingKey } from "./listing.ts";
import { platform, setOwn } from "./util.ts";

/** 2026-01-01T00:00:00Z: where a fake clock starts unless told otherwise. */
export const T0 = 1767225600000;

export class FakeClock implements Clock {
  t: number;
  constructor(start: number = T0) {
    this.t = start;
  }
  now(): number {
    return this.t;
  }
  set(t: number): void {
    if (t > this.t) this.t = t;
  }
  advance(ms: number): void {
    this.t += ms;
  }
}

/** run_00000000000000000000000001, …02, … */
export function countingIds(start = 1): Ids {
  let n = start;
  return { run: () => "run_" + String(n++).padStart(26, "0") };
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** "run_" + a ULID: sortable by the clock's time, random after it. */
export function ulidIds(clock: Clock): Ids {
  return {
    run() {
      let t = clock.now();
      let head = "";
      for (let i = 0; i < 10; i++) {
        head = CROCKFORD[t % 32]! + head;
        t = Math.floor(t / 32);
      }
      const rand = platform.crypto.getRandomValues(new Uint8Array(16));
      let tail = "";
      for (let i = 0; i < 16; i++) tail += CROCKFORD[rand[i]! % 32];
      return "run_" + head + tail;
    },
  };
}

async function sha256(data: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await platform.crypto.subtle.digest("SHA-256", data));
  let hex = "";
  for (let i = 0; i < digest.length; i++) hex += digest[i]!.toString(16).padStart(2, "0");
  return "sha256:" + hex;
}

/**
 * Journals are kept as JSON text, one string per entry: what goes in is copied, what comes out is fresh, and
 * nothing a caller holds can change a journal.
 */
export class MemoryStore implements RunStore {
  private journals = new Map<RunId, string[]>();
  private index = new Map<RunId, RunIndexRow>();
  private startKeys = new Map<string, RunId>();
  private blobs = new Map<string, Uint8Array>();
  private shared = new Map<string, Record<string, Json>>();
  /** Counts for tests and benchmarks. */
  stats = { appends: 0, entries: 0, reads: 0, bytes: 0 };

  append(run: RunId, entries: NewEntry[], expectSeq: number): Promise<number> {
    let journal = this.journals.get(run);
    const at = journal ? journal.length : 0;
    if (at !== expectSeq) return Promise.reject(new ConflictError(run, expectSeq, at));
    if (!entries.length) return Promise.resolve(at);
    // Serialise everything before touching the journal: all or none.
    const lines = new Array<string>(entries.length);
    let bytes = 0;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i] as NewEntry & { seq?: number };
      const seq = expectSeq + i + 1;
      const line = e.seq === seq ? JSON.stringify(e) : JSON.stringify({ ...e, seq });
      lines[i] = line;
      bytes += line.length;
    }
    if (!journal) this.journals.set(run, (journal = []));
    for (let i = 0; i < lines.length; i++) journal.push(lines[i]!);
    this.stats.appends++;
    this.stats.entries += lines.length;
    this.stats.bytes += bytes;
    return Promise.resolve(journal.length);
  }

  read(run: RunId, afterSeq = 0, limit?: number): Promise<JournalEntry[]> {
    const journal = this.journals.get(run);
    if (!journal) return Promise.resolve([]);
    const from = Math.max(0, afterSeq);
    const to = limit === undefined ? journal.length : Math.min(journal.length, from + Math.max(0, limit));
    const out: JournalEntry[] = [];
    for (let i = from; i < to; i++) out.push(JSON.parse(journal[i]!) as JournalEntry);
    this.stats.reads++;
    return Promise.resolve(out);
  }

  lastSeq(run: RunId): Promise<number> {
    return Promise.resolve(this.journals.get(run)?.length ?? 0);
  }

  /** The journal's bytes as stored (for benchmarks). */
  journalBytes(run: RunId): number {
    let n = 0;
    for (const line of this.journals.get(run) ?? []) n += line.length;
    return n;
  }

  putIndex(row: RunIndexRow): Promise<void> {
    this.index.set(row.run, { ...row });
    return Promise.resolve();
  }

  getIndex(run: RunId): Promise<RunIndexRow | undefined> {
    const row = this.index.get(run);
    return Promise.resolve(row ? { ...row } : undefined);
  }

  listRuns(q: ListRunsQuery): Promise<{ runs: RunIndexRow[]; cursor?: string }> {
    const limit = Math.min(Math.max(1, Math.floor(q.limit ?? 50)), 500);
    if (q.order === "waiting") {
      const kinds = q.waitingOn?.length ? new Set<string | undefined>(q.waitingOn) : undefined;
      const after = q.cursor ? waitingCursor(q.cursor) : undefined;
      const keys = [...this.index.values()]
        .filter((r) => r.status === "waiting" && (q.scope === undefined || r.scope === q.scope) && (q.workflow === undefined || r.workflow === q.workflow))
        .filter((r) => !kinds || kinds.has(r.waitingOn))
        .map(waitingKey)
        .filter((k) => !after || compareWaiting(k, after) > 0)
        .sort(compareWaiting);
      const page = keys.slice(0, limit);
      const out: { runs: RunIndexRow[]; cursor?: string } = { runs: page.map((k) => ({ ...this.index.get(k.r)! })) };
      if (keys.length > limit) out.cursor = JSON.stringify(page[page.length - 1]);
      return Promise.resolve(out);
    }
    const statuses = q.status?.length ? new Set(q.status) : undefined;
    const rows: RunIndexRow[] = [];
    for (const row of this.index.values()) {
      if (q.scope !== undefined && row.scope !== q.scope) continue;
      if (q.workflow !== undefined && row.workflow !== q.workflow) continue;
      if (statuses && !statuses.has(row.status)) continue;
      if (q.before !== undefined && !(row.startedAt < q.before)) continue;
      rows.push(row);
    }
    const rank = (r: RunIndexRow): number => (q.failedFirst && r.status === "failed" ? 0 : 1);
    const order = (a: RunIndexRow, b: RunIndexRow): number =>
      rank(a) - rank(b) || b.startedAt - a.startedAt || (a.run < b.run ? 1 : a.run > b.run ? -1 : 0);
    rows.sort(order);
    let from = 0;
    if (q.cursor) {
      // The cursor is the last row given: carry on after where it sorts now.
      let last: { rank: number; startedAt: number; run: RunId } | undefined;
      try {
        last = JSON.parse(q.cursor) as { rank: number; startedAt: number; run: RunId };
      } catch {
        last = undefined;
      }
      if (last) {
        const l = last;
        from = rows.length;
        for (let i = 0; i < rows.length; i++) {
          const r = rows[i]!;
          const c = rank(r) - l.rank || l.startedAt - r.startedAt || (r.run < l.run ? 1 : r.run > l.run ? -1 : 0);
          if (c > 0) {
            from = i;
            break;
          }
        }
      }
    }
    const page = rows.slice(from, from + limit).map((r) => ({ ...r }));
    const out: { runs: RunIndexRow[]; cursor?: string } = { runs: page };
    if (from + limit < rows.length) {
      const l = page[page.length - 1]!;
      out.cursor = JSON.stringify({ rank: rank(l), startedAt: l.startedAt, run: l.run });
    }
    return Promise.resolve(out);
  }

  claimStartKey(scope: string, startKey: string, run: RunId): Promise<RunId> {
    const key = JSON.stringify([scope, startKey]);
    const holder = this.startKeys.get(key);
    if (holder !== undefined) return Promise.resolve(holder);
    this.startKeys.set(key, run);
    return Promise.resolve(run);
  }

  async putBlob(data: Uint8Array): Promise<BlobRef> {
    const blob = await sha256(data);
    if (!this.blobs.has(blob)) this.blobs.set(blob, data.slice());
    return { blob, bytes: data.length };
  }

  getBlob(ref: BlobRef): Promise<Uint8Array> {
    const data = this.blobs.get(ref.blob);
    if (!data) return Promise.reject(new Error(`no blob ${ref.blob}`));
    return Promise.resolve(data.slice());
  }

  getSharedState(scope: string, workflow: string): Promise<Record<string, Json>> {
    const fields = this.shared.get(JSON.stringify([scope, workflow]));
    return Promise.resolve(fields ? (JSON.parse(JSON.stringify(fields)) as Record<string, Json>) : {});
  }

  setSharedState(scope: string, workflow: string, field: string, value: Json): Promise<void> {
    const key = JSON.stringify([scope, workflow]);
    let fields = this.shared.get(key);
    if (!fields) this.shared.set(key, (fields = {}));
    setOwn(fields, field, JSON.parse(JSON.stringify(value)) as Json);
    return Promise.resolve();
  }
}

/**
 * One wake per run. By hand: `next()` and `take(now)` let a test fire what is due. With `onWake` it fires by
 * itself, checking the clock it was given (so a test clock that jumps forward is followed).
 */
export class MemoryTimer implements Timer {
  private wakes = new Map<RunId, number>();
  private clock: Clock | undefined;
  private onWake: ((run: RunId) => void | Promise<void>) | undefined;
  private handle: unknown;
  private everyMs: number;

  constructor(opts: { clock?: Clock; onWake?: (run: RunId) => void | Promise<void>; everyMs?: number } = {}) {
    this.clock = opts.clock;
    this.onWake = opts.onWake;
    this.everyMs = opts.everyMs ?? 10;
  }

  wakeAt(run: RunId, at: number): Promise<void> {
    this.wakes.set(run, at);
    this.arm();
    return Promise.resolve();
  }

  clear(run: RunId): Promise<void> {
    this.wakes.delete(run);
    return Promise.resolve();
  }

  /** The earliest wake set, or undefined. */
  next(): { run: RunId; at: number } | undefined {
    let best: { run: RunId; at: number } | undefined;
    for (const [run, at] of this.wakes) if (!best || at < best.at || (at === best.at && run < best.run)) best = { run, at };
    return best;
  }

  /** Remove and return the runs whose wake is due, earliest first. */
  take(now: number): RunId[] {
    const due: { run: RunId; at: number }[] = [];
    for (const [run, at] of this.wakes) if (at <= now) due.push({ run, at });
    due.sort((a, b) => a.at - b.at || (a.run < b.run ? -1 : 1));
    for (const d of due) this.wakes.delete(d.run);
    return due.map((d) => d.run);
  }

  /** Stop firing by itself. */
  close(): void {
    if (this.handle !== undefined) platform.clearTimeout(this.handle);
    this.handle = undefined;
    this.onWake = undefined;
  }

  private arm(): void {
    if (!this.onWake || !this.clock || this.handle !== undefined || this.wakes.size === 0) return;
    this.handle = platform.setTimeout(() => {
      this.handle = undefined;
      const onWake = this.onWake;
      if (!onWake || !this.clock) return;
      for (const run of this.take(this.clock.now())) {
        try {
          void Promise.resolve(onWake(run)).catch(() => {});
        } catch {
          // a wake is at-least-once: the next schedule tries again
        }
      }
      this.arm();
    }, this.everyMs);
    (this.handle as { unref?: () => void }).unref?.();
  }
}

/** One writer per run at a time, first come first served, in this process. */
export class MemoryLock implements Lock {
  private tails = new Map<RunId, Promise<unknown>>();

  withRun<T>(run: RunId, fn: () => Promise<T>): Promise<T> {
    const tail = this.tails.get(run);
    // fn may throw before it returns a promise: that is a rejection too, and the next writer still gets in.
    const go = async (): Promise<T> => fn();
    const result = tail ? tail.then(go, go) : go();
    const settled = result.then(noop, noop);
    this.tails.set(run, settled);
    void settled.then(() => {
      if (this.tails.get(run) === settled) this.tails.delete(run);
    });
    return result;
  }
}
function noop(): void {}

export type Limits = Record<string, { concurrent?: number; perMinute?: number }>;

/** Per scope and node type: at most `concurrent` at once and `perMinute` starts in any minute. "*": types not named. */
export class MemoryLimiter implements Limiter {
  private limits: Limits;
  private clock: Clock;
  private state = new Map<string, { active: number; starts: number[] }>();

  constructor(limits: Limits, clock: Clock) {
    this.limits = limits;
    this.clock = clock;
  }

  acquire(scope: string, nodeType: string): Promise<{ ok: true; release: () => Promise<void> } | { ok: false; retryAt: number }> {
    const limit = (Object.hasOwn(this.limits, nodeType) ? this.limits[nodeType] : undefined) ?? this.limits["*"];
    if (!limit) return Promise.resolve({ ok: true, release: () => Promise.resolve() });
    const key = scope + "\n" + nodeType;
    let s = this.state.get(key);
    if (!s) this.state.set(key, (s = { active: 0, starts: [] }));
    const now = this.clock.now();
    while (s.starts.length && s.starts[0]! <= now - 60_000) s.starts.shift();
    if (limit.perMinute !== undefined && s.starts.length >= limit.perMinute) {
      const at = s.starts[s.starts.length - limit.perMinute];
      return Promise.resolve({ ok: false, retryAt: (at ?? now) + 60_000 });
    }
    if (limit.concurrent !== undefined && s.active >= limit.concurrent) return Promise.resolve({ ok: false, retryAt: now + 1000 });
    s.active++;
    s.starts.push(now);
    const held = s;
    let released = false;
    return Promise.resolve({
      ok: true,
      release: () => {
        if (!released) {
          released = true;
          held.active--;
        }
        return Promise.resolve();
      },
    });
  }
}

export interface MemoryBackend {
  store: MemoryStore;
  timer: MemoryTimer;
  lock: MemoryLock;
  limiter: MemoryLimiter;
  clock: Clock;
  ids: Ids;
  close(): Promise<void>;
}

/** A fresh in-memory backend. With `onWake` the timer fires by itself; without, a test fires it (`timer.take`). */
export function createMemoryBackend(opts: { clock?: Clock; limits?: Limits; onWake?: (run: RunId) => void | Promise<void> } = {}): MemoryBackend {
  const clock = opts.clock ?? new FakeClock();
  const timer = new MemoryTimer({ clock, onWake: opts.onWake });
  return {
    store: new MemoryStore(),
    timer,
    lock: new MemoryLock(),
    limiter: new MemoryLimiter(opts.limits ?? {}, clock),
    clock,
    ids: countingIds(),
    close: () => {
      timer.close();
      return Promise.resolve();
    },
  };
}
