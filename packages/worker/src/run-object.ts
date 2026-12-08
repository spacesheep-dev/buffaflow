import { DurableObject } from "cloudflare:workers";
import { connectHost, fetchTransport, type ConnectHost } from "@buffaflow/connect";
import { ConflictError, EngineError, JOURNAL_FORMAT, TooManyWatchersError, WATCHERS_PER_RUN_MAX, WATCH_BUFFER_MAX, entryLine } from "@buffaflow/core";
import { core, type RunSide } from "./engine-core.ts";
import type {
  CannedHost,
  EngineApi,
  EngineOptions,
  HostFile,
  Graph,
  JournalEntry,
  Json,
  Limiter,
  Lock,
  NodeTypeInfo,
  RunId,
  RunIndexRow,
  RunStore,
  RunView,
  Signal,
  StartRequest,
  StepId,
  Timer,
} from "@buffaflow/core";
import type { Env, Remote } from "./env.ts";
import type { IndexObject } from "./index-object.ts";
import { limitFor, parseLimits, type Grant, type LimiterObject } from "./limiter-object.ts";
import { RunSql } from "./run-store.ts";
import { traceContextTelemetry } from "@buffaflow/otel/propagate";

/** A node type fetched from the host is fetched again after this long, so a long-lived run sees new versions. */
const NODE_TYPE_TTL_MS = 5 * 60_000;
/** Index rows that didn't reach the IndexObject are pushed again after this long (then longer, up to a minute). */
const INDEX_RETRY_MS = 1000;
const INDEX_PUSH_EVERY_MS = 250;
/** What of an index row a list shows or filters: a change to it goes at once; steps and updatedAt wait for the pause. */
const shapeOf = (row: RunIndexRow | undefined): string =>
  row ? JSON.stringify([row.status, row.summary ?? null, row.deadline ?? null, row.waitingOn ?? null, row.endedAt ?? null, row.workflow, row.startedAt]) : "";
const INDEX_RETRY_MAX_MS = 60_000;
/**
 * A limiter slot a finished step gives back goes to this run's next step of its type, without asking the limiter, for
 * as long as its lease allows (the limiter's keepUntil) while nobody else waits for the type. A slot granted while
 * another run waited (the grant says contended), or taken within CONTENDED_MS of the limiter saying one does
 * (yieldSlots), is kept for at most KEEP_STEPS steps or KEEP_MS from its grant, whichever comes first; one held from
 * before that saying goes back at its step's end. So the waiting run gets in (the limiter serves the longest waiting first).
 */
const KEEP_STEPS = 50;
const KEEP_MS = 1000;
/** Longer than the limiter's POKE_EVERY_MS: a run that keeps waiting keeps the holder sharing. */
const CONTENDED_MS = 3000;
/**
 * How long a limiter's "no limit for this type" holds. Either side can be on the older deploy: one that took the limit
 * away (this run would ask every step for nothing) or one that hasn't the new limit yet (this run would never ask
 * again). So it costs about one ask per 30 s, and a new limit takes hold within 30 s.
 */
const FREE_MS = 30_000;

/** A limiter slot this run holds: its lease, until when it may be kept (the limiter's say), when granted, steps served. */
interface Slot {
  lease: string;
  keepUntil?: number;
  /** Another run waited for the type when this one was granted. */
  contended?: boolean;
  since: number;
  uses: number;
}

const enc = new TextEncoder();

/**
 * Test only (ALLOW_TEST_CLOCK = "1"): golden runs answered by core's canned host inside this isolate, as core's
 * runFixture does, so answers that come together are journaled together. Module scope: it outlives an abort.
 */
const testHosts = new Map<RunId, CannedHost>();
/** core's cannedHost, handed in by the test Worker (test/test-worker.ts), so a deployed Worker never carries it. */
let makeTestHost: ((file: HostFile) => CannedHost) | undefined;
export function useTestHosts(make: (file: HostFile) => CannedHost): void {
  makeTestHost = make;
}

/** A live view's writer, and the bytes written to it that its reader hasn't taken yet. */
const NEWLINE = new TextEncoder().encode("\n");

interface Watcher {
  writer: WritableStreamDefaultWriter<Uint8Array>;
  waiting: number;
  left?: boolean;
}

/**
 * One run: its journal on this object's SQLite, its timer on this object's alarm, and this object as its lock.
 *
 * The alarm does three jobs, and is set to the earliest of them:
 *  - `timer_at`: the engine's Timer.wakeAt (a wait's deadline, a retry's time);
 *  - `lease_at`: while the engine is working, a wake a little ahead. If this object dies mid-step (a crash, a
 *    deploy, an abort), nothing else would ever call it again: the alarm does, and wake() resumes the run;
 *  - `index_retry_at`: an index row that hasn't reached the scope's IndexObject yet, or that is behind the journal.
 *
 * The index row is never wrong for good. It keeps the journal seq it stands for, so after an append it is behind
 * until the engine writes it, and the append sets the alarm in the same write. If this object dies before the engine
 * writes the row, the alarm rebuilds it from the journal. The row is then pushed
 * to the IndexObject (which drops an older row arriving late) and stays "unpushed" until that push is acknowledged.
 * The row is written to SQL as each push starts, not each step: until then SQL's copy is behind, and the same
 * rebuild covers an object that dies in between.
 */
export class RunObject extends DurableObject<Env> {
  private db: RunSql;
  private engine: EngineApi & { settled?(run: RunId): Promise<void> };
  private run: RunId | undefined;
  private types = new Map<string, NodeTypeInfo>();
  /** Live views that have caught up: each gets new entries as they're written. */
  private watchers = new Set<Watcher>();
  /** Live views open, catching up or caught up: capped at WATCHERS_PER_RUN_MAX. */
  private watching = 0;
  private watchPingMs: number;
  private lockTail: Promise<unknown> = Promise.resolve();
  private working = 0;
  private lastProgress = 0;
  private pushing: Promise<void> | undefined;
  private resumeAfterMs: number;
  private testClock: boolean;
  private testCut: string | undefined;
  private testDropPushes = 0;
  private testStoreApi: RunStore | undefined;
  /** Limiter slots to give back, per scope, and whether a send is on its way. */
  private owed = new Map<string, string[]>();
  private owedSoon = false;
  /** Slots held by this run's steps, per scope and node type, for a release by type (the wasm core's). */
  private leases = new Map<string, Map<string, Slot[]>>();
  /** Slots a finished step gave back, kept for the next step of the type until this tick ends. */
  private kept = new Map<string, Map<string, Slot[]>>();
  private keptSoon = false;
  /** Scope + type the limiter answered has no limit for, and when (this object's clock): not asked again for FREE_MS. */
  private free = new Map<string, number>();
  private testDropOwed = 0;
  private dropExtends = 0;
  /** The Engine's slot for this run's first step (start), until that step takes it or the run settles without it. */
  private grant: { scope: string; type: string; slot: Slot } | undefined;
  /** Per node type: the longest timeout a step of that type has in this run's graph. */
  private holds: Map<string, number> | undefined;
  private limits = parseLimits(undefined);
  /** The index row as last sent for, and a send waiting for its turn. */
  private pushedShape: string | undefined;
  private pushSoon = false;
  /** When the last index push went out: rows that differ only in steps and updatedAt go at most one a pause. */
  private pushedAt = 0;
  /** Where this instance's time went, for status(): calls out of the object, and ms waited for their answers. */
  private spent = { host: 0, hostCalls: 0, limiter: 0, limiterCalls: 0, limiterKept: 0, limiterGranted: 0, pokes: 0, index: 0, indexCalls: 0 };
  /** When the limiter last said another run waits for a type this run holds (yieldSlots), by type. */
  private poked = new Map<string, number>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = new RunSql(ctx.storage);
    this.run = this.db.get("run");
    this.resumeAfterMs = Number(env.RESUME_AFTER_MS ?? 10_000) || 10_000;
    this.watchPingMs = Number(env.WATCH_PING_MS ?? 15_000) || 15_000;
    this.limits = parseLimits(env.LIMITS);
    this.testClock = env.ALLOW_TEST_CLOCK === "1" && this.db.getNum("test_now") !== undefined;
    for (const [name, t] of this.db.nodeTypes()) this.types.set(name, t.info as unknown as NodeTypeInfo);
    this.engine = core().createEngine(this.options(), this.side());
  }

  // ---------- the engine's calls, for the Engine entrypoint ----------

  /** `grant`: the Engine's limiter slot for the run's first step (Engine.start); an older Engine sends none. */
  async start(run: RunId, req: StartRequest, grant?: Grant): Promise<{ run: RunId; existing: boolean }> {
    // The one call that makes this object's tables: every other finds none for an id nobody started, and leaves none.
    this.db.create();
    this.bind(run);
    await this.loadNodeTypes(req.graph, undefined, req.actor, req.scope);
    if (grant) this.takeGrant(req, grant);
    return this.working_(() => this.engine.start(req));
  }

  async signal(run: RunId, signal: Signal): Promise<void> {
    return this.change(run, () => this.engine.signal(run, signal));
  }

  async cancel(run: RunId, reason: string, actor?: Json): Promise<void> {
    return this.change(run, () => this.engine.cancel(run, reason, actor));
  }

  async wake(run: RunId): Promise<void> {
    if (!this.db.made) return; // the engine's wake of a run that doesn't exist does nothing, and so does this
    return this.change(run, () => this.engine.wake(run));
  }

  async retryStep(run: RunId, step: StepId, actor?: Json): Promise<void> {
    return this.change(run, () => this.engine.retryStep(run, step, actor));
  }

  async resetToNode(run: RunId, node: string, actor?: Json): Promise<void> {
    return this.change(run, () => this.engine.resetToNode(run, node, actor));
  }

  async getRun(run: RunId): Promise<RunView | undefined> {
    if (!this.db.made) return undefined;
    return this.engine.getRun(run);
  }

  async listRunEvents(run: RunId, afterSeq?: number, limit?: number): Promise<JournalEntry[]> {
    if (!this.db.made) throw new EngineError("not_found", `no run ${run}`);
    return this.engine.listRunEvents(run, afterSeq, limit);
  }

  async getPayload(run: RunId, seq: number): Promise<Json> {
    if (!this.db.made) throw new EngineError("not_found", `no run ${run}`);
    return this.engine.getPayload(run, seq);
  }

  async exportJournal(run: RunId): Promise<string> {
    if (!this.db.made) throw new EngineError("not_found", `no run ${run}`);
    return this.engine.exportJournal(run);
  }

  /** A page of the export's JSONL after `afterSeq` (the first has the header line): the Engine's exportJournalPages. */
  journalPage(run: RunId, afterSeq = 0): { text: string; last: number; end: boolean } {
    const lastSeq = this.run === run ? this.db.lastSeq() : 0;
    if (lastSeq === 0) throw new EngineError("not_found", `no run ${run}`);
    const entries = this.db.read(afterSeq, 2000);
    const last = entries.length ? entries[entries.length - 1]!.seq : afterSeq;
    const head = afterSeq === 0 ? JSON.stringify({ format: JOURNAL_FORMAT, run }) + "\n" : "";
    return { text: head + entries.map((e) => entryLine(e) + "\n").join(""), last, end: entries.length === 0 || last >= lastSeq };
  }

  /**
   * New journal entries as they're written, one JSON entry per line, starting after `afterSeq`. Ends after
   * run_ended. Dies with this object (a deploy, a crash): the reader reconnects with the last seq it saw.
   *
   * A blank line every WATCH_PING_MS is a keep-alive. workerd tells a writer its reader left only when a write
   * fails, and a parked run writes nothing for days: without the ping, every view abandoned on it would keep its
   * place (and its memory) until the run filled up and refused new ones.
   */
  watch(run: RunId, afterSeq = 0): ReadableStream<Uint8Array> {
    if (this.run !== run || this.db.lastSeq() === 0) throw new EngineError("not_found", `no run ${run}`);
    if (this.watching >= WATCHERS_PER_RUN_MAX) throw new TooManyWatchersError(run);
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const w: Watcher = { writer: writable.getWriter(), waiting: 0 };
    this.watching++;
    // One timer a view, set in its own request: a timer ends with the request that set it.
    let unread = 0;
    const ping = setInterval(() => {
      if (w.left || !this.watchers.has(w)) return;
      if (w.waiting > 0) {
        // Two pings long with bytes it hasn't taken: stalled or gone without a word. It reconnects from its last seq.
        if (++unread >= 2) w.writer.abort(new Error("the reader stopped reading: reconnect from the last seq")).catch(() => {});
        return;
      }
      unread = 0;
      w.waiting += 1;
      w.writer.write(NEWLINE).then(
        () => void (w.waiting -= 1),
        () => {},
      );
    }, this.watchPingMs);
    const gone = () => {
      if (w.left) return;
      w.left = true;
      clearInterval(ping);
      this.watchers.delete(w);
      this.watching--;
    };
    w.writer.closed.then(gone, gone);
    // What's already written goes out a page at a time, each once the reader took the one before: a long journal
    // is never held whole. The SQLite read is synchronous, so no append can land between the page that comes back
    // empty and joining the watchers.
    void (async () => {
      try {
        for (let seq = afterSeq; ; ) {
          const page = this.db.read(seq, 2000);
          if (page.length === 0) break;
          seq = page[page.length - 1]!.seq;
          await w.writer.write(enc.encode(page.map((e) => JSON.stringify(e) + "\n").join("")));
        }
        if (this.ended()) await w.writer.close();
        else if (!w.left) this.watchers.add(w);
      } catch {
        // the reader went away
      }
    })();
    return readable;
  }

  // ---------- for tests and operators ----------

  status(): { engine: "ts" | "wasm"; run?: RunId; lastSeq: number; watching: number; timerAt?: number; leaseAt?: number; indexPending: boolean; indexBehind?: number; indexRebuilds: number; runStatus?: string; spent: { host: number; hostCalls: number; limiter: number; limiterCalls: number; limiterKept: number; limiterGranted: number; pokes: number; index: number; indexCalls: number }; alarmAt: number | null; bytes: number; tables: number } {
    return {
      engine: core().name,
      bytes: this.ctx.storage.sql.databaseSize,
      tables: this.db.tables(),
      ...(this.run ? { run: this.run } : {}),
      lastSeq: this.db.lastSeq(),
      watching: this.watching,
      ...(this.db.getNum("timer_at") !== undefined ? { timerAt: this.db.getNum("timer_at") } : {}),
      ...(this.db.getNum("lease_at") !== undefined ? { leaseAt: this.db.getNum("lease_at") } : {}),
      indexPending: this.db.unpushed() !== undefined,
      ...(this.db.indexBehind() !== undefined ? { indexBehind: this.db.indexBehind() } : {}),
      indexRebuilds: this.db.getNum("index_rebuilds") ?? 0,
      ...(this.run && this.db.getIndex(this.run) ? { runStatus: this.db.getIndex(this.run)!.status } : {}),
      spent: { ...this.spent },
      alarmAt: this.db.getNum("alarm_at") ?? null,
    };
  }

  // ---------- the test clock: only with ALLOW_TEST_CLOCK = "1" (test/wrangler.toml), never in production ----------

  /** Put this object on a clock that moves only when the test says, from `start` ms. Before the run starts. */
  testUseClock(start: number): void {
    if (this.env.ALLOW_TEST_CLOCK !== "1") throw new Error("the test clock is off");
    this.db.create();
    this.db.set("test_now", start);
    this.testClock = true;
  }

  /** Answer this run's steps with core's canned host for `file` (a .host.json), in this isolate. */
  testUseHost(run: RunId, file: string): void {
    if (this.env.ALLOW_TEST_CLOCK !== "1" || !makeTestHost) throw new Error("the test host is off");
    testHosts.set(run, makeTestHost(JSON.parse(file) as HostFile));
  }

  /** The canned host's calls that will never be answered (their deadlines), and every call it got. */
  testHost(run: RunId): { hung: number[]; calls: { key: string; attempt: number; resume: boolean }[] } {
    const h = testHosts.get(run);
    return {
      hung: (h?.hung ?? []).map((r) => r.deadline),
      calls: (h?.calls ?? []).map((c) => ({ key: c.key, attempt: c.attempt, resume: c.resume !== undefined })),
    };
  }

  testNow(): number {
    return this.now();
  }

  testSetNow(at: number): void {
    if (!this.testClock) throw new Error("not on the test clock");
    this.db.set("test_now", at);
  }

  /** The engine's timer (a wait's or an attempt's deadline, a retry), not the index retry. */
  testNextTimer(): number | null {
    return this.db.getNum("timer_at") ?? null;
  }

  /** Fire the alarm now, at the test clock's time. */
  /** The alarm workerd holds for this object, if any. */
  async testStoredAlarm(): Promise<number | null> {
    if (this.env.ALLOW_TEST_CLOCK !== "1") throw new Error("test hooks are off");
    return this.ctx.storage.getAlarm();
  }

  async testAlarm(): Promise<void> {
    if (!this.testClock) throw new Error("not on the test clock");
    await this.alarm();
  }

  /** The engine's own count of what's in flight for this run (transactions, host calls it still waits for). */
  testBusy(): number {
    const e = this.engine as { busy?(run?: RunId): number };
    return this.run && e.busy ? e.busy(this.run) : 0;
  }

  /** Die right after the next append that holds an entry of this type: the append is kept, its index row is never written. */
  testCutAfterAppendOf(type: string): void {
    if (this.env.ALLOW_TEST_CLOCK !== "1") throw new Error("test cuts are off");
    this.testCut = type;
  }

  /** The next `n` limiter slots this run gives back are never told to the limiter. */
  testDropGiveBacks(n: number): void {
    if (this.env.ALLOW_TEST_CLOCK !== "1") throw new Error("test cuts are off");
    this.testDropOwed = n;
  }

  /** The next `n` grants this object is handed (start) are never extended: their leases keep the limiter's grace only. */
  testDropExtends(n: number): void {
    if (this.env.ALLOW_TEST_CLOCK !== "1") throw new Error("test cuts are off");
    this.dropExtends = n;
  }

  /** The next `n` pushes of the index row to the IndexObject fail before they are sent. */
  testDropIndexPushes(n: number): void {
    if (this.env.ALLOW_TEST_CLOCK !== "1") throw new Error("test cuts are off");
    this.testDropPushes = n;
  }

  /**
   * One call on this object's RunStore, for the conformance suite. A ConflictError comes back as data: an error's
   * class doesn't cross an RPC call. `putIndex` also waits for the row to reach the IndexObject.
   */
  async testStore(method: string, args: unknown[]): Promise<{ value?: unknown; conflict?: { expected: number; actual: number } }> {
    if (this.env.ALLOW_TEST_CLOCK !== "1") throw new Error("the test store is off");
    const store = (this.testStoreApi ??= this.options().store) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    const run = method === "putIndex" ? (args[0] as RunIndexRow).run : typeof args[0] === "string" ? args[0] : undefined;
    // The suite writes to a store with no run started (a blob, a journal of its own): its setup makes the tables.
    this.db.create();
    if (run !== undefined && method !== "getBlob") {
      this.bind(run);
      if (this.db.get("run") === undefined) this.db.set("run", run);
    }
    try {
      const value = await store[method]!(...args);
      if (method === "putIndex") {
        await this.pushIndex();
        if (this.db.unpushed()) throw new Error("the index row was not pushed");
      }
      return { value };
    } catch (err) {
      if (err instanceof ConflictError) return { conflict: { expected: err.expected, actual: err.actual } };
      throw err;
    }
  }

  /** Die as a crash or a deploy would: memory gone, storage kept. */
  testAbort(): void {
    this.ctx.abort("test abort");
  }

  // ---------- the alarm ----------

  async alarm(): Promise<void> {
    if (!this.db.made) return; // no run here: nothing set this alarm, and there is nothing to do
    const now = this.now();
    this.db.del("alarm_at");
    if (this.db.indexBehind() !== undefined) {
      // The engine is at work in this instance: it writes the row itself, look again later. Otherwise the object
      // died between an append and its index row.
      if (this.alive(now)) this.db.set("index_retry_at", now + INDEX_RETRY_MS);
      else this.rebuildIndex();
    }
    if (this.db.unpushed()) await this.pushIndex();

    let wake = false;
    const timerAt = this.db.getNum("timer_at");
    if (timerAt !== undefined && timerAt <= now) wake = true;
    const leaseAt = this.db.getNum("lease_at");
    if (leaseAt !== undefined && leaseAt <= now) {
      // Still working in this instance (a long step): look again later. Otherwise this object died mid-run.
      if (this.alive(now)) this.db.set("lease_at", now + this.resumeAfterMs);
      else wake = true;
    }
    if (wake && this.run) {
      const run = this.run;
      try {
        await this.change(run, () => this.engine.wake(run));
        // A deadline that fired and wasn't set again by the engine is done with.
        if (this.db.getNum("timer_at") === timerAt && timerAt !== undefined && timerAt <= now) this.db.del("timer_at");
      } catch (err) {
        console.error(`wake ${run} failed`, err);
        this.db.set("lease_at", this.now() + this.resumeAfterMs);
      }
    }
    await this.schedule();
  }

  /** The index row again, from the journal alone. */
  private rebuildIndex(): void {
    try {
      const row = this.run ? core().indexRow(this.run, (afterSeq) => this.db.read(afterSeq, 2000), this.side()) : undefined;
      if (row) {
        this.db.putIndex(row);
        this.db.set("index_rebuilds", (this.db.getNum("index_rebuilds") ?? 0) + 1);
        return;
      }
    } catch (err) {
      console.error(`index row of ${this.run} not rebuilt`, err);
    }
    this.db.giveUpIndex(); // nothing to build a row from
  }

  // ---------- inside ----------

  private now(): number {
    return this.testClock ? (this.db.getNum("test_now") ?? 0) : Date.now();
  }

  /** The limiter said in the last FREE_MS that it has no limit for this scope and type. */
  private isFree(scope: string, type: string): boolean {
    const key = `${scope}\0${type}`;
    const at = this.free.get(key);
    if (at === undefined) return false;
    if (this.now() - at < FREE_MS) return true;
    this.free.delete(key);
    return false;
  }

  private bind(run: RunId): void {
    if (this.run && this.run !== run) throw new Error(`this object holds ${this.run}, not ${run}`);
    this.run = run;
  }

  /** A change to an existing run: fetch its node types, then run the engine call while holding the lease. */
  private async change<T>(run: RunId, fn: () => Promise<T>): Promise<T> {
    // No run was ever started here: say so before the lease and its alarm are written for an id that doesn't exist.
    if (!this.db.made) throw new EngineError("not_found", `no run ${run}`);
    if (this.run === undefined) this.run = this.db.get("run") ?? run;
    if (this.run === run) {
      const first = this.db.first();
      if (first?.type === "run_started") await this.loadNodeTypes(first.graph, first.nodeTypes, first.actor, first.scope);
    }
    return this.working_(fn);
  }

  /**
   * Run an engine call while holding the lease. The engine returns once its append is durable and carries on with
   * host calls in the background (semantics.md 1.6): the lease is held until `settled`, so a death mid-step wakes the
   * run again, and the object is kept alive meanwhile.
   */
  private async working_<T>(fn: () => Promise<T>): Promise<T> {
    this.working++;
    // On the test clock nothing dies between steps: no lease, so the journal is the golden runner's exactly.
    if (!this.testClock && this.db.getNum("lease_at") === undefined) {
      this.db.set("lease_at", this.now() + this.resumeAfterMs);
      await this.schedule();
    }
    let settled: Promise<void> = Promise.resolve();
    try {
      const out = await fn();
      if (this.run && this.engine.settled) settled = this.engine.settled(this.run);
      return out;
    } finally {
      const done = settled
        .catch((err) => console.error(`run ${this.run} did not settle`, err))
        .then(() => this.release());
      this.ctx.waitUntil(done);
    }
  }

  private async release(): Promise<void> {
    // The run settled and its first step didn't take the Engine's slot (a run that already was, or failed at start).
    const unused = this.grant;
    this.grant = undefined;
    if (unused) this.owe(unused.scope, [unused.slot.lease]);
    this.working--;
    if (this.working > 0) return;
    // Parked or ended: the engine's Timer holds any deadline. Otherwise (a retry or the limiter is due, or the
    // engine has no settled()) keep a wake ahead.
    if (this.ended() || this.parked() || this.testClock) this.db.del("lease_at");
    else this.db.set("lease_at", this.now() + this.resumeAfterMs);
    await this.schedule();
  }

  /** Resolves when the engine has nothing in flight for this run (for tests and the alarm). */
  async settled(): Promise<void> {
    if (this.run && this.engine.settled) await this.engine.settled(this.run);
    while (this.working > 0) await new Promise((r) => setTimeout(r, 1));
  }

  private alive(now: number): boolean {
    return this.working > 0 && now - this.lastProgress < 15 * 60_000;
  }

  private ended(): boolean {
    const row = this.run ? this.db.getIndex(this.run) : undefined;
    return row !== undefined && (row.status === "done" || row.status === "failed" || row.status === "cancelled");
  }

  /** Waiting on something outside (a signal, a time): its Timer holds any deadline, no lease needed. */
  private parked(): boolean {
    const row = this.run ? this.db.getIndex(this.run) : undefined;
    return row?.status === "waiting";
  }

  /** Set the alarm to the earliest of the timer, the lease and an index retry. */
  private async schedule(): Promise<void> {
    const times = ["timer_at", "lease_at", "index_retry_at"]
      .map((k) => this.db.getNum(k))
      .filter((t): t is number => t !== undefined);
    const at = times.length ? Math.min(...times) : undefined;
    const current = this.db.getNum("alarm_at");
    if (at === current) return;
    if (at === undefined) {
      this.db.del("alarm_at");
      if (!this.testClock) await this.ctx.storage.deleteAlarm();
    } else {
      this.db.set("alarm_at", at);
      // On the test clock the test fires the alarm itself (testAdvance), at the test clock's time.
      if (!this.testClock) await this.ctx.storage.setAlarm(at);
    }
  }

  /** The host over Connect, when HOST_PROTOCOL says it serves HostService; undefined for the Workers-RPC host. */
  private connectHost(): ConnectHost | undefined {
    if (this.env.HOST_PROTOCOL !== "connect") return undefined;
    return (this.remoteHost ??= connectHost(fetchTransport(this.env.HOST, { baseUrl: "https://host" })));
  }
  private remoteHost: ConnectHost | undefined;

  /**
   * The types this run's graph uses, from the host, into this object's cache. The cache is this run's alone, so a host
   * that answers per maker (by the run's actor and scope) never has one run's answer served to another.
   */
  private async loadNodeTypes(graph: Graph, pinned: Record<string, string> | undefined, actor: Json | undefined, scope: string): Promise<void> {
    if (this.run && testHosts.has(this.run)) return;
    const now = Date.now();
    const cached = this.db.nodeTypes();
    const names = [...new Set(graph.nodes.map((n) => n.type).filter((t) => !t.startsWith("flow.")))];
    const stale = names.filter((name) => {
      const c = cached.get(name);
      if (!c) return true;
      if (now - c.fetchedAt > NODE_TYPE_TTL_MS) return true;
      // The run started on another version than the one we hold: ask again, so a resumed run sees the change.
      const v = (c.info as unknown as NodeTypeInfo).version;
      return pinned !== undefined && pinned[name] !== undefined && pinned[name] !== v;
    });
    if (stale.length === 0) return;
    try {
      // Over Connect too the host is asked for these names only. A host that ignores them lists every type it has:
      // keep the ones asked for. Both paths pass the run's actor and scope.
      const remote = this.connectHost();
      const infos = remote
        ? (await remote.loadNodeTypes(stale, { actor, scope })).filter((t) => stale.includes(t.name))
        : await this.env.HOST.nodeTypes(stale, actor, scope);
      for (const got of infos) {
        // a port's picker choices are the editor's: the run doesn't keep them
        const info = core().withoutChoices(got);
        this.db.putNodeType(info.name, info as unknown as Json, now);
        this.types.set(info.name, info);
      }
    } catch (err) {
      // The host is down: carry on with what we hold. An unknown type fails the run at start, as it should.
      console.error("nodeTypes failed", err);
    }
  }

  private options(): EngineOptions {
    const db = this.db;
    const self = this;
    const index = (scope: string) => this.env.INDEX.getByName(scope) as unknown as Remote<IndexObject>;

    const store: RunStore = {
      async append(run, entries, expectSeq) {
        self.bind(run);
        if (db.get("run") === undefined) db.set("run", run);
        const written = db.append(run, entries, expectSeq, self.now() + INDEX_RETRY_MS);
        // No await since the append: the alarm is set in the same write as the journal.
        void self.schedule();
        self.lastProgress = Date.now();
        if (self.testCut && written.some((e) => e.type === self.testCut)) {
          self.testCut = undefined;
          await self.ctx.storage.sync();
          self.ctx.abort("test cut after append");
          throw new Error("test cut after append");
        }
        self.notify(written);
        return written[written.length - 1]?.seq ?? expectSeq;
      },
      async read(run, afterSeq, limit) {
        return run === self.run ? db.read(afterSeq ?? 0, limit) : [];
      },
      async lastSeq(run) {
        return run === self.run ? db.lastSeq() : 0;
      },
      async putIndex(row: RunIndexRow) {
        db.putIndex(row);
        self.pushIndexSoon();
      },
      async getIndex(run) {
        const row = run === self.run ? db.getIndex(run) : undefined;
        return row ? { ...row } : undefined; // the store's own copy stays as it was put
      },
      async listRuns(q) {
        if (!q.scope) throw new Error("listRuns needs a scope");
        return index(q.scope).listRuns(q);
      },
      async claimStartKey(scope, startKey, run) {
        return index(scope).claimStartKey(startKey, run);
      },
      async putBlob(data) {
        return db.putBlob(data);
      },
      async getBlob(ref) {
        return db.getBlob(ref);
      },
      async getSharedState(scope, workflow) {
        return index(scope).getSharedState(workflow);
      },
      async setSharedState(scope, workflow, field, value) {
        await index(scope).setSharedState(workflow, field, value);
      },
    };

    const timer: Timer = {
      async wakeAt(run, at) {
        if (run !== self.run) return;
        db.set("timer_at", at);
        await self.schedule();
      },
      async clear(run) {
        if (run !== self.run) return;
        db.del("timer_at");
        await self.schedule();
      },
    };

    // One object per run, and one engine per object: a queue in memory is the run's lock.
    const lock: Lock = {
      withRun<T>(_run: RunId, fn: () => Promise<T>): Promise<T> {
        const next = self.lockTail.then(fn, fn);
        self.lockTail = next.catch(() => {});
        return next;
      },
    };

    // A slot given back is told to the limiter with the next acquire (one call a step, and in that order), or by
    // itself when the tick ends with no acquire. Lost with a crash: the slot's lease runs out, as for any dead holder.
    const limiter: Limiter = {
      async acquire(scope, nodeType) {
        // No limit for this type, and none for "*": nothing to ask. (Tests set limits on the limiter object itself.)
        if (!self.limited(nodeType) || self.isFree(scope, nodeType)) return { ok: true, release: async () => {} };
        const held = self.useGrant(scope, nodeType) ?? self.takeKept(scope, nodeType);
        if (held) return { ok: true, release: async () => self.giveBack(scope, nodeType, held) };
        const stub = self.env.LIMITER.getByName(scope) as unknown as Remote<LimiterObject>;
        const owed = self.owed.get(scope);
        if (owed) self.owed.delete(scope);
        const t0 = Date.now();
        let got: Awaited<ReturnType<typeof stub.acquire>>;
        try {
          got = await stub.acquire(nodeType, self.now(), owed, self.holdMs(nodeType), self.run);
        } catch (err) {
          if (owed) self.owe(scope, owed); // not told: tell it again
          throw err;
        }
        self.spent.limiter += Date.now() - t0;
        self.spent.limiterCalls++;
        if (!got.ok) return { ok: false, retryAt: got.retryAt };
        if (got.free) self.free.set(`${scope}\0${nodeType}`, self.now());
        const slot: Slot = { lease: got.lease, ...(got.keepUntil !== undefined ? { keepUntil: got.keepUntil } : {}), contended: !!got.contended, since: self.now(), uses: 1 };
        return {
          ok: true,
          release: async () => {
            if (slot.lease) self.giveBack(scope, nodeType, slot);
          },
        };
      },
    };

    return {
      store,
      timer,
      lock,
      limiter,
      // W3C trace context only, no export: each host call gets its own span id in the run's trace (StepRequest.trace),
      // so Spacesheep's spans join it. TRACE_CONTEXT=0 turns it off.
      ...(this.env.TRACE_CONTEXT === "0" ? {} : { telemetry: traceContextTelemetry() }),
      clock: { now: () => this.now() },
      ids: {
        run() {
          if (!self.run) throw new Error("no run id bound to this object");
          return self.run;
        },
      },
      host: {
        runStep: (req) => {
          const test = testHosts.get(req.run);
          if (test) return test.runStep(req);
          const t0 = Date.now();
          const count = () => {
            this.spent.host += Date.now() - t0;
            this.spent.hostCalls++;
          };
          const remote = this.connectHost();
          const answer = remote ? remote.runStep(req) : this.env.HOST.run(req);
          answer.then(count, count);
          return answer;
        },
        // Best effort: a host without cancelJob (an RPC stub rejects an unknown method) just isn't told.
        cancelJob: async (req) => {
          const test = testHosts.get(req.run);
          if (test) return test.cancelJob!(req);
          try {
            const remote = this.connectHost();
            if (remote) await remote.cancelJob(req);
            else await this.env.HOST.cancelJob?.(req);
          } catch (err) {
            console.error(`cancelJob ${req.key} failed`, err);
          }
        },
        nodeType: (name) => (this.run && testHosts.get(this.run) ? testHosts.get(this.run)!.nodeType(name) : this.types.get(name)),
      },
    };
  }

  /**
   * The run object as the wasm core sees it: the same store, its SQLite synchronous as it is, and the limiter asked
   * for slots of a type by count (the TS core ignores this). An append does what the RunStore's does around it.
   */
  private side(): RunSide {
    const db = this.db;
    const self = this;
    let cut = false;
    return {
      append(run, lines, expectSeq) {
        if (cut) throw new Error("test cut after append");
        self.bind(run);
        if (db.get("run") === undefined) db.set("run", run);
        const written = db.appendLines(lines, expectSeq, self.now() + INDEX_RETRY_MS);
        if (!Array.isArray(written)) return -(written.conflict + 1);
        void self.schedule();
        self.lastProgress = Date.now();
        if (self.testCut && written.some((e) => e.type === self.testCut)) {
          // Kept, and nothing after it: the call fails at its next write, and this object dies once the append is durable.
          self.testCut = undefined;
          cut = true;
          void self.ctx.storage.sync().then(() => self.ctx.abort("test cut after append"));
        } else self.notify(written);
        return written[written.length - 1]?.seq ?? expectSeq;
      },
      readLines: (run, afterSeq, limit) => (run === self.run ? db.lines(afterSeq, limit) : ""),
      lastSeq: (run) => (run === self.run ? db.lastSeq() : 0),
      putIndex(row) {
        if (cut) throw new Error("test cut after append");
        db.putIndex(JSON.parse(row) as RunIndexRow, row);
        self.pushIndexSoon();
      },
      getIndex: (run) => (run === self.run ? db.getIndexText(run) : undefined),
      putBlob(ref, bytes) {
        if (cut) throw new Error("test cut after append");
        db.putBlobAt(ref, bytes);
      },
      getBlob(ref) {
        try {
          return db.getBlob({ blob: ref, bytes: 0 });
        } catch {
          return undefined;
        }
      },
      async acquire(scope, type, count) {
        if (self.isFree(scope, type)) return { granted: count };
        let byType = self.leases.get(scope);
        if (!byType) self.leases.set(scope, (byType = new Map()));
        let holding = byType.get(type);
        if (!holding) byType.set(type, (holding = []));
        // Kept slots first: only what they don't cover is asked of the limiter.
        const mine: Slot[] = [];
        const first = self.useGrant(scope, type);
        if (first) mine.push(first);
        for (let slot; mine.length < count && (slot = self.takeKept(scope, type)); ) mine.push(slot);
        holding.push(...mine);
        const local = mine.length;
        if (local === count) return { granted: count };
        const stub = self.env.LIMITER.getByName(scope) as unknown as Remote<LimiterObject>;
        const owed = self.owed.get(scope);
        if (owed) self.owed.delete(scope);
        const t0 = Date.now();
        let got: Awaited<ReturnType<typeof stub.acquireMany>>;
        try {
          got = await stub.acquireMany(type, self.now(), owed, self.holdMs(type), count - local, self.run);
        } catch (err) {
          if (owed) self.owe(scope, owed); // not told: tell it again
          // The kept ones taken above go back with the next ask, as the core sees none of this call's slots.
          for (const slot of mine) {
            const at = holding.indexOf(slot);
            if (at >= 0) holding.splice(at, 1);
            self.owe(scope, [slot.lease]);
          }
          throw err;
        }
        self.spent.limiter += Date.now() - t0;
        self.spent.limiterCalls++;
        if (got.free) self.free.set(`${scope}\0${type}`, self.now());
        const since = self.now();
        for (const lease of got.leases) holding.push({ lease, ...(got.keepUntil !== undefined ? { keepUntil: got.keepUntil } : {}), contended: !!got.contended, since, uses: 1 });
        const granted = local + got.granted;
        return got.retryAt !== undefined ? { granted, retryAt: got.retryAt } : { granted };
      },
      release(scope, type) {
        // The oldest slot of that type: the ones left run out no sooner than the steps still holding them need.
        const slot = self.leases.get(scope)?.get(type)?.shift();
        if (slot) self.giveBack(scope, type, slot);
      },
      limited: this.env.ALLOW_TEST_CLOCK === "1" || this.limits.byType["*"] ? ["*"] : Object.keys(this.limits.byType),
      trace: this.env.TRACE_CONTEXT !== "0",
    };
  }

  /**
   * New entries to every live view. Never waited for: a reader that is slow holds up nothing here, and only its own
   * bytes pile up. Past WATCH_BUFFER_MAX waiting it is dropped; it reconnects from the last seq it saw.
   */
  private notify(entries: JournalEntry[]): void {
    if (this.watchers.size === 0) return;
    const bytes = enc.encode(entries.map((e) => JSON.stringify(e) + "\n").join(""));
    const ended = entries.some((e) => e.type === "run_ended");
    for (const w of this.watchers) {
      if (w.waiting + bytes.byteLength > WATCH_BUFFER_MAX) {
        this.watchers.delete(w);
        w.writer.abort(new Error("the reader is too slow: reconnect from the last seq")).catch(() => {});
        continue;
      }
      w.waiting += bytes.byteLength;
      w.writer.write(bytes).then(
        () => void (w.waiting -= bytes.byteLength),
        () => void this.watchers.delete(w),
      );
      if (ended) {
        w.writer.close().catch(() => {});
        this.watchers.delete(w);
      }
    }
  }

  private limited(nodeType: string): boolean {
    if (this.env.ALLOW_TEST_CLOCK === "1") return true;
    return limitFor(this.limits, nodeType) !== undefined;
  }

  /**
   * How long a slot for this node type is held at most: the longest timeout of this run's steps of that type. The
   * limiter lets the slot run out a little after that, whatever becomes of this object.
   */
  private holdMs(nodeType: string): number | undefined {
    if (!this.holds) {
      const first = this.db.first();
      if (first?.type !== "run_started") return undefined;
      this.holds = core().holds(first.graph, (name) => this.types.get(name));
    }
    return this.holds.get(nodeType);
  }

  /**
   * The Engine asked the limiter for the first step's slot while this object was being made (Engine.start): on
   * Cloudflare a caller's first call to an object costs ~250 ms, so the run's own first ask paid it before step 1.
   * The slot serves the first ask of its type, as a kept slot does. It's kept only for a new run whose first step is
   * of that type (the Engine guesses without the node types); else it goes back at once.
   *
   * Its lease was taken without a hold time (the Engine doesn't load node types), so it lasts the limiter's grace
   * (30 s). `extend` gives it the step's hold time, sent now rather than at the step, so this object's own first
   * call to the limiter runs beside the start and step 1, and a type counted per minute (whose every step asks)
   * finds it warm at step 2. Lost (the call fails, or never lands): the lease keeps only its grace, and if step 1
   * runs longer than that the slot frees under it, so one more step of the type may run beside the limit, once.
   */
  private takeGrant(req: StartRequest, grant: Grant): void {
    const slot: Slot = { lease: grant.lease, ...(grant.keepUntil !== undefined ? { keepUntil: grant.keepUntil } : {}), contended: !!grant.contended, since: this.now(), uses: 0 };
    this.spent.limiterCalls++; // the Engine's ask, made for this run
    // Already started (a start key's run): its first step is past. Or not this type.
    if (this.db.lastSeq() > 0 || !this.firstStepIs(req.graph, grant.type)) {
      this.owe(req.scope, [grant.lease]);
      return;
    }
    this.grant = { scope: req.scope, type: grant.type, slot };
    let holdMs: number | undefined;
    try {
      holdMs = core().holds(req.graph, (name) => this.types.get(name)).get(grant.type);
    } catch {
      holdMs = undefined; // a graph that doesn't compile fails at start, and gives the slot back
    }
    if (this.dropExtends > 0) {
      this.dropExtends--;
      return;
    }
    const stub = this.env.LIMITER.getByName(req.scope) as unknown as Remote<LimiterObject>;
    this.ctx.waitUntil(
      stub.extend(grant.lease, this.now(), holdMs).then(
        (ok) => {
          this.spent.limiterCalls++; // not in spent.limiter: no step waits for it
          if (!ok) delete slot.keepUntil; // it ran out: not kept for a later step
        },
        (err) => {
          delete slot.keepUntil;
          console.error(`limiter slot of ${this.run}'s first step not extended; it lasts the limiter's grace`, err);
        },
      ),
    );
  }

  /** The graph's event starts exactly one node, and it's of this type (not a flow node). */
  private firstStepIs(graph: Graph, type: string): boolean {
    if (type.startsWith("flow.")) return false;
    const event = graph.nodes.find((n) => this.types.get(n.type)?.kind === "event");
    if (!event) return false;
    const exec = new Set(this.types.get(event.type)!.outputs.filter((p) => p.execution).map((p) => p.name));
    const next = new Set(graph.wires.filter((w) => w.from.node === event.id && exec.has(w.from.port)).map((w) => w.to.node));
    if (next.size !== 1) return false;
    const [id] = next;
    return graph.nodes.find((n) => n.id === id)?.type === type;
  }

  /** The Engine's slot, for this run's first ask of its type. */
  private useGrant(scope: string, type: string): Slot | undefined {
    const g = this.grant;
    if (!g || g.scope !== scope || g.type !== type) return undefined;
    this.grant = undefined;
    g.slot.since = this.now();
    g.slot.uses = 1;
    this.spent.limiterGranted++;
    return g.slot;
  }

  /**
   * A kept slot for the next step of this type, if one is still good (keepable). One that isn't goes back to the limiter.
   */
  private takeKept(scope: string, type: string): Slot | undefined {
    const list = this.kept.get(scope)?.get(type);
    const now = this.now();
    for (let slot; list && (slot = list.shift()); ) {
      if (this.keepable(slot, type, now)) {
        slot.uses++;
        this.spent.limiterKept++;
        return slot;
      }
      this.owe(scope, [slot.lease]);
    }
    return undefined;
  }

  /** Within the limiter's keepUntil (so its lease covers the step's hold time), and, while another run waits, the caps. */
  private keepable(slot: Slot, type: string, now: number): boolean {
    if (slot.keepUntil === undefined || now >= slot.keepUntil) return false;
    const poked = this.poked.get(type);
    const lately = poked !== undefined && now - poked < CONTENDED_MS;
    if (!slot.contended && !lately) return true;
    if (lately && slot.since <= poked) return false;
    return slot.uses < KEEP_STEPS && now - slot.since < KEEP_MS;
  }

  /**
   * The limiter: another run waits for slots of this type (each scope's limiter pokes at most every POKE_EVERY_MS). Slots
   * held from before go back as their steps end; see keepable.
   */
  yieldSlots(type: string): void {
    this.poked.set(type, this.now());
    this.spent.pokes++;
  }

  /** A finished step's slot: kept for this run's next step of the type, or given back. Kept ones unused go back at the tick's end. */
  private giveBack(scope: string, type: string, slot: Slot): void {
    if (!slot.lease) return; // a type with no limit: nothing was held
    if (!this.keepable(slot, type, this.now())) {
      this.owe(scope, [slot.lease]);
      return;
    }
    let byType = this.kept.get(scope);
    if (!byType) this.kept.set(scope, (byType = new Map()));
    const list = byType.get(type);
    if (list) list.push(slot);
    else byType.set(type, [slot]);
    if (this.keptSoon) return;
    this.keptSoon = true;
    this.ctx.waitUntil(
      new Promise<void>((resolve) => setTimeout(resolve, 0)).then(() => {
        this.keptSoon = false;
        for (const [sc, byType] of this.kept) for (const list of byType.values()) this.owe(sc, list.splice(0).map((s) => s.lease));
        this.kept.clear();
      }),
    );
  }

  /** Slots to give back: with the next acquire, or by themselves once this tick is over. */
  private owe(scope: string, leases: string[]): void {
    if (leases.length === 0) return;
    if (this.testDropOwed > 0) {
      this.testDropOwed--;
      return;
    }
    const list = this.owed.get(scope);
    if (list) list.push(...leases);
    else this.owed.set(scope, [...leases]);
    if (this.owedSoon) return;
    this.owedSoon = true;
    this.ctx.waitUntil(
      new Promise<void>((resolve) => setTimeout(resolve, 0)).then(async () => {
        this.owedSoon = false;
        for (const [sc, owed] of [...this.owed]) {
          this.owed.delete(sc);
          try {
            const t0 = Date.now();
            await (this.env.LIMITER.getByName(sc) as unknown as Remote<LimiterObject>).releaseAll(owed);
            this.spent.limiter += Date.now() - t0;
            this.spent.limiterCalls++;
          } catch (err) {
            console.error(`limiter slots of ${this.run} not given back; their leases will run out`, err);
          }
        }
      }),
    );
  }

  /**
   * Send the index row to the scope's IndexObject, in the background; the alarm retries if it doesn't land.
   * A row that differs from the last one sent only in steps and updatedAt waits up to INDEX_PUSH_EVERY_MS, so a
   * run stepping fast sends a few rows a second, not one a step. Anything a list shows or filters goes at once.
   */
  private pushIndexSoon(): void {
    if (this.db.getNum("index_retry_at") === undefined) {
      this.db.set("index_retry_at", this.now() + INDEX_RETRY_MS);
      void this.schedule();
    }
    const row = this.run ? this.db.getIndex(this.run) : undefined;
    const shape = shapeOf(row);
    if (this.testClock || shape !== this.pushedShape) {
      this.pushedShape = shape;
      this.ctx.waitUntil(this.pushIndex());
      return;
    }
    // Paced by the rows themselves: a busy run's timers don't fire until it's idle (workerd), so the pause's timer
    // alone would hold every row back to the end.
    if (!this.pushing && this.now() - this.pushedAt >= INDEX_PUSH_EVERY_MS) {
      this.ctx.waitUntil(this.pushIndex());
      return;
    }
    this.pushAfterPause();
  }

  /** A push in INDEX_PUSH_EVERY_MS, unless one is already coming: for the last rows, once the run goes quiet. */
  private pushAfterPause(): void {
    if (this.pushSoon) return;
    this.pushSoon = true;
    this.ctx.waitUntil(
      new Promise<void>((resolve) => setTimeout(resolve, INDEX_PUSH_EVERY_MS)).then(() => {
        this.pushSoon = false;
        return this.pushIndex();
      }),
    );
  }

  private pushIndex(): Promise<void> {
    // One push at a time; a row written meanwhile goes out right after.
    if (this.pushing) return (this.pushing = this.pushing.then(() => this.pushOnce()));
    const p = this.pushOnce().finally(() => {
      if (this.pushing === p) this.pushing = undefined;
    });
    return (this.pushing = p);
  }

  private async pushOnce(): Promise<void> {
    for (;;) {
      const pending = this.db.unpushed();
      if (!pending) break;
      this.db.storeIndex(); // what goes out is kept first: until then the row's seq marks SQL's copy as behind
      try {
        if (this.testDropPushes > 0) {
          this.testDropPushes--;
          throw new Error("test: the index object is away");
        }
        const t0 = Date.now();
        this.pushedAt = this.now();
        await (this.env.INDEX.getByName(pending.row.scope) as unknown as Remote<IndexObject>).putRow(pending.row, pending.rev);
        this.spent.index += Date.now() - t0;
        this.spent.indexCalls++;
        this.db.markPushed(pending.row.run, pending.rev);
        this.db.del("index_tries");
        // A row written while that one was on its way, different only in steps and updatedAt: it waits for the pause,
        // as it would have if it had come after. (Else a run writing a row every step pushes back to back, one a call.)
        const next = this.db.unpushed();
        if (next && !this.testClock && shapeOf(next.row) === shapeOf(pending.row)) {
          const retryAt = this.db.getNum("index_retry_at");
          if (retryAt === undefined || retryAt <= this.now()) this.db.set("index_retry_at", this.now() + INDEX_RETRY_MS);
          await this.schedule();
          this.pushAfterPause();
          return;
        }
      } catch (err) {
        console.error(`index row for ${pending.row.run} not written`, err);
        const tries = (this.db.getNum("index_tries") ?? 0) + 1;
        this.db.set("index_tries", tries);
        this.db.set("index_retry_at", this.now() + Math.min(INDEX_RETRY_MS * 2 ** tries, INDEX_RETRY_MAX_MS));
        await this.schedule();
        return;
      }
    }
    this.db.del("index_retry_at");
    await this.schedule();
  }
}
