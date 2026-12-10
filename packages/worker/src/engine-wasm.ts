import { EngineError, checkListQuery } from "@buffaflow/core";
import type { EngineApi, EngineOptions, Graph, RunStore, GraphProblem, Json, NodeTypeInfo, PortSpec, RunId, RunIndexRow, StepRequest, StepResult } from "@buffaflow/core";
import { instantiate, type Glue, type Io } from "../../../crates/buffaflow-wasm/glue.mjs";
import wasm from "../../../crates/target/wasm32-unknown-unknown/wasm/buffaflow_wasm.wasm";

/**
 * The Worker's engine: the Rust core as wasm. The module is crates/buffaflow-wasm (its
 * README is the API): one request, one answer, nothing inside it waits. What takes an await here (a host step, a
 * limiter slot, the run's shared state) comes back as a need, and this file answers it with another call.
 */

/**
 * The run object as the wasm core sees it (crates/buffaflow-wasm/README.md): its store's calls, which never await (a
 * Durable Object's SQLite), and its limiter, asked for `count` slots of a type at once and given them back by type.
 */
export interface RunSide {
  /** The lines as the core wrote them (entries with their seq), kept byte for byte. The last seq, or -(actual + 1) on a conflict. */
  append(run: RunId, lines: string, expectSeq: number): number;
  /** Stored lines after `afterSeq`, joined by "\n"; `limit` 0: to the end. */
  readLines(run: RunId, afterSeq: number, limit: number): string;
  lastSeq(run: RunId): number;
  putIndex(row: string): void;
  getIndex(run: RunId): string | undefined;
  putBlob(ref: string, bytes: Uint8Array): void;
  getBlob(ref: string): Uint8Array | undefined;
  /** `count` slots of `type` (LimiterObject.acquireMany): the first `granted`, then when to ask for the next. */
  acquire(scope: string, type: string, count: number): Promise<{ granted: number; retryAt?: number }>;
  /** One slot of `type` back: any lease of that type will do. */
  release(scope: string, type: string): void;
  /**
   * A step the core called again after a restart answered. The core holds no slot for such a step (it ran on one the
   * dead object took), so the run object gives back one it took over from that object, if it has one of the type.
   */
  resumedDone(scope: string, type: string): void;
  /** The node types the limiter is asked about ("*": all). */
  limited: string[];
  /** W3C trace context on (TRACE_CONTEXT isn't "0"). */
  trace: boolean;
}

/** What the core asks of the run object beside RunSide: reads, shared state, its timer and host. */
export interface WasmOptions extends Pick<EngineOptions, "clock" | "host" | "ids" | "timer" | "maxJournalEntries"> {
  store: Pick<RunStore, "read" | "listRuns" | "getSharedState" | "setSharedState">;
}

type Need =
  | { id: string; kind: "step"; request: StepRequest }
  | { id: string; kind: "limiter"; scope: string; type: string; count: number }
  | { id: string; kind: "shared_state"; scope: string; workflow: string };

interface Answer {
  result?: unknown;
  error?: { code: string; message?: string; cause?: unknown };
  needs?: Need[];
  open: boolean;
  /** Only when a need went without its answer (README, "The answer"): the needs still waiting. */
  pending?: { needs: string[]; held: { step: string; type: string }[] };
  effects?: {
    timer?: { at: number } | { clear: true };
    cancelJobs?: { run: RunId; step: string; job: string; key: string }[];
    releases?: { scope: string; type: string }[];
    sharedState?: { scope: string; workflow: string; field: string; value: Json }[];
  };
}

type Answered = { id: string; result: unknown };

/** One instance per isolate: run objects take turns, as a call never awaits. */
let glue: Glue | undefined;
const module_ = (): Glue => (glue ??= instantiate(wasm));
/**
 * Handles open in this isolate's module. Every run object in the isolate keeps its state in the same module, and a
 * handle is freed only by `drop`: an object that dies (evicted, aborted) never drops its own. So each run object drops
 * its handle whenever its run has nothing in flight (WasmEngine.free), and the next call replays on a new one.
 */
let live = 0;
export const liveHandles = (): number => live;

/** An op with no handle (check, timeouts, flow_node_types, new, drop). */
function plain<T>(request: Record<string, unknown>): T {
  const a = module_().call(undefined, request) as Answer;
  if (a.error) throw toError(a.error);
  return a.result as T;
}

function toError(e: NonNullable<Answer["error"]>): Error {
  if (e.cause !== undefined) return e.cause instanceof Error ? e.cause : new Error(String(e.cause));
  if (e.code === "not_found" || e.code === "invalid" || e.code === "conflict") return new EngineError(e.code, e.message ?? e.code);
  return new Error(`wasm core: ${e.code}${e.message ? `: ${e.message}` : ""}`);
}

/** The module's imports for one run object: its store as it is, its clock and its node types. */
function ioOf(side: RunSide, opts: Pick<EngineOptions, "clock" | "host">): Io {
  return {
    now: () => opts.clock.now(),
    random: (bytes) => void crypto.getRandomValues(bytes),
    nodeType: (name) => opts.host.nodeType(name),
    append: (run, lines, expectSeq) => side.append(run, lines, expectSeq),
    readLines: (run, afterSeq, limit) => side.readLines(run, afterSeq, limit),
    lastSeq: (run) => side.lastSeq(run),
    putIndex: (row) => side.putIndex(row),
    getIndex: (run) => side.getIndex(run),
    putBlob: (ref, bytes) => side.putBlob(ref, bytes),
    getBlob: (ref) => side.getBlob(ref),
  };
}

/**
 * The EngineApi the run object calls, over the module. One queue carries every change op and every batch of step
 * answers, and holds through a call left `open` until the answer that closes it: the module answers `busy` to
 * anything else meanwhile, so nothing is sent then.
 */
class WasmEngine implements EngineApi {
  private handle: number | undefined;
  private run: RunId | undefined;
  private io: Io;
  private tail: Promise<unknown> = Promise.resolve();
  /**
   * Change calls queued or running, job cancels at the host, steps at the host the core still waits for (a timed-out
   * one isn't), and answers waiting to be sent: busy() is their sum.
   */
  private queued = 0;
  private atHost = 0;
  private steps = new Set<string>();
  private ready: Answered[] = [];
  private flushing = false;
  private waiters: (() => void)[] = [];
  /** No change op has run on this handle yet: the first one calls the host again for steps a dead object left. */
  private fresh = false;
  /** Steps called again after a restart (the core holds no slot for them), by need id: their scope and node type. */
  private resumed = new Map<string, { scope: string; type: string }>();

  private opts: WasmOptions;
  private side: RunSide;

  constructor(opts: WasmOptions, side: RunSide) {
    this.opts = opts;
    this.side = side;
    this.io = ioOf(side, opts);
  }

  // ---------- change calls ----------

  start(req: Parameters<EngineApi["start"]>[0]): Promise<{ run: RunId; existing: boolean }> {
    const { trace, ...rest } = req;
    const r = this.side.trace ? req : rest;
    const run = this.opts.ids.run(); // the Engine entrypoint picked this object for it
    return this.change(run, { op: "start", req: { ...r, run }, ...(this.side.trace && trace ? { trace } : {}) }) as Promise<{ run: RunId; existing: boolean }>;
  }
  async signal(run: RunId, signal: Parameters<EngineApi["signal"]>[1]): Promise<void> {
    await this.change(run, { op: "signal", signal });
  }
  async cancel(run: RunId, reason: string): Promise<void> {
    await this.change(run, { op: "cancel", reason });
  }
  async wake(run: RunId): Promise<void> {
    await this.change(run, { op: "wake" });
  }
  async retryStep(run: RunId, step: string, actor?: Json): Promise<void> {
    await this.change(run, { op: "retry", step, ...(actor !== undefined ? { actor } : {}) });
  }
  async resetToNode(run: RunId, node: string, actor?: Json): Promise<void> {
    await this.change(run, { op: "reset", node, ...(actor !== undefined ? { actor } : {}) });
  }

  // ---------- reads: they work while a call is open, and show the journal as stored ----------

  async getRun(run: RunId) {
    return (this.read(run, { op: "get_run" }) ?? undefined) as Awaited<ReturnType<EngineApi["getRun"]>>;
  }
  async listRunEvents(run: RunId, afterSeq?: number, limit?: number) {
    return this.opts.store.read(run, afterSeq ?? 0, Math.min(limit ?? 5000, 5000));
  }
  async getPayload(run: RunId, seq: number) {
    return this.read(run, { op: "payload", seq }) as Json;
  }
  listRuns(q: Parameters<EngineApi["listRuns"]>[0]) {
    checkListQuery(q);
    return this.opts.store.listRuns(q);
  }
  watchRun(): AsyncIterable<never> {
    throw new Error("a live view is the run object's own (RunObject.watch)");
  }
  async exportJournal(run: RunId): Promise<string> {
    let text = "";
    for await (const page of this.exportJournalPages(run)) text += page;
    return text;
  }
  async *exportJournalPages(run: RunId): AsyncIterable<string> {
    for (let after = 0; ; ) {
      const page = this.read(run, { op: "export", after }) as { text: string; last: number; done: boolean };
      if (page.text) yield page.text;
      if (page.done || page.last <= after) return;
      after = page.last;
    }
  }

  // ---------- what the run object and the tests read ----------

  busy(): number {
    return this.queued + this.atHost + this.steps.size + this.ready.length;
  }

  settled(): Promise<void> {
    if (this.busy() === 0) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  private check(): void {
    if (this.busy() > 0) return;
    for (const w of this.waiters.splice(0)) w();
  }

  // ---------- inside ----------

  private call(request: Record<string, unknown>): Answer {
    const a = module_().call(this.io, request) as Answer;
    // A step the core no longer waits for (timed out, cancelled, reset): its answer, if it comes, is dropped.
    if (this.steps.size && a.pending) {
      const live = new Set(a.pending.needs);
      for (const id of this.steps) if (!live.has(id)) this.steps.delete(id);
    }
    return a;
  }

  private handleFor(run: RunId): number {
    if (this.run !== undefined && this.run !== run) throw new Error(`this engine holds ${this.run}, not ${run}`);
    this.run = run;
    if (this.handle === undefined) {
      const options = {
        limited: this.side.limited,
        trace: this.side.trace,
        ...(this.opts.maxJournalEntries !== undefined ? { maxJournalEntries: this.opts.maxJournalEntries } : {}),
      };
      this.handle = plain<{ handle: number }>({ op: "new", run, options }).handle;
      live++;
      this.fresh = true;
    }
    return this.handle;
  }

  /**
   * Free this run's state in the module when nothing is in flight: the run object calls it when the run parks or ends,
   * and after a read. The next call replays the journal on a new handle, as after a restart.
   */
  free(): void {
    if (this.busy() === 0) this.drop();
  }

  /** A handle left open (a limiter or shared-state ask failed): dropped, so the next wake replays on a new one. */
  private drop(): void {
    if (this.handle === undefined) return;
    try {
      module_().call(undefined, { op: "drop", handle: this.handle });
    } catch {
      // gone either way
    }
    this.handle = undefined;
    live--;
  }

  private read(run: RunId, request: Record<string, unknown>): unknown {
    const a = this.call({ ...request, handle: this.handleFor(run) });
    if (a.error) throw toError(a.error);
    return a.result;
  }

  /** One at a time, in order. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    this.queued++;
    const next = this.tail.then(fn, fn);
    this.tail = next
      .then(
        () => {},
        () => {},
      )
      .then(() => {
        this.queued--;
        this.check();
      });
    return next;
  }

  private change(run: RunId, request: Record<string, unknown>): Promise<unknown> {
    return this.serial(() => this.drive(() => this.call({ ...request, handle: this.handleFor(run) })));
  }

  /**
   * Make a call and answer what it asks until it is no longer open: its effects first (a slot given back there is
   * one the limiter can give the need beside it), then its steps go to the host (answered later, in a batch), and
   * its limiter and shared-state needs are asked for here.
   */
  private async drive(first: () => Answer): Promise<unknown> {
    // The first change on a new handle replays the journal: steps it finds running and not in flight here are called
    // again, and they hold no slot in the core. Each answer of that call is checked for them.
    const replay = this.fresh;
    this.fresh = false;
    let a = first();
    for (;;) {
      if (replay) this.markResumed(a);
      const asks = await this.take(a);
      if (!a.open) {
        if (a.error) throw toError(a.error);
        return a.result;
      }
      let answers: Answered[];
      try {
        answers = await Promise.all(asks);
      } catch (err) {
        this.drop();
        throw err;
      }
      a = this.call({ op: "answer", handle: this.handle!, answers });
    }
  }

  private async take(a: Answer): Promise<Promise<Answered>[]> {
    const e = a.effects;
    if (e) {
      if (e.timer && this.run !== undefined) {
        if ("at" in e.timer) await this.opts.timer.wakeAt(this.run, e.timer.at);
        else await this.opts.timer.clear(this.run);
      }
      const cancelJob = this.opts.host.cancelJob;
      for (const c of cancelJob ? (e.cancelJobs ?? []) : []) {
        this.atHost++;
        let p: Promise<void>;
        try {
          p = Promise.resolve(cancelJob!(c));
        } catch (err) {
          p = Promise.reject(err);
        }
        void p
          .catch(() => {})
          .then(() => {
            this.atHost--;
            this.check();
          });
      }
      for (const r of e.releases ?? []) this.side.release(r.scope, r.type);
      for (const s of e.sharedState ?? []) {
        void this.opts.store.setSharedState(s.scope, s.workflow, s.field, s.value).catch((err) => console.error(`shared state ${s.field} not written`, err));
      }
    }
    const asks: Promise<Answered>[] = [];
    for (const n of a.needs ?? []) {
      if (n.kind === "step") this.step(n.id, n.request);
      else if (n.kind === "limiter") asks.push(this.side.acquire(n.scope, n.type, n.count).then((result) => ({ id: n.id, result })));
      else asks.push(this.opts.store.getSharedState(n.scope, n.workflow).then((result) => ({ id: n.id, result })));
    }
    return asks;
  }

  /** Step needs of this answer that hold no slot in the core (`pending.held` lists those that do). */
  private markResumed(a: Answer): void {
    const steps = (a.needs ?? []).filter((n): n is Extract<Need, { kind: "step" }> => n.kind === "step");
    if (steps.length === 0) return;
    const pending = a.pending ?? (this.call({ op: "pending", handle: this.handle! }).pending as Answer["pending"]);
    const held = new Set((pending?.held ?? []).map((h) => h.step));
    for (const n of steps) if (!held.has(n.request.step)) this.resumed.set(n.id, { scope: n.request.scope, type: n.request.node.type });
  }

  /** A step at the host. A host that throws gives a retryable failure, as the TS engine's does. */
  private step(id: string, req: StepRequest): void {
    this.steps.add(id);
    let p: Promise<StepResult>;
    try {
      p = Promise.resolve(this.opts.host.runStep(req));
    } catch (err) {
      p = Promise.reject(err);
    }
    void p
      .then(
        (res) => res,
        (err): StepResult => ({ failed: { message: err instanceof Error ? err.message : String(err), retryable: true } }),
      )
      .then((result) => {
        const resumed = this.resumed.get(id);
        if (resumed) {
          this.resumed.delete(id);
          this.side.resumedDone(resumed.scope, resumed.type);
        }
        // An answer the core no longer waits for isn't sent: it would be dropped there.
        if (!this.steps.delete(id)) return this.check();
        this.ready.push({ id, result });
        this.flush();
      });
  }

  /** Answers that arrived in the same tick go in one call, journaled in one append. */
  private flush(): void {
    if (this.flushing) return;
    this.flushing = true;
    void this.serial(async () => {
      await null;
      this.flushing = false;
      const answers = this.ready.splice(0);
      if (answers.length === 0 || this.handle === undefined) return;
      const handle = this.handle;
      await this.drive(() => this.call({ op: "answer", handle, answers }));
    }).catch((err) => console.error(`answers for ${this.run} not journaled`, err));
  }
}

/** A port's picker choices are the editor's: a run doesn't keep them (core's withoutChoices, kept out of this build). */
function withoutChoices(t: NodeTypeInfo): NodeTypeInfo {
  const strip = (ports: PortSpec[] | undefined) => ports?.map((p) => (p && "choices" in p ? (({ choices: _, ...rest }) => rest)(p) : p));
  if (![...(t.inputs ?? []), ...(t.outputs ?? [])].some((p) => p && "choices" in p)) return t;
  return { ...t, inputs: strip(t.inputs)!, outputs: strip(t.outputs)! };
}

export const wasmCore = {
  createEngine: (opts: WasmOptions, side: RunSide) => new WasmEngine(opts, side),
  checkGraph: (graph: Graph, types: NodeTypeInfo[]) => plain<{ problems: GraphProblem[] }>({ op: "check", graph, types }).problems,
  flowNodeTypes: () => plain<NodeTypeInfo[]>({ op: "flow_node_types" }),
  indexRow(run: RunId, side: RunSide): RunIndexRow | undefined {
    // A handle of its own, reading the stored lines; nothing is written.
    const io = ioOf(side, { clock: { now: () => Date.now() }, host: { runStep: () => Promise.reject(new Error("no steps")), nodeType: () => undefined } });
    const handle = plain<{ handle: number }>({ op: "new", run }).handle;
    try {
      const a = module_().call(io, { op: "index_row", handle }) as Answer;
      if (a.error) throw toError(a.error);
      return (a.result ?? undefined) as RunIndexRow | undefined;
    } finally {
      module_().call(undefined, { op: "drop", handle });
    }
  },
  holds(graph: Graph, types: (name: string) => NodeTypeInfo | undefined): Map<string, number> {
    const list = [...new Set(graph.nodes.map((n) => n.type))].map((name) => types(name)).filter((t): t is NodeTypeInfo => t !== undefined);
    const { nodes } = plain<{ nodes: Record<string, { type: string; timeoutMs: number }> }>({ op: "timeouts", graph, types: list });
    const holds = new Map<string, number>();
    for (const n of Object.values(nodes)) holds.set(n.type, Math.max(holds.get(n.type) ?? 0, n.timeoutMs));
    return holds;
  },
  withoutChoices,
};
