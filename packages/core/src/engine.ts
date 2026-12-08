// The engine: it walks a graph, writes one journal per run, and never does a step's real work (the host does).
// Rules: docs/semantics.md. State and replay: state.ts. Everything here either reads the state or emits an entry.
import type {
  BlobRef, EngineApi, EngineOptions, JournalEntry, Json, Limiter, ListRunsQuery, RunId, RunIndexRow, RunView, Signal, StartRequest,
  StepId, StepRequest, StepResult, StepView, Telemetry, TelemetryAttrs, TraceContext, WaitSpec,
} from "./contract.ts";
import { ConflictError, EVENTS_PAGE_MAX, JOURNAL_FORMAT, MAX_JOURNAL_ENTRIES, STORE_INLINE_LIMIT } from "./contract.ts";
import { checkListQuery } from "./listing.ts";
import { MAX_ITEMS, MAX_ITEMS_BYTES, targets, type DataWire, type NodePlan } from "./plan.ts";
import { apply, countsIn, depthOf, indexRowOf, nextWake, runStatus, scopeAt, scopeOf, stepKey, staysInJournal, targetScope, InJournal, type RunState, type Step, type Stored } from "./state.ts";
import { ATTR, SPAN_ACTIVATION, SPAN_APPEND, SPAN_STEP, countEntries, hrNow, runAttrs } from "./telemetry.ts";
import { EngineError, MAX_WAIT_MS, contains, deepEqual, entryLine, fromUtf8, isBlobRef, isObject, jsonOver, parseDuration, redact, setOwn, utf8 } from "./util.ts";

export interface CoreOptions {
  /** Runs whose state is kept in memory between calls (the rest are replayed when next touched). Default 256. */
  maxCachedRuns?: number;
  /** The most a For each's items may take as JSON, in bytes; over it the run fails with code "items_too_big". Default MAX_ITEMS_BYTES (8 MB). */
  maxItemsBytes?: number;
}

export interface Engine extends EngineApi {
  /** Resolves when the run (or every run) has nothing in flight in this process: it is parked or ended. */
  settled(run?: RunId): Promise<void>;
  /** How many things are in flight in this process: transactions, and host calls somebody still waits for. */
  busy(run?: RunId): number;
}

const INTERRUPTED = "interrupted: the engine stopped before the host answered";
const INTERRUPTED_EXTRA = 3;
const ASK_TIMEOUT = "7d";
const ASK_MS = 7 * 86_400_000;
const EMPTY: StepId[] = [];
const NO_INPUT: Record<string, Json> = {};
const sizeText = (bytes: number): string => (bytes >= 1024 * 1024 ? `${+(bytes / (1024 * 1024)).toFixed(1)} MB` : `${+(bytes / 1024).toFixed(1)} KB`);
const DECISIONS = new Set<Json | undefined>(["retry", "skip", "fail"]);

interface Call {
  step: StepId;
  runSeq: number;
  req: StepRequest;
  release: Release | undefined;
  /** Counted in the run's `busy`: false before it is launched, and once nobody waits for its answer any more. */
  counted: boolean;
  dropped: boolean;
  /** Telemetry only: ends the call's step span as timed out (its late answer, if any, is dropped). */
  timedOut?: (message: string) => void;
}
type Release = () => Promise<void>;

interface Runtime {
  run: RunId;
  st: RunState | undefined;
  /** Host calls in flight in this process, by step. */
  inflight: Map<StepId, Call>;
  results: { call: Call; res: StepResult }[];
  pumping: boolean;
  busy: number;
  idle: (() => void)[];
  error: unknown;
  /** What the run's timer is set to; null: not known (set it again). */
  timerAt: number | undefined | null;
  limiterAt: number | undefined;
  watchers: Set<() => void>;
  /** Just replayed from the store: the index row and the job cancels may not have landed before a crash. */
  cold: boolean;
  indexStale: boolean;
  /** Telemetry only: when each step the limiter refused was first refused (engine clock). */
  limited: Map<StepId, number> | undefined;
}

interface Ctx {
  rt: Runtime;
  st: RunState;
  now: number;
  out: JournalEntry[];
  calls: Call[];
  closers: Step[];
  shared: Map<string, Json>;
  cancels: { run: RunId; step: StepId; job: string; key: string }[];
  acquired: Release[];
  refused: Set<string> | undefined;
  finished: Set<string> | undefined;
  progress: boolean;
  dueNow: boolean;
  /** Telemetry only: the activation span's context, the parent of its append and of the host calls it starts. */
  trace: TraceContext | undefined;
  /** Telemetry only: metrics decided in this transaction, reported once its append is durable. */
  notes: [name: string, value: number, attrs: TelemetryAttrs, histogram: boolean][] | undefined;
}

interface Resolved {
  input: Record<string, Json> | undefined;
  blocked: boolean;
  error: string | undefined;
}

export function createEngine(opts: EngineOptions & CoreOptions): Engine {
  const { store, timer, lock, clock, host, ids, limiter, onAppend } = opts;
  const tel: Telemetry | undefined = opts.telemetry;
  const maxCached = opts.maxCachedRuns ?? 256;
  const maxEntries = opts.maxJournalEntries ?? MAX_JOURNAL_ENTRIES;
  const maxItemsBytes = opts.maxItemsBytes ?? MAX_ITEMS_BYTES;
  const nodeTypes = (name: string) => host.nodeType(name);
  const runtimes = new Map<RunId, Runtime>();
  const blobs = new Map<string, Json>();

  /**
   * One transaction per run at a time in this engine, whatever the Lock does: the state in memory is shared by
   * every call here. The Lock handed in then keeps other processes out.
   */
  const queues = new Map<RunId, Promise<unknown>>();
  function exclusive<T>(run: RunId, fn: () => Promise<T>): Promise<T> {
    const go = (): Promise<T> => lock.withRun(run, fn);
    const tail = queues.get(run);
    const result = tail ? tail.then(go, go) : go();
    const settled = result.then(nothing, nothing);
    queues.set(run, settled);
    void settled.then(() => {
      if (queues.get(run) === settled) queues.delete(run);
    });
    return result;
  }

  // ---------- runtimes ----------

  function runtime(run: RunId): Runtime {
    let rt = runtimes.get(run);
    if (!rt) {
      rt = { run, st: undefined, inflight: new Map(), results: [], pumping: false, busy: 0, idle: [], error: undefined, timerAt: null, limiterAt: undefined, watchers: new Set(), cold: false, indexStale: false, limited: undefined };
      runtimes.set(run, rt);
      if (runtimes.size > maxCached) {
        for (const [id, old] of runtimes) {
          if (runtimes.size <= maxCached) break;
          if (old !== rt && old.busy === 0 && old.watchers.size === 0 && old.error === undefined) runtimes.delete(id);
        }
      }
    }
    return rt;
  }

  function release(rt: Runtime): void {
    if (--rt.busy === 0 && rt.idle.length) {
      const waiters = rt.idle;
      rt.idle = [];
      for (const w of waiters) w();
    }
  }

  /** Nobody waits for this call's answer any more (its attempt timed out, or the run ended). */
  function drop(rt: Runtime, call: Call): void {
    call.dropped = true;
    if (call.counted) {
      call.counted = false;
      release(rt);
    }
  }

  async function settledOne(rt: Runtime): Promise<void> {
    while (rt.busy > 0) await new Promise<void>((resolve) => rt.idle.push(resolve));
    if (rt.error !== undefined) {
      const err = rt.error;
      rt.error = undefined;
      throw err;
    }
  }

  // ---------- blobs ----------

  const needsBlob = (v: Json): boolean => jsonOver(v, STORE_INLINE_LIMIT) || isBlobRef(v);

  async function putJson(v: Json): Promise<BlobRef> {
    const ref = await store.putBlob(utf8(JSON.stringify(v)));
    remember(ref.blob, v);
    return ref;
  }
  function remember(id: string, v: Json): void {
    if (blobs.size >= 64) blobs.delete(blobs.keys().next().value!);
    blobs.set(id, v);
  }
  async function getJson(ref: BlobRef): Promise<Json> {
    let v = blobs.get(ref.blob);
    if (v === undefined) {
      v = JSON.parse(fromUtf8(await store.getBlob(ref))) as Json;
      remember(ref.blob, v);
    }
    return v;
  }
  /** Values the state left in the journal that were written or read lately, by "run/seq": saves reading them back. */
  const lately = new Map<string, Record<string, Json>>();
  function keepLately(run: RunId, seq: number, v: Record<string, Json>): void {
    if (lately.size >= 256) lately.delete(lately.keys().next().value!);
    lately.set(`${run}/${seq}`, v);
  }
  async function record(run: RunId, v: Stored | undefined): Promise<Record<string, Json>> {
    if (v === undefined) return NO_INPUT;
    if (v instanceof InJournal) {
      const had = lately.get(`${run}/${v.seq}`);
      if (had) return had;
      const e = (await store.read(run, v.seq - 1, 1))[0] as (JournalEntry & { input?: Stored; outputs?: Stored }) | undefined;
      const got = e?.seq === v.seq ? e[v.field] : undefined;
      if (got === undefined || got instanceof InJournal) throw new EngineError("invalid", `run ${run}: entry ${v.seq} has no ${v.field}`);
      const value = isBlobRef(got) ? ((await getJson(got)) as Record<string, Json>) : got;
      keepLately(run, v.seq, value);
      return value;
    }
    return isBlobRef(v) ? ((await getJson(v)) as Record<string, Json>) : v;
  }

  // ---------- loading ----------

  /** Apply the journal after `after` to `st`, a page at a time: a long journal is never held whole. */
  async function applyFrom(run: RunId, st: RunState | undefined, after: number, last: number): Promise<RunState | undefined> {
    let seq = after;
    while (seq < last) {
      const page = await store.read(run, seq, 2000);
      if (!page.length) break;
      for (let i = 0; i < page.length; i++) st = apply(st, page[i]!, nodeTypes);
      seq = page[page.length - 1]!.seq;
    }
    return st;
  }

  /** The run's state, up to the journal's last entry. `fresh`: check the store even when we have it in memory. */
  async function load(rt: Runtime, fresh: boolean): Promise<RunState | undefined> {
    if (rt.st && !fresh) return rt.st;
    const last = await store.lastSeq(rt.run);
    if (rt.st) {
      if (rt.st.seq === last) return rt.st;
      if (rt.st.seq < last) {
        try {
          await applyFrom(rt.run, rt.st, rt.st.seq, last);
          rt.timerAt = null;
          return rt.st;
        } catch {
          // fall through to a full replay
        }
      }
      rt.st = undefined;
    }
    if (last === 0) return undefined;
    const st = await applyFrom(rt.run, undefined, 0, last);
    rt.st = st;
    rt.timerAt = null;
    const row = await store.getIndex(rt.run);
    rt.cold = true;
    rt.indexStale = !!st && (!row || row.status !== runStatus(st) || row.steps !== st.stepsDone || row.updatedAt !== st.updatedAt || row.workflow !== st.workflow);
    return st;
  }

  async function* journalPages(run: RunId): AsyncIterable<string> {
    const last = await store.lastSeq(run);
    if (last === 0) throw new EngineError("not_found", `no run ${run}`);
    yield JSON.stringify({ format: JOURNAL_FORMAT, run }) + "\n";
    for (let seq = 0; seq < last; ) {
      const page = await store.read(run, seq, 2000);
      if (!page.length) break;
      seq = page[page.length - 1]!.seq;
      yield page.map((e) => entryLine(e) + "\n").join("");
    }
  }

  // ---------- transactions ----------

  function newCtx(rt: Runtime, st: RunState): Ctx {
    return { rt, st, now: clock.now(), out: [], calls: [], closers: [], shared: new Map(), cancels: [], acquired: [], refused: undefined, finished: undefined, progress: false, dueNow: false, trace: undefined, notes: undefined };
  }

  function emit(ctx: Ctx, e: JournalEntry): void {
    apply(ctx.st, e, nodeTypes);
    ctx.out.push(e);
    // What the state leaves in the journal is likely read next (the following step's input): keep it at hand.
    if (e.type === "step_done") {
      if (staysInJournal(e.outputs)) keepLately(ctx.st.run, e.seq, e.outputs as Record<string, Json>);
    } else if (e.type === "step_started" && staysInJournal(e.input)) keepLately(ctx.st.run, e.seq, e.input as Record<string, Json>);
  }

  /** Write what the transaction decided. Throws ConflictError (state untouched in the store) or returns a later error. */
  async function commit(ctx: Ctx): Promise<unknown> {
    const { rt, st } = ctx;
    if (ctx.out.length) {
      if (tel) await appendTraced(tel, ctx);
      else await store.append(rt.run, ctx.out, ctx.out[0]!.seq - 1);
    }
    if (tel && tel.metrics !== false && ctx.notes) for (const [name, value, attrs, histogram] of ctx.notes) histogram ? tel.record(name, value, attrs) : tel.count(name, value, attrs);
    let failure: unknown;
    try {
      if (ctx.out.length || rt.indexStale) {
        await store.putIndex(indexRowOf(st));
        rt.indexStale = false;
        for (const [field, value] of ctx.shared) await store.setSharedState(st.scope, st.workflow, field, value);
      }
      let at = nextWake(st);
      if (rt.limiterAt !== undefined && !st.ended && (at === undefined || rt.limiterAt < at)) at = rt.limiterAt;
      if (at !== rt.timerAt) {
        if (at === undefined) await timer.clear(rt.run);
        else await timer.wakeAt(rt.run, at);
        rt.timerAt = at;
      }
    } catch (err) {
      failure = err;
      rt.timerAt = null;
    }
    if (ctx.out.length) {
      if (onAppend) {
        try {
          onAppend(rt.run, ctx.out);
        } catch (err) {
          failure ??= err;
        }
      }
      for (const w of rt.watchers) w();
    }
    return failure;
  }

  /**
   * The journal's cap: a run whose journal has reached it fails here, at the end of the transaction that reached
   * it, with code "journal_full" (and a reason that starts with it). So a journal ends at most one transaction (and the run's ending) past the
   * cap. Host calls this transaction decided on aren't made: the run is over.
   */
  async function capJournal(ctx: Ctx): Promise<void> {
    const { rt, st } = ctx;
    if (st.ended || st.seq < maxEntries || !ctx.out.length) return;
    for (const c of ctx.calls) if (rt.inflight.get(c.step) === c) rt.inflight.delete(c.step);
    for (const r of ctx.acquired) await r().catch(() => {});
    ctx.calls.length = 0;
    ctx.acquired.length = 0;
    endRun(ctx, "failed", `journal_full: the run's journal has ${st.seq} entries; the most is ${maxEntries}. Split the work over more runs.`, "journal_full");
  }

  /** The append, in its span; once it is durable, the metrics the transaction decided. */
  async function appendTraced(tel: Telemetry, ctx: Ctx): Promise<void> {
    const { rt, st, out } = ctx;
    const metrics = tel.metrics !== false;
    const t0 = metrics ? hrNow() : 0;
    try {
      await tel.span(SPAN_APPEND, { [ATTR.run]: rt.run, [ATTR.entries]: out.length }, ctx.trace, () => store.append(rt.run, out, out[0]!.seq - 1));
    } finally {
      if (metrics) tel.record("graph.journal.append.duration", hrNow() - t0);
    }
    if (metrics) countEntries(tel, st, out);
  }

  /** A metric to report if this transaction's append lands (a conflict retries the transaction from scratch). */
  function note(ctx: Ctx, name: string, value: number, attrs: TelemetryAttrs, histogram: boolean): void {
    (ctx.notes ??= []).push([name, value, attrs, histogram]);
  }

  function activationAttrs(st: RunState, kind: string): TelemetryAttrs {
    return runAttrs(st, { [ATTR.activation]: kind });
  }

  async function abandon(ctx: Ctx): Promise<void> {
    const { rt } = ctx;
    if (ctx.out.length) rt.st = undefined;
    for (const c of ctx.calls) if (rt.inflight.get(c.step) === c) rt.inflight.delete(c.step);
    for (const r of ctx.acquired) await r().catch(() => {});
  }

  /**
   * One transaction: the lock, the state, `fn` (which emits entries), the walk, one append. Host calls it decided on
   * start after the lock is released.
   */
  async function transact<T>(run: RunId, fresh: boolean, kind: string, fn: (ctx: Ctx | undefined) => Promise<T> | T): Promise<T> {
    const rt = runtime(run);
    rt.busy++;
    try {
      let done: Ctx | undefined;
      let failure: unknown;
      const result = await exclusive(run, async () => {
        for (let attempt = 0; ; attempt++) {
          const st = await load(rt, fresh || attempt > 0);
          if (!st) return fn(undefined);
          const ctx = newCtx(rt, st);
          try {
            let r: T;
            if (tel) {
              // The same steps as below, inside the activation's span (unset, no extra async frame at all).
              // A later activation may come days after the start: its own root, linked to the start's span.
              r = await tel.span(SPAN_ACTIVATION, activationAttrs(st, kind), st.trace ? { link: st.trace } : undefined, async (t) => {
                ctx.trace = t;
                const got = await fn(ctx);
                repairCold(ctx);
                await advance(ctx);
                if (st.seq >= maxEntries) await capJournal(ctx);
                failure = await commit(ctx);
                return got;
              });
            } else {
              r = await fn(ctx);
              repairCold(ctx);
              await advance(ctx);
              if (st.seq >= maxEntries) await capJournal(ctx);
              failure = await commit(ctx);
            }
            done = ctx;
            return r;
          } catch (err) {
            await abandon(ctx);
            if (!(err instanceof ConflictError) || attempt >= 5) throw err;
          }
        }
      });
      if (done) launch(rt, done);
      if (failure !== undefined) throw failure;
      return result;
    } finally {
      release(rt);
    }
  }

  /** Just replayed: an ended run's job cancels are asked again (the first ask may have died with the process). */
  function repairCold(ctx: Ctx): void {
    const { rt, st } = ctx;
    if (!rt.cold) return;
    rt.cold = false;
    if (st.ended) for (const c of st.jobCancels) ctx.cancels.push({ run: rt.run, step: c.step, job: c.job, key: keyOf(st, c.step) });
  }

  function launch(rt: Runtime, ctx: Ctx): void {
    for (const call of ctx.calls) {
      if (!call.dropped) {
        call.counted = true;
        rt.busy++;
      }
      let p: Promise<StepResult>;
      if (tel) p = runTraced(tel, ctx, call);
      else {
        try {
          p = Promise.resolve(host.runStep(call.req));
        } catch (err) {
          p = Promise.reject(err);
        }
      }
      p.then(
        (res) => res,
        (err): StepResult => ({ failed: { message: err instanceof Error ? err.message : String(err), retryable: true } }),
      ).then((res) => {
        rt.results.push({ call, res });
        pump(rt);
        if (call.counted) {
          call.counted = false;
          release(rt);
        }
      });
    }
    if (ctx.cancels.length && host.cancelJob) {
      for (const c of ctx.cancels) {
        rt.busy++;
        let p: Promise<void>;
        try {
          p = Promise.resolve(host.cancelJob(c));
        } catch (err) {
          p = Promise.reject(err);
        }
        p.catch(() => {}).then(() => release(rt));
      }
    }
  }

  /**
   * The host call in a `graph.step` span, whose context the host gets in `req.trace`. The span says how the call came
   * out (graph.step.outcome) and is marked an error for a `failed` answer, an answer of no known shape, or a timeout.
   * A timed-out call's span ends at its deadline; the engine still takes (and drops) the late answer.
   */
  function runTraced(tel: Telemetry, ctx: Ctx, call: Call): Promise<StepResult> {
    const { req } = call;
    const type = req.node.type;
    const attrs: TelemetryAttrs = runAttrs(ctx.st, { [ATTR.step]: req.step, [ATTR.nodeType]: type, [ATTR.attempt]: req.attempt });
    if (req.resume) attrs[ATTR.resume] = "signal" in req.resume ? "signal" : "timeout";
    const metrics = tel.metrics !== false;
    const t0 = metrics ? hrNow() : 0;
    let answer!: Promise<StepResult>;
    const p = tel.span(SPAN_STEP, attrs, ctx.trace, async (t, span): Promise<StepResult | typeof TIMED_OUT> => {
      if (t) req.trace = t;
      let open = true;
      const close = (outcome: string, failure?: string): void => {
        open = false;
        call.timedOut = undefined;
        span.set({ [ATTR.outcome]: outcome });
        if (failure !== undefined) span.fail(failure);
        if (metrics) tel.record("graph.step.duration", hrNow() - t0, { [ATTR.nodeType]: type, [ATTR.outcome]: outcome });
      };
      try {
        answer = Promise.resolve(host.runStep(req));
      } catch (err) {
        answer = Promise.reject(err);
      }
      const late = new Promise<typeof TIMED_OUT>((resolve) => {
        call.timedOut = (message) => {
          if (!open) return;
          close("timeout", message);
          resolve(TIMED_OUT);
        };
      });
      let res: StepResult | typeof TIMED_OUT;
      try {
        res = await Promise.race([answer, late]);
      } catch (err) {
        close("error"); // the host threw: the span records the exception
        throw err;
      }
      if (res === TIMED_OUT) return res;
      const r = res as { done?: unknown; wait?: unknown; failed?: { message?: unknown } } | null | undefined;
      if (r && typeof r === "object" && r.failed) close("failed", typeof r.failed.message === "string" ? r.failed.message : "failed");
      else if (r && typeof r === "object" && "done" in r) close("done");
      else if (r && typeof r === "object" && "wait" in r) close("wait");
      else close("invalid", "an answer of no known shape");
      return res;
    });
    // A timed-out call's span has ended, but the call is still in flight: the engine takes (and drops) its answer.
    return p.then((res) => (res === TIMED_OUT ? answer : res));
  }

  /** Journal the host's answers: all that have arrived go in one transaction, in the order they arrived. */
  function pump(rt: Runtime): void {
    if (rt.pumping) return;
    rt.pumping = true;
    rt.busy++;
    void (async () => {
      try {
        while (rt.results.length) {
          await null; // answers that resolved in the same tick join this batch
          const batch = rt.results;
          rt.results = [];
          for (const { call } of batch) if (call.release) await call.release().catch(() => {});
          try {
            await transact(rt.run, false, "answer", async (ctx) => {
              if (!ctx) return;
              for (const { call, res } of batch) await handleResult(ctx, call, res);
            });
          } finally {
            // Only now are these calls no longer in flight: a wake that ran meanwhile must not call the host again
            // for a step whose answer is already here. If the transaction failed, the next wake calls again.
            for (const { call } of batch) if (rt.inflight.get(call.step) === call) rt.inflight.delete(call.step);
          }
        }
      } catch (err) {
        rt.error ??= err;
      } finally {
        rt.pumping = false;
        if (rt.results.length) pump(rt);
        release(rt);
      }
    })();
  }

  // ---------- the walk ----------

  async function advance(ctx: Ctx): Promise<void> {
    const { st, rt } = ctx;
    if (st.ended) return;
    if (st.plan.error) {
      endRun(ctx, "failed", `the graph can't run any more: ${st.plan.error}`, "graph_invalid");
      return;
    }
    rt.limiterAt = undefined;
    let checkClock = rt.timerAt === null || (rt.timerAt !== undefined && ctx.now >= rt.timerAt);
    for (;;) {
      ctx.progress = false;
      if (checkClock || ctx.dueNow) {
        checkClock = false;
        ctx.dueNow = false;
        await passDeadlines(ctx);
        if (st.ended) return;
      }
      for (const step of st.ready) {
        await startReady(ctx, step);
        if (st.ended) return;
      }
      if (ctx.closers.length) await settle(ctx);
      if (st.ended) return;
      if (!ctx.progress && !ctx.dueNow) break;
    }
    // Running in the journal but not in flight here (a restart, or another process's step): call the host again.
    for (const step of st.timed) {
      if (step.phase === "running" && rt.inflight.get(step.id)?.runSeq !== step.runSeq) pushCall(ctx, step, await record(st.run, step.input), undefined);
    }
    if (st.openSteps.size === 0) endRun(ctx, "done", undefined);
  }

  async function passDeadlines(ctx: Ctx): Promise<void> {
    const { st, now } = ctx;
    for (const step of st.timed) {
      if (step.phase === "retry") {
        if (step.retryAt! <= now) await startAttempt(ctx, step);
      } else if (step.phase === "running") {
        if (step.startedAt + step.plan.timeoutMs <= now) {
          const late = ctx.rt.inflight.get(step.id);
          if (late && late.runSeq === step.runSeq) {
            ctx.rt.inflight.delete(step.id);
            drop(ctx.rt, late);
            late.timedOut?.(`timed out after ${step.plan.timeoutText}`);
            if (tel) note(ctx, "graph.step.timeouts", 1, { [ATTR.nodeType]: step.plan.type.name, [ATTR.timeout]: "attempt" }, false);
            await failAttempt(ctx, step, `timed out after ${step.plan.timeoutText}`, true, false, "timed_out");
          } else {
            // Nobody here is waiting for this call: it was lost with its process (a crash, a deploy). That is not
            // the step's failure. It runs again (same key), a few times more than its retries allow at most.
            const used = step.attempt - step.budgetBase;
            if (used < (step.plan.retry?.max ?? 1) + INTERRUPTED_EXTRA) {
              ctx.progress = true;
              ctx.dueNow = true;
              emit(ctx, { seq: st.seq + 1, at: now, type: "step_failed", step: step.id, attempt: step.attempt, message: INTERRUPTED, then: { retryAt: now } });
            } else {
              if (tel) note(ctx, "graph.step.timeouts", 1, { [ATTR.nodeType]: step.plan.type.name, [ATTR.timeout]: "attempt" }, false);
              await failAttempt(ctx, step, `timed out after ${step.plan.timeoutText}`, false, false, "timed_out");
            }
          }
        }
      } else if (step.deadline != null && step.deadline <= now) {
        ctx.progress = true;
        if (step.phase === "asking") {
          emit(ctx, { seq: st.seq + 1, at: now, type: "step_timed_out", step: step.id, port: null, next: EMPTY });
          failFinal(ctx, step, step.error ?? "no answer");
        } else if (step.wait?.on === "time") {
          await closeDone(ctx, step, {}, "then");
        } else if (step.plan.flow === "wait") {
          if (targets(step.plan, "timeout").length) {
            emit(ctx, { seq: st.seq + 1, at: now, type: "step_timed_out", step: step.id, port: "timeout", next: nextOf(st, step, "timeout") });
            ctx.closers.push(step);
          } else {
            emit(ctx, { seq: st.seq + 1, at: now, type: "step_timed_out", step: step.id, port: null, next: EMPTY });
            failFinal(ctx, step, `timed out waiting on ${step.wait?.on ?? "event"}`, step.attempt, "timed_out");
          }
        } else {
          // A host step: it runs again with resume {timedOut}, and its answer closes it.
          emit(ctx, { seq: st.seq + 1, at: now, type: "step_timed_out", step: step.id, port: null, next: EMPTY });
          pushCall(ctx, step, await record(st.run, step.input), undefined);
        }
      }
      if (st.ended) return;
    }
  }

  async function startReady(ctx: Ctx, step: Step): Promise<void> {
    const { st } = ctx;
    const plan = step.plan;
    if (plan.flow && step.iter) return; // an iteration is started by its For each, never from the ready list
    const collectResult = plan.flow === "collect" && depthOf(step.scope) < plan.chain.length;
    let input: Record<string, Json>;
    if (collectResult || plan.flow === "join" || plan.flow === "parallel") input = NO_INPUT;
    else {
      const r = await resolveInput(ctx, plan, step.scope);
      if (r.blocked) return;
      if (r.error !== undefined) {
        ctx.progress = true;
        failFinal(ctx, step, r.error, 0);
        return;
      }
      input = r.input!;
    }
    let slot: Release | undefined;
    if (!plan.flow) {
      const asked = acquire(ctx, plan, step.id);
      const got = asked === true ? true : await asked;
      if (!got) return;
      slot = got === true ? undefined : got;
    }
    ctx.progress = true;
    const stored: Stored = needsBlob(input) ? await putJson(input) : input;
    emit(ctx, { seq: st.seq + 1, at: ctx.now, type: "step_started", step: step.id, node: plan.id, input: stored, key: stepKey(st.run, step), attempt: step.attempt + 1 });
    if (!plan.flow) pushCall(ctx, step, input, slot);
    else await runFlow(ctx, step, input, collectResult);
  }

  /** A new attempt of a step that has run before: same key, same input. */
  async function startAttempt(ctx: Ctx, step: Step): Promise<boolean> {
    const { st } = ctx;
    const input = await record(st.run, step.input);
    const got = await acquire(ctx, step.plan, step.id);
    if (!got) return false;
    ctx.progress = true;
    // The same input again: a blob stays a blob, a value the state left in the journal is written out again.
    const stored = step.input === undefined || step.input instanceof InJournal ? input : step.input;
    emit(ctx, { seq: st.seq + 1, at: ctx.now, type: "step_started", step: step.id, node: step.plan.id, input: stored, key: stepKey(st.run, step), attempt: step.attempt + 1 });
    pushCall(ctx, step, input, got === true ? undefined : got);
    return true;
  }

  function acquire(ctx: Ctx, plan: NodePlan, id: StepId): Promise<Release | boolean> | true {
    if (!limiter) return true;
    return tel ? acquireNoted(ctx, limiter, plan, id) : acquireSlot(ctx, limiter, plan);
  }
  /** With telemetry: how long the step waited for its slot (from its first refusal, engine clock), and refusals. */
  async function acquireNoted(ctx: Ctx, limiter: Limiter, plan: NodePlan, id: StepId): Promise<Release | boolean> {
    const got = await acquireSlot(ctx, limiter, plan);
    const { rt, now } = ctx;
    const attrs = { [ATTR.nodeType]: plan.type.name };
    if (got === false) {
      note(ctx, "graph.limiter.refused", 1, attrs, false);
      if (!(rt.limited ??= new Map()).has(id)) rt.limited.set(id, now);
    } else {
      const since = rt.limited?.get(id);
      if (since !== undefined) rt.limited!.delete(id);
      note(ctx, "graph.limiter.wait", since === undefined ? 0 : now - since, attrs, true);
    }
    return got;
  }
  async function acquireSlot(ctx: Ctx, limiter: Limiter, plan: NodePlan): Promise<Release | boolean> {
    const type = plan.type.name;
    if (ctx.refused?.has(type)) return false;
    const r = await limiter.acquire(ctx.st.scope, type);
    if (r.ok) {
      ctx.acquired.push(r.release);
      return r.release;
    }
    (ctx.refused ??= new Set()).add(type);
    const rt = ctx.rt;
    if (rt.limiterAt === undefined || r.retryAt < rt.limiterAt) rt.limiterAt = r.retryAt;
    return false;
  }

  function pushCall(ctx: Ctx, step: Step, input: Record<string, Json>, slot: Release | undefined): void {
    const { st, rt } = ctx;
    const req: StepRequest = {
      run: st.run,
      step: step.id,
      node: step.plan.node,
      input,
      key: stepKey(st.run, step),
      attempt: step.attempt,
      deadline: step.startedAt + step.plan.timeoutMs,
      scope: st.scope,
    };
    if (st.actor !== undefined) req.actor = st.actor;
    if (step.resume) req.resume = step.resume;
    const call: Call = { step: step.id, runSeq: step.runSeq, req, release: slot, counted: false, dropped: false };
    rt.inflight.set(step.id, call);
    ctx.calls.push(call);
  }

  // ---------- data inputs ----------

  async function resolveInput(ctx: Ctx, plan: NodePlan, scope: string): Promise<Resolved> {
    const out: Resolved = { input: undefined, blocked: false, error: undefined };
    // A port is any name, so the input is written with setOwn (one called __proto__ keeps its value, as JSON.parse
    // keeps it when the entry is read back) and read with own (a template's {{constructor}}, or a required port of
    // that name, reads only what was given). A plain object: Workers RPC refuses one with no prototype.
    const input: Record<string, Json> = {};
    const values = plan.node.values;
    let templates: string[] | undefined;
    if (values) {
      for (const k of Object.keys(values)) {
        const v = values[k]!;
        setOwn(input, k, v);
        if (hasTemplate(v)) (templates ??= []).push(k);
      }
    }
    for (const [port, wires] of plan.dataIn) {
      let found = false;
      for (const w of wires) {
        const r = await readWire(ctx, w, scope);
        if (r === NONE) continue;
        found = true;
        if (r === BLOCKED) out.blocked = true;
        else if (r === FAILED) out.error ??= `input ${port}: ${readError}`;
        else setOwn(input, port, readValue);
        break;
      }
      if (!found) {
        for (const w of wires) {
          if (w.hasDefault) {
            setOwn(input, port, w.default!);
            break;
          }
        }
      }
    }
    if (out.blocked || out.error !== undefined) return out;
    if (templates) {
      for (const k of templates) {
        if (own(input, k) !== values![k]) continue; // a wire gave this port its value
        setOwn(input, k, fill(values![k]!, input, k));
      }
    }
    for (const r of plan.required) {
      const v = own(input, r);
      if (v === undefined || v === null) {
        out.error = `missing input ${r}`;
        return out;
      }
    }
    out.input = input;
    return out;
  }

  const NONE = 0, HAS = 1, BLOCKED = 2, FAILED = 3;
  let readValue: Json = null;
  let readError = "";

  async function readWire(ctx: Ctx, w: DataWire, scope: string): Promise<number> {
    const { st } = ctx;
    if (w.kind === "state") {
      const v = st.fields.get(w.port);
      readValue = v === undefined ? st.plan.fields.get(w.port)!.default : isBlobRef(v) ? await getJson(v) : v;
      return HAS;
    }
    if (w.depth < 0) return NONE;
    const src = w.src!;
    let id: string;
    if (w.kind === "iter") id = scopeAt(scope, w.depth);
    else if (w.depth === 0) id = src.id;
    else id = scopeAt(scope, w.depth) + "." + src.id;
    let step = st.steps.get(id);
    if (src.kind === "value") {
      if (!step) {
        await pull(ctx, id, src);
        step = st.steps.get(id);
        if (!step) return BLOCKED;
      }
      if (step.open) return BLOCKED;
      if (step.phase === "failed") {
        readError = `${id} failed: ${step.error ?? ""}`;
        return FAILED;
      }
    }
    if (!step || step.outputs === undefined || step.open) return NONE;
    const outputs = await record(st.run, step.outputs);
    if (!isObject(outputs) || !Object.prototype.hasOwnProperty.call(outputs, w.port)) return NONE;
    readValue = outputs[w.port]!;
    return HAS;
  }

  /** Start a value node's step because a reader needs it. */
  async function pull(ctx: Ctx, id: StepId, plan: NodePlan): Promise<void> {
    const { st } = ctx;
    const r = await resolveInput(ctx, plan, scopeOf(id));
    if (r.blocked) return;
    if (r.error !== undefined) {
      ctx.progress = true;
      emit(ctx, { seq: st.seq + 1, at: ctx.now, type: "step_failed", step: id, attempt: 0, message: r.error, then: { port: "failed", next: EMPTY } });
      return;
    }
    const got = await acquire(ctx, plan, id);
    if (!got) return;
    ctx.progress = true;
    const input = r.input!;
    const stored: Stored = needsBlob(input) ? await putJson(input) : input;
    const resets = st.resetCounts.get(id);
    emit(ctx, { seq: st.seq + 1, at: ctx.now, type: "step_started", step: id, node: plan.id, input: stored, key: resets ? `${st.run}/${id}#${resets}` : `${st.run}/${id}`, attempt: (st.attempts.get(id) ?? 0) + 1 });
    pushCall(ctx, st.steps.get(id)!, input, got === true ? undefined : got);
  }

  // ---------- closing a step ----------

  /** The steps a close through `port` makes ready. Joins are left out: they start when their time comes (settle). */
  function nextOf(st: RunState, step: Step, port: string): StepId[] {
    const ts = targets(step.plan, port);
    if (!ts.length) return EMPTY;
    const prefix = targetScope(step);
    let next: StepId[] | undefined;
    for (const t of ts) {
      if (t.node.flow === "join") continue;
      const id = prefix === "" ? t.node.id : prefix + "." + t.node.id;
      if (st.steps.has(id) || next?.includes(id)) continue;
      (next ??= []).push(id);
    }
    return next ?? EMPTY;
  }

  /** Close a step as done. Nothing to wait for unless a value is big enough to be a blob. */
  function closeDone(ctx: Ctx, step: Step, outputs: Record<string, Json>, port: string, next?: StepId[]): Promise<void> | undefined {
    if (needsBlob(outputs)) return closeDoneStored(ctx, step, outputs, undefined, port, next);
    const sets = step.plan.stateSets;
    if (sets.length && port !== "") {
      for (const s of sets) {
        if (Object.prototype.hasOwnProperty.call(outputs, s.port) && needsBlob(outputs[s.port]!)) return closeDoneStored(ctx, step, outputs, outputs, port, next);
      }
    }
    const { st } = ctx;
    emit(ctx, { seq: st.seq + 1, at: ctx.now, type: "step_done", step: step.id, outputs, port, next: next ?? nextOf(st, step, port) });
    ctx.closers.push(step);
    ctx.progress = true;
    if (sets.length && port !== "") {
      for (const s of sets) {
        if (!Object.prototype.hasOwnProperty.call(outputs, s.port)) continue;
        const value = outputs[s.port]!;
        emit(ctx, { seq: st.seq + 1, at: ctx.now, type: "state_set", field: s.field, value });
        if (s.shared) ctx.shared.set(s.field, value);
      }
    }
    return undefined;
  }

  async function closeDoneStored(ctx: Ctx, step: Step, outputs: Record<string, Json>, inline: Record<string, Json> | BlobRef | undefined, port: string, next?: StepId[]): Promise<void> {
    const { st } = ctx;
    const stored = inline ?? (await putJson(outputs));
    emit(ctx, { seq: st.seq + 1, at: ctx.now, type: "step_done", step: step.id, outputs: stored, port, next: next ?? nextOf(st, step, port) });
    ctx.closers.push(step);
    ctx.progress = true;
    const sets = step.plan.stateSets;
    if (sets.length && port !== "") {
      for (const s of sets) {
        if (!Object.prototype.hasOwnProperty.call(outputs, s.port)) continue;
        const value = outputs[s.port]!;
        emit(ctx, { seq: st.seq + 1, at: ctx.now, type: "state_set", field: s.field, value: needsBlob(value) ? await putJson(value) : value });
        if (s.shared) ctx.shared.set(s.field, value);
      }
    }
  }

  async function failAttempt(ctx: Ctx, step: Step, message: string, retryable: boolean, unknownOutcome: boolean, code: string = "step_failed"): Promise<void> {
    const { st, now } = ctx;
    ctx.progress = true;
    if (unknownOutcome) {
      emit(ctx, { seq: st.seq + 1, at: now, type: "step_failed", step: step.id, attempt: step.attempt, message, then: { ask: true } });
      const wait: WaitSpec = { on: "answer", match: { name: "answer", where: { step: step.id } }, timeout: ASK_TIMEOUT };
      emit(ctx, { seq: st.seq + 1, at: now, type: "step_waiting", step: step.id, wait, deadline: now + ASK_MS });
      await offerPending(ctx, step);
      return;
    }
    const retry = step.plan.retry;
    const used = step.attempt - step.budgetBase;
    if (retryable && retry && used < retry.max) {
      const retryAt = now + Math.round(Math.min(retry.initial * Math.pow(retry.backoff, used - 1), retry.maxInterval));
      emit(ctx, { seq: st.seq + 1, at: now, type: "step_failed", step: step.id, attempt: step.attempt, message, then: { retryAt } });
      if (retryAt <= now) ctx.dueNow = true;
      return;
    }
    failFinal(ctx, step, message, step.attempt, code);
  }

  /**
   * Failed for good: the `failed` port if it is wired, nothing more for a side step or a value, else the run fails,
   * with `code` as the run_ended's code.
   */
  function failFinal(ctx: Ctx, step: Step, message: string, attempt: number = step.attempt, code: string = "step_failed"): void {
    const { st, now } = ctx;
    ctx.progress = true;
    if (targets(step.plan, "failed").length) {
      emit(ctx, { seq: st.seq + 1, at: now, type: "step_failed", step: step.id, attempt, message, then: { port: "failed", next: nextOf(st, step, "failed") } });
      ctx.closers.push(step);
    } else if (step.side !== undefined || step.pulled) {
      emit(ctx, { seq: st.seq + 1, at: now, type: "step_failed", step: step.id, attempt, message, then: { port: "failed", next: EMPTY } });
      ctx.closers.push(step);
    } else {
      emit(ctx, { seq: st.seq + 1, at: now, type: "step_failed", step: step.id, attempt, message, then: { runFails: true } });
      endRun(ctx, "failed", `${step.id}: ${message}`, code);
    }
  }

  function endRun(ctx: Ctx, status: "done" | "failed" | "cancelled", reason: string | undefined, code?: string): void {
    const { st, now } = ctx;
    for (const step of st.waiting) {
      const job = step.wait?.job;
      if (typeof job !== "string") continue;
      emit(ctx, { seq: st.seq + 1, at: now, type: "job_cancel_requested", step: step.id, job });
      ctx.cancels.push({ run: st.run, step: step.id, job, key: stepKey(st.run, step) });
    }
    const e: JournalEntry = { seq: st.seq + 1, at: now, type: "run_ended", status };
    if (code !== undefined) e.code = code;
    if (reason !== undefined) e.reason = reason;
    if (status === "done" && st.plan.fields.size) {
      const outputs: Record<string, Json> = {};
      for (const [name, f] of st.plan.fields) setOwn(outputs, name, (st.fields.get(name) as Json | undefined) ?? f.default);
      e.outputs = outputs;
    }
    emit(ctx, e);
    ctx.progress = true;
    // Answers still on their way are dropped when they come; nothing waits for them.
    for (const call of ctx.rt.inflight.values()) drop(ctx.rt, call);
    ctx.rt.inflight.clear();
    ctx.rt.limited = undefined;
  }

  // ---------- Joins and For each: what a close may set off ----------

  async function settle(ctx: Ctx): Promise<void> {
    const { st } = ctx;
    for (let at = 0; ; ) {
      if (st.joins.size && ctx.closers.length > at) {
        for (const [jid, rec] of st.joins) {
          const plan = st.plan.nodes.get(jid.slice(jid.lastIndexOf(".") + 1))!;
          if (rec.ports.length && (plan.joinAny || joinReady(st, plan, scopeOf(jid)))) await startJoin(ctx, jid, plan);
        }
      }
      if (at >= ctx.closers.length) break;
      const until = ctx.closers.length;
      for (; at < until; at++) {
        const up = walkUp(ctx, ctx.closers[at]!);
        if (up) await up;
        if (st.ended) return;
      }
    }
    ctx.closers.length = 0;
  }

  function joinReady(st: RunState, plan: NodePlan, place: string): boolean {
    const up = plan.upstream!;
    for (const s of st.openSteps) if (up.has(s.plan.id) && countsIn(s, place)) return false;
    return true;
  }

  async function startJoin(ctx: Ctx, jid: StepId, plan: NodePlan): Promise<void> {
    const { st } = ctx;
    const resets = st.resetCounts.get(jid);
    emit(ctx, { seq: st.seq + 1, at: ctx.now, type: "step_started", step: jid, node: plan.id, input: NO_INPUT, key: resets ? `${st.run}/${jid}#${resets}` : `${st.run}/${jid}`, attempt: (st.attempts.get(jid) ?? 0) + 1 });
    const step = st.steps.get(jid)!;
    await closeDone(ctx, step, { arrived: step.arrived ?? [] }, "then");
  }

  /** `closer` just closed: did that finish its iteration? Then start the next one, or finish the For each. */
  function walkUp(ctx: Ctx, closer: Step): Promise<void> | undefined {
    if (closer.pulled) return undefined;
    const { st } = ctx;
    const scope = closer.iter ? closer.id : closer.scope;
    if (scope === "") return undefined;
    if (closer.side !== undefined && scope.length <= closer.side.length) return undefined;
    if (st.openMain.has(scope) || ctx.finished?.has(scope)) return undefined;
    const inst = scope.slice(0, scope.lastIndexOf("["));
    const fe = st.steps.get(inst);
    if (!fe || fe.phase !== "running") return undefined;
    (ctx.finished ??= new Set()).add(scope);
    return iterationDone(ctx, fe, inst);
  }

  async function iterationDone(ctx: Ctx, fe: Step, inst: string): Promise<void> {
    const { st } = ctx;
    const items = fe.items ?? (await itemsOf(st.run, fe));
    if (fe.iterStarted < items.length) await startIteration(ctx, fe, fe.iterStarted, items);
    else if (!st.openMain.has(inst)) await finishForEach(ctx, fe, items.length);
  }

  async function itemsOf(run: RunId, fe: Step): Promise<Json[]> {
    if (!fe.items) {
      const items = (await record(run, fe.input)).items;
      fe.items = Array.isArray(items) ? items : [];
    }
    return fe.items;
  }

  /**
   * How many items a For each has, started or not, for the run's view; undefined when its items aren't a list. The
   * list itself isn't kept for this (a finished loop's can be big): only the count, read from its input once.
   */
  async function itemCountOf(run: RunId, fe: Step): Promise<number | undefined> {
    if (fe.items) return fe.items.length;
    if (fe.itemCount === undefined) {
      const items = (await record(run, fe.input)).items;
      fe.itemCount = Array.isArray(items) ? items.length : -1;
    }
    return fe.itemCount < 0 ? undefined : fe.itemCount;
  }

  async function startIteration(ctx: Ctx, fe: Step, i: number, items: Json[]): Promise<void> {
    const { st } = ctx;
    const id = `${fe.id}[${i}]`;
    const resets = st.resetCounts.get(id);
    emit(ctx, { seq: st.seq + 1, at: ctx.now, type: "step_started", step: id, node: fe.plan.id, input: { index: i }, key: resets ? `${st.run}/${id}#${resets}` : `${st.run}/${id}`, attempt: 1 });
    await closeDone(ctx, st.steps.get(id)!, { item: items[i] ?? null, index: i }, "each");
  }

  async function finishForEach(ctx: Ctx, fe: Step, count: number): Promise<void> {
    const { st } = ctx;
    const next: StepId[] = [];
    for (const c of fe.plan.collects) {
      const id = fe.scope === "" ? c.id : fe.scope + "." + c.id;
      if (!st.steps.has(id)) next.push(id);
    }
    for (const id of nextOf(st, fe, "done")) if (!next.includes(id)) next.push(id);
    await closeDone(ctx, fe, { count }, "done", next);
  }

  // ---------- flow nodes ----------

  async function runFlow(ctx: Ctx, step: Step, input: Record<string, Json>, collectResult: boolean): Promise<void> {
    const { st, now } = ctx;
    const plan = step.plan;
    switch (plan.flow) {
      case "router": {
        const value = input.value;
        let port = "else";
        for (const r of plan.routes!) {
          if (routeMatches(value, r.when)) {
            port = r.port;
            break;
          }
        }
        await closeDone(ctx, step, { value: value ?? null, route: port }, port);
        return;
      }
      case "parallel":
        await closeDone(ctx, step, {}, "*");
        return;
      case "join":
        await closeDone(ctx, step, { arrived: step.arrived ?? [] }, "then");
        return;
      case "for_each": {
        const items = input.items;
        if (!Array.isArray(items)) return failFinal(ctx, step, "items is not a list");
        if (items.length > MAX_ITEMS) return failFinal(ctx, step, `items has ${items.length} entries; the most is ${MAX_ITEMS}`, step.attempt, "too_many_items");
        // The list is held while the For each runs, so its size is capped: big items go as references.
        if (jsonOver(items, maxItemsBytes)) {
          return failFinal(ctx, step, `items_too_big: items is over ${sizeText(maxItemsBytes)}; a For each holds its whole list while it runs. Pass references (ids, keys or URLs) as the items and load each one in the step that uses it.`, step.attempt, "items_too_big");
        }
        step.items = items;
        if (items.length === 0) return finishForEach(ctx, step, 0);
        const first = Math.min(plan.concurrency, items.length);
        for (let i = 0; i < first; i++) await startIteration(ctx, step, i, items);
        return;
      }
      case "collect": {
        if (!collectResult) {
          await closeDone(ctx, step, { value: input.value ?? null }, "");
          return;
        }
        const inst = step.scope === "" ? plan.chain[plan.chain.length - 1]! : step.scope + "." + plan.chain[plan.chain.length - 1]!;
        const n = st.steps.get(inst)?.iterStarted ?? 0;
        const list: Json[] = [];
        for (let i = 0; i < n; i++) {
          const a = st.steps.get(`${inst}[${i}].${plan.id}`);
          if (a?.phase === "done" && a.outputs !== undefined) list.push((await record(st.run, a.outputs)).value ?? null);
        }
        await closeDone(ctx, step, { list, count: list.length }, "then");
        return;
      }
      case "wait": {
        let wait: WaitSpec;
        let deadline: number;
        if (typeof input.event === "string") {
          const ms = parseDuration(input.timeout);
          if (ms === undefined) return failFinal(ctx, step, "a wait on an event needs a timeout");
          const match: WaitSpec["match"] = { name: input.event };
          if (isObject(input.where)) match.where = input.where;
          wait = { on: "event", match, timeout: input.timeout as string };
          deadline = now + Math.min(ms, MAX_WAIT_MS);
        } else {
          let until: number | undefined;
          if (typeof input.until === "number") until = input.until;
          else if (typeof input.until === "string") until = Date.parse(input.until);
          else {
            const ms = parseDuration(input.duration);
            if (ms !== undefined) until = now + ms;
          }
          if (until === undefined || !Number.isFinite(until)) return failFinal(ctx, step, "a wait needs a duration, an until or an event");
          until = Math.min(until, now + MAX_WAIT_MS);
          wait = { on: "time", until };
          deadline = until;
        }
        emit(ctx, { seq: st.seq + 1, at: now, type: "step_waiting", step: step.id, wait, deadline });
        if (deadline <= now) ctx.dueNow = true;
        else if (wait.on === "event") await offerPending(ctx, step);
        return;
      }
    }
  }

  // ---------- host answers ----------

  async function handleResult(ctx: Ctx, call: Call, res: StepResult): Promise<void> {
    const { st, now } = ctx;
    const step = st.steps.get(call.step);
    if (!step || step.phase !== "running" || step.runSeq !== call.runSeq) return; // stale: timed out, reset, or answered already
    const r = res as { done?: unknown; wait?: unknown; failed?: unknown } | null | undefined;
    if (st.ended) {
      // The run ended while this was at the host. A job it started must still be told to stop.
      const job = isObject(r?.wait) ? r.wait.job : undefined;
      if (typeof job === "string") {
        emit(ctx, { seq: st.seq + 1, at: now, type: "job_cancel_requested", step: step.id, job });
        ctx.cancels.push({ run: st.run, step: step.id, job, key: stepKey(st.run, step) });
      }
      return;
    }
    if (isObject(r?.done) || (r && "done" in r && r.done == null)) {
      const done = (r.done ?? {}) as { outputs?: Json; port?: Json };
      const outputs = done.outputs == null ? {} : isObject(done.outputs) ? done.outputs : { value: done.outputs };
      // A value node has no execution outputs: its port is always "".
      await closeDone(ctx, step, outputs, step.plan.kind === "value" ? "" : typeof done.port === "string" ? done.port : "then");
    } else if (isObject(r?.wait)) {
      const w = r.wait as unknown as WaitSpec;
      let wait: WaitSpec;
      let deadline: number;
      if (w.on === "time") {
        if (typeof w.until !== "number" || !Number.isFinite(w.until)) return failFinal(ctx, step, "a wait on time needs until");
        deadline = Math.min(w.until, now + MAX_WAIT_MS);
        wait = { on: "time", until: deadline };
      } else if (w.on === "answer" || w.on === "event" || w.on === "job") {
        const ms = parseDuration(w.timeout);
        if (ms === undefined) return failFinal(ctx, step, `a wait on ${w.on} needs a timeout`);
        let match = w.match;
        if (!isObject(match) || typeof match.name !== "string") {
          if (w.on === "answer") match = { name: "answer", where: { step: step.id } };
          else if (w.on === "job" && typeof w.job === "string") match = { name: "job.done", where: { job: w.job } };
          else return failFinal(ctx, step, w.on === "job" ? "a wait on a job needs its job id" : "a wait on an event needs a match");
        }
        wait = { on: w.on, match, timeout: w.timeout! };
        if (typeof w.job === "string") wait.job = w.job;
        deadline = now + Math.min(ms, MAX_WAIT_MS);
      } else return failFinal(ctx, step, `unknown wait: ${JSON.stringify((w as { on?: unknown }).on)}`);
      ctx.progress = true;
      emit(ctx, { seq: st.seq + 1, at: now, type: "step_waiting", step: step.id, wait, deadline });
      if (deadline <= now) ctx.dueNow = true;
      else if (wait.on !== "time") await offerPending(ctx, step);
    } else if (isObject(r?.failed)) {
      const f = r.failed as { message?: Json; retryable?: Json; unknownOutcome?: Json };
      await failAttempt(ctx, step, typeof f.message === "string" ? f.message : "failed", f.retryable !== false, f.unknownOutcome === true);
    } else {
      failFinal(ctx, step, "the host gave no result");
    }
  }

  // ---------- signals ----------

  function matches(step: Step, signal: Signal): boolean {
    const m = step.wait?.match;
    if (!m || m.name !== signal.name || !contains(signal.payload, m.where)) return false;
    if (step.phase === "asking") return isObject(signal.payload) && DECISIONS.has(signal.payload.decision);
    return true;
  }

  async function deliver(ctx: Ctx, signal: Signal): Promise<void> {
    for (const step of ctx.st.waiting) {
      if (matches(step, signal)) {
        await take(ctx, step, signal);
        return;
      }
    }
  }

  async function offerPending(ctx: Ctx, step: Step): Promise<void> {
    for (const signal of ctx.st.signals.values()) {
      if (matches(step, signal)) {
        await take(ctx, step, signal);
        return;
      }
    }
  }

  async function take(ctx: Ctx, step: Step, signal: Signal): Promise<void> {
    const { st, now } = ctx;
    const asking = step.phase === "asking";
    ctx.progress = true;
    emit(ctx, { seq: st.seq + 1, at: now, type: "signal_taken", signalId: signal.id, step: step.id });
    if (asking) {
      const payload = signal.payload as { decision: string; outputs?: Json };
      if (payload.decision === "retry") {
        if (!(await startAttempt(ctx, step))) {
          const retryAt = ctx.rt.limiterAt ?? now;
          emit(ctx, { seq: st.seq + 1, at: now, type: "step_failed", step: step.id, attempt: step.attempt, message: step.error ?? "", then: { retryAt } });
        }
      } else if (payload.decision === "skip") {
        await closeDone(ctx, step, isObject(payload.outputs) ? payload.outputs : {}, "then");
      } else failFinal(ctx, step, step.error ?? "failed");
    } else if (step.plan.flow === "wait") {
      await closeDone(ctx, step, { payload: signal.payload ?? null, signal: signal.id }, "then");
    } else {
      pushCall(ctx, step, await record(st.run, step.input), undefined); // running again, with resume {signal}
    }
  }

  // ---------- index and views ----------

  function stepView(st: RunState, step: Step): StepView {
    let status: StepView["status"];
    switch (step.phase) {
      case "done":
        status = step.skipped ? "skipped" : "done";
        break;
      case "failed":
        status = "failed";
        break;
      case "timed_out":
        status = "timed_out";
        break;
      case "waiting":
      case "asking":
        status = st.ended ? "cancelled" : "waiting";
        break;
      default:
        status = st.ended ? "cancelled" : "running";
    }
    const v: StepView = { step: step.id, node: step.plan.id, status, attempts: step.attempt };
    if (step.firstAt !== undefined) v.startedAt = step.firstAt;
    if (step.endedAt !== undefined) v.endedAt = step.endedAt;
    if (step.firstSeq !== undefined) v.firstSeq = step.firstSeq;
    if (step.lastSeq !== undefined) v.lastSeq = step.lastSeq;
    if (step.wait) {
      v.waitingOn = step.wait;
      v.deadline = step.deadline ?? null;
    }
    if (step.error !== undefined && step.phase !== "done") v.error = step.error;
    return v;
  }

  function keyOf(st: RunState, id: StepId): string {
    const step = st.steps.get(id);
    return step ? stepKey(st.run, step) : `${st.run}/${id}`;
  }

  function need(ctx: Ctx | undefined, run: RunId): Ctx {
    if (!ctx) throw new EngineError("not_found", `no run ${run}`);
    return ctx;
  }

  // ---------- the API ----------

  const engine: Engine = {
    async start(req: StartRequest) {
      if (!req || typeof req.scope !== "string" || !isObject(req.graph as unknown)) throw new EngineError("invalid", "start needs a scope and a graph");
      let run = ids.run();
      if (req.startKey != null) {
        const holder = await store.claimStartKey(req.scope, req.startKey, run);
        if (holder !== run) {
          if ((await store.lastSeq(holder)) > 0) {
            // The run exists. Wake it too: if its first start died right after writing, this is what carries it on.
            await engine.wake(holder);
            return { run: holder, existing: true };
          }
          run = holder; // its first start died before writing anything: this one takes its place
        }
      }
      const rt = runtime(run);
      rt.busy++;
      try {
        let done: Ctx | undefined;
        let failure: unknown;
        const begin = async (trace: TraceContext | undefined): Promise<boolean> => {
          if ((await store.lastSeq(run)) > 0) return true;
          const now = clock.now();
          const input: Json = req.input ?? null;
          const first: JournalEntry = { seq: 1, at: now, type: "run_started", format: JOURNAL_FORMAT, run, scope: req.scope, ...(req.workflow ? { workflow: req.workflow } : {}), ...(trace ? { trace } : {}), graph: req.graph, input: needsBlob(input) ? await putJson(input) : input, nodeTypes: {} };
          if (req.startKey != null) first.startKey = req.startKey;
          if (req.actor !== undefined) first.actor = req.actor;
          const st = apply(undefined, first, nodeTypes);
          first.nodeTypes = st.nodeTypes = st.plan.nodeTypes;
          const ctx = newCtx(rt, st);
          ctx.now = now;
          ctx.trace = trace;
          ctx.out.push(first);
          rt.st = st;
          rt.timerAt = null;
          rt.cold = false;
          try {
            if (st.plan.error) endRun(ctx, "failed", st.plan.error, "graph_invalid");
            else {
              let shared: Record<string, Json> | undefined;
              for (const [name, f] of st.plan.fields) {
                if (!f.shared) continue;
                shared ??= await store.getSharedState(req.scope, st.workflow);
                if (!Object.prototype.hasOwnProperty.call(shared, name)) continue;
                const value = shared[name]!;
                emit(ctx, { seq: st.seq + 1, at: now, type: "state_set", field: name, value: needsBlob(value) ? await putJson(value) : value });
              }
              const ev = st.plan.event!;
              emit(ctx, { seq: st.seq + 1, at: now, type: "step_started", step: ev.id, node: ev.id, input: NO_INPUT, key: `${run}/${ev.id}`, attempt: 1 });
              await closeDone(ctx, st.steps.get(ev.id)!, isObject(input) ? input : { value: input }, "then");
              await advance(ctx);
            }
            failure = await commit(ctx);
            done = ctx;
            return false;
          } catch (err) {
            await abandon(ctx);
            if (err instanceof ConflictError) return true; // another start with the same key wrote first
            throw err;
          }
        };
        const existing = await exclusive(run, () => {
          if (!tel) return begin(undefined);
          const attrs: TelemetryAttrs = { [ATTR.activation]: "start", [ATTR.run]: run, [ATTR.scope]: req.scope };
          if (req.workflow) attrs[ATTR.workflow] = req.workflow;
          return tel.span(SPAN_ACTIVATION, attrs, req.trace, begin);
        });
        if (done) launch(rt, done);
        if (failure !== undefined) throw failure;
        if (existing) await engine.wake(run);
        return { run, existing };
      } finally {
        release(rt);
      }
    },

    async signal(run, signal) {
      if (!signal || typeof signal.id !== "string" || typeof signal.name !== "string") throw new EngineError("invalid", "a signal needs an id and a name");
      await transact(run, true, "signal", async (c) => {
        const ctx = need(c, run);
        const { st } = ctx;
        if (st.ended || st.seen.has(signal.id)) return;
        const s: Signal = { id: signal.id, name: signal.name };
        if (signal.payload !== undefined) s.payload = signal.payload;
        emit(ctx, { seq: st.seq + 1, at: ctx.now, type: "signal_received", signal: s });
        await deliver(ctx, s);
      });
    },

    async cancel(run, reason) {
      await transact(run, true, "cancel", (c) => {
        const ctx = need(c, run);
        if (!ctx.st.ended) endRun(ctx, "cancelled", reason);
      });
    },

    async wake(run) {
      await transact(run, true, "wake", (ctx) => {
        if (ctx) ctx.rt.timerAt = null; // the timer fired, or we don't know: look at every deadline
      });
    },

    async retryStep(run, stepId, actor) {
      await transact(run, true, "retry", (c) => {
        const ctx = need(c, run);
        const { st } = ctx;
        const step = st.steps.get(stepId);
        if (!step) throw new EngineError("not_found", `run ${run} has no step ${stepId}`);
        if (step.phase !== "failed" && step.phase !== "timed_out" && step.phase !== "asking") throw new EngineError("conflict", `step ${stepId} hasn't failed: it is ${step.phase}`);
        const e: JournalEntry = { seq: st.seq + 1, at: ctx.now, type: "step_reset", step: stepId, by: "retry" };
        if (actor !== undefined) e.actor = actor;
        emit(ctx, e);
      });
    },

    async resetToNode(run, node, actor) {
      await transact(run, true, "reset", (c) => {
        const ctx = need(c, run);
        const { st } = ctx;
        const plan = st.plan.nodes.get(node);
        if (!plan) throw new EngineError("not_found", `run ${run} has no node ${node}`);
        if (plan.chain.length) throw new EngineError("invalid", `${node} is inside a For each: reset to ${plan.chain[0]} instead`);
        if (!st.steps.has(node)) throw new EngineError("conflict", `${node} hasn't run yet`);
        const e: JournalEntry = { seq: st.seq + 1, at: ctx.now, type: "step_reset", step: node, by: "reset" };
        if (actor !== undefined) e.actor = actor;
        emit(ctx, e);
      });
    },

    async listRuns(q: ListRunsQuery) {
      checkListQuery(q);
      return store.listRuns(q);
    },

    async getRun(run) {
      const rt = runtime(run);
      rt.busy++;
      try {
        return await exclusive(run, async (): Promise<RunView | undefined> => {
          const st = await load(rt, true);
          if (!st) return undefined;
          const steps: StepView[] = [];
          const seen = new Set<string>();
          const add = async (step: Step): Promise<void> => {
            const v = stepView(st, step);
            // The For each itself, not its iterations ("each[3]"): how many items, the ones not started too.
            if (step.plan.flow === "for_each" && !step.iter && step.input !== undefined) {
              const items = await itemCountOf(run, step);
              if (items !== undefined) v.items = items;
            }
            steps.push(v);
            seen.add(step.plan.id);
          };
          for (const step of st.order) await add(step);
          for (const step of st.steps.values()) {
            if (step.firstSeq === undefined) await add(step);
          }
          for (const p of st.plan.nodes.values()) {
            if (!seen.has(p.id)) steps.push({ step: p.id, node: p.id, status: "not_run", attempts: 0 });
          }
          const view: RunView = {
            index: (await store.getIndex(run)) ?? indexRowOf(st),
            graph: st.graph,
            input: isBlobRef(st.input) ? await getJson(st.input) : st.input,
            steps,
            lastSeq: st.seq,
          };
          if (st.ended?.outputs) view.outputs = st.ended.outputs;
          return view;
        });
      } finally {
        release(rt);
      }
    },

    listRunEvents(run, afterSeq, limit) {
      return store.read(run, afterSeq ?? 0, Math.min(limit ?? EVENTS_PAGE_MAX, EVENTS_PAGE_MAX));
    },

    async getPayload(run, seq) {
      const e = (await store.read(run, seq - 1, 1))[0];
      if (!e || e.seq !== seq) throw new EngineError("not_found", `run ${run} has no entry ${seq}`);
      let v: Json | BlobRef | undefined;
      switch (e.type) {
        case "run_started":
        case "step_started":
          v = e.input;
          break;
        case "step_done":
          v = e.outputs;
          break;
        case "state_set":
          v = e.value;
          break;
        case "signal_received":
          v = e.signal.payload;
          break;
        case "run_ended":
          v = e.outputs;
          break;
      }
      if (v === undefined) return null;
      return redact(isBlobRef(v) ? await getJson(v) : v);
    },

    watchRun(run, afterSeq) {
      const rt = runtime(run);
      let wake: (() => void) | undefined;
      let left = false;
      const entries = (async function* (): AsyncGenerator<JournalEntry, void, undefined> {
        let seq = afterSeq ?? 0;
        let ended = false;
        let woken = false;
        const onAppended = (): void => {
          woken = true;
          wake?.();
        };
        rt.watchers.add(onAppended);
        try {
          while (!left) {
            woken = false;
            const page = await store.read(run, seq, 500);
            for (const e of page) {
              seq = e.seq;
              if (e.type === "run_ended") ended = true;
              else if (e.type === "step_reset") ended = false;
              yield e;
            }
            if (page.length) continue;
            if (ended || seq === 0) return;
            if (!woken && !left) await new Promise<void>((resolve) => (wake = resolve));
            wake = undefined;
          }
        } finally {
          rt.watchers.delete(onAppended);
        }
      })();
      // A reader that leaves while the run is quiet: a generator parked on its wait would never see the return, and
      // its place among the run's watchers would be held for good. Leaving wakes it, so it ends and gives it up.
      const leave = (): void => {
        left = true;
        wake?.();
      };
      return {
        [Symbol.asyncIterator]: () => ({
          next: () => entries.next(),
          return: (value?: unknown) => (leave(), entries.return(value as undefined)),
          throw: (err?: unknown) => (leave(), entries.throw(err)),
        }),
      };
    },

    async exportJournal(run) {
      let text = "";
      for await (const page of journalPages(run)) text += page;
      return text;
    },

    exportJournalPages: journalPages,

    busy(run) {
      if (run !== undefined) return runtimes.get(run)?.busy ?? 0;
      let n = 0;
      for (const rt of runtimes.values()) n += rt.busy;
      return n;
    },

    async settled(run) {
      if (run !== undefined) {
        const rt = runtimes.get(run);
        if (rt) await settledOne(rt);
        return;
      }
      for (let again = true; again; ) {
        again = false;
        for (const rt of [...runtimes.values()]) {
          if (rt.busy > 0 || rt.error !== undefined) {
            again = rt.busy > 0;
            await settledOne(rt);
          }
        }
      }
    },
  };
  return engine;
}

// ---------- pure pieces ----------

function nothing(): void {}

/** A step span that ended at its call's deadline, before the host answered. */
const TIMED_OUT: unique symbol = Symbol("timed out");

/** Has this typed value a {{ in a text of its own, or in one at any depth of an object or list? Keys don't count. */
function hasTemplate(v: Json): boolean {
  if (typeof v === "string") return v.includes("{{");
  if (Array.isArray(v)) return v.some(hasTemplate);
  if (isObject(v)) {
    for (const k of Object.keys(v)) if (hasTemplate(v[k]!)) return true;
  }
  return false;
}

/**
 * A typed value with its templates filled: a text as `template` fills it, and every text at any depth of an object or
 * list the same way (`self` is still the port's name). Keys are never filled. A copy: the graph's value is left alone.
 */
function fill(v: Json, input: Record<string, Json>, self: string): Json {
  if (typeof v === "string") return v.includes("{{") ? template(v, input, self) : v;
  if (Array.isArray(v)) return v.map((x) => fill(x, input, self));
  if (!isObject(v)) return v;
  const out: Record<string, Json> = {};
  for (const k of Object.keys(v)) setOwn(out, k, fill(v[k]!, input, self));
  return out;
}

function template(text: string, input: Record<string, Json>, self: string): Json {
  const whole = /^\{\{\s*([^{}]+?)\s*\}\}$/.exec(text);
  if (whole) {
    const name = whole[1]!;
    return name === self ? text : (read(input, name) ?? null);
  }
  return text.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (all, name: string) => {
    if (name === self) return all;
    const v = read(input, name);
    if (v === undefined || v === null) return "";
    return typeof v === "string" ? v : JSON.stringify(v);
  });
}

/**
 * A template's {{ name }}: the input of that name; else, for node.port.path, the path dug out of the ref input
 * node.port (the first dot after the node ends the port). Nothing when either isn't there.
 */
function read(input: Record<string, Json>, name: string): Json | undefined {
  const v = own(input, name);
  if (v !== undefined) return v;
  const m = /^([^.]+\.[^.]+)\.(.+)$/.exec(name);
  return m ? dig(own(input, m[1]!), m[2]!) : undefined;
}

/** The input's own value of that name: never one of Object.prototype's (constructor, toString, __proto__). */
function own(input: Record<string, Json>, name: string): Json | undefined {
  return Object.prototype.hasOwnProperty.call(input, name) ? input[name] : undefined;
}

function dig(value: Json | undefined, path: Json | undefined): Json | undefined {
  if (typeof path !== "string" || path === "") return value;
  let v = value;
  for (const part of path.split(".")) {
    if (Array.isArray(v)) v = v[Number(part)];
    else if (isObject(v)) v = Object.prototype.hasOwnProperty.call(v, part) ? v[part] : undefined;
    else return undefined;
  }
  return v;
}

function compare(a: Json | undefined, b: Json | undefined): number | undefined {
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
  return undefined;
}

function truthy(v: Json | undefined): boolean {
  return !(v === undefined || v === null || v === false || v === 0 || v === "");
}

/** A Router route's `when`: every test given must hold; none given always matches. */
export function routeMatches(value: Json | undefined, when: Record<string, Json> | undefined): boolean {
  if (!when) return true;
  const v = dig(value, when.path);
  for (const op of Object.keys(when)) {
    const arg = when[op]!;
    let ok: boolean;
    switch (op) {
      case "path":
        continue;
      case "equals":
        ok = deepEqual(v ?? null, arg);
        break;
      case "notEquals":
        ok = !deepEqual(v ?? null, arg);
        break;
      case "in":
        ok = Array.isArray(arg) && arg.some((x) => deepEqual(v ?? null, x));
        break;
      case "gt":
      case "gte":
      case "lt":
      case "lte": {
        const c = compare(v, arg);
        ok = c !== undefined && (op === "gt" ? c > 0 : op === "gte" ? c >= 0 : op === "lt" ? c < 0 : c <= 0);
        break;
      }
      case "contains":
        ok = typeof v === "string" ? typeof arg === "string" && v.includes(arg) : Array.isArray(v) && v.some((x) => deepEqual(x, arg));
        break;
      case "exists":
        ok = (v !== undefined && v !== null) === (arg === true);
        break;
      case "truthy":
        ok = truthy(v) === (arg === true);
        break;
      default:
        ok = false; // an unknown test never matches
    }
    if (!ok) return false;
  }
  return true;
}

/**
 * A watch with something to do first (check the run exists, count the reader), for whoever wraps watchRun. Not an
 * async generator around it: a generator waiting on the watch's next() queues a return() behind that next(), so a
 * reader that leaves a quiet run would never reach the watch, and its place would be held for good. Here return()
 * goes straight to the watch. `before` may answer a function to call once when the watch is over, however it ends.
 */
export function watchAfter<T>(before: () => Promise<void | (() => void)>, open: () => AsyncIterable<T>): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator]() {
      let inner: AsyncIterator<T> | undefined;
      let release: void | (() => void);
      let opening: Promise<void> | undefined;
      let left = false;
      const over = (): void => {
        const r = release;
        release = undefined;
        r?.();
      };
      const start = async (): Promise<void> => {
        release = await before();
        if (!left) inner = open()[Symbol.asyncIterator]();
      };
      const done: IteratorReturnResult<undefined> = { done: true, value: undefined };
      const leave = async (): Promise<void> => {
        left = true;
        try {
          await opening;
        } catch {
          // before() failed: the next() that started it has the error
        }
        try {
          await inner?.return?.();
        } finally {
          over();
        }
      };
      return {
        async next(): Promise<IteratorResult<T, undefined>> {
          try {
            await (opening ??= start());
            if (!inner) return over(), done;
            const r = await inner.next();
            if (!r.done) return r;
            over();
            return done;
          } catch (err) {
            over();
            throw err;
          }
        },
        async return(): Promise<IteratorResult<T, undefined>> {
          await leave();
          return done;
        },
        async throw(err?: unknown): Promise<IteratorResult<T, undefined>> {
          await leave();
          throw err;
        },
      };
    },
  };
}
