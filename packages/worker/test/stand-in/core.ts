// A stand-in for @graph-engine/core's createEngine, used only until gecore's engine lands (see vitest.config.ts).
// It follows docs/semantics.md for a small subset: one event node, execution wires (any fan-out), data wires,
// host steps with retries, waits (time/answer/job/event) and resumes, flow.wait, flow.parallel, signals, cancel,
// wake after a restart, the limiter, the timer and the index row. It exists to test the Worker's plumbing, not the
// engine: none of its journals is a golden.
export * from "../../../core/src/index.ts";
import { JOURNAL_FORMAT } from "../../../core/src/index.ts";
import type {
  EngineApi, EngineOptions, Graph, GraphNode, JournalEntry, Json, NewEntry, RunId, RunIndexRow, RunStatus, RunView,
  Signal, StartRequest, StepId, StepResult, StepView, WaitSpec,
} from "../../../core/src/index.ts";

type Step = {
  id: StepId; node: GraphNode; status: "ready" | "running" | "waiting" | "retry" | "done" | "failed" | "timed_out";
  attempt: number; input?: Record<string, Json>; outputs?: Record<string, Json>; wait?: WaitSpec; deadline?: number | null;
  retryAt?: number; resume?: { signal: Signal } | { timedOut: true }; firstSeq?: number; lastSeq?: number;
  startedAt?: number; endedAt?: number; error?: string;
};
type State = {
  run: RunId; scope: string; workflow: string; graph: Graph; input: Json; actor?: Json; lastSeq: number;
  steps: Map<StepId, Step>; order: StepId[]; signals: Signal[]; taken: Set<string>; ended?: "done" | "failed" | "cancelled";
  reason?: string; startedAt: number; endedAt?: number;
};

const dur = (s: string | undefined, dflt: number): number => {
  if (!s) return dflt;
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(s);
  if (!m) return dflt;
  return Number(m[1]) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "ms"];
};
const matches = (sig: Signal, w: WaitSpec): boolean => {
  if (!w.match || sig.name !== w.match.name) return false;
  const p = (sig.payload ?? {}) as Record<string, Json>;
  return Object.entries(w.match.where ?? {}).every(([k, v]) => JSON.stringify(p[k]) === JSON.stringify(v));
};

export function createEngine(o: EngineOptions): EngineApi & { settled(run: RunId): Promise<void> } {
  const states = new Map<RunId, State>();
  const inflight = new Map<RunId, Set<Promise<void>>>();

  const execOut = (node: GraphNode, port: string): boolean => {
    if (node.type.startsWith("flow.")) return node.type === "flow.parallel" || ["then", "timeout", "else", "each", "done"].includes(port);
    return o.host.nodeType(node.type)?.outputs.some((p) => p.name === port && p.execution) ?? false;
  };
  const nodeOf = (g: Graph, id: string) => g.nodes.find((n) => n.id === id)!;
  const nextOf = (s: State, node: string, port: string): StepId[] =>
    s.graph.wires.filter((w) => w.from.node === node && (port === "*" || w.from.port === port) && execOut(nodeOf(s.graph, node), w.from.port))
      .map((w) => w.to.node).filter((id) => !s.steps.has(id));
  const inputOf = (s: State, node: GraphNode): Record<string, Json> => {
    const input: Record<string, Json> = { ...(node.values ?? {}) };
    for (const w of s.graph.wires) {
      if (w.to.node !== node.id || execOut(nodeOf(s.graph, w.from.node), w.from.port)) continue;
      const src = s.steps.get(w.from.node);
      if (src?.status === "done" && src.outputs && w.from.port in src.outputs) input[w.to.port] = src.outputs[w.from.port]!;
      else if (w.default !== undefined) input[w.to.port] = w.default;
    }
    return input;
  };

  function apply(s: State, e: JournalEntry): void {
    s.lastSeq = e.seq;
    const st = (id: StepId) => s.steps.get(id)!;
    switch (e.type) {
      case "step_started": {
        const x = s.steps.get(e.step) ?? ({ id: e.step, node: nodeOf(s.graph, e.node), status: "ready", attempt: 0 } as Step);
        if (!s.steps.has(e.step)) { s.steps.set(e.step, x); s.order.push(e.step); }
        Object.assign(x, { status: "running", attempt: e.attempt, input: e.input as Record<string, Json>, firstSeq: x.firstSeq ?? e.seq, lastSeq: e.seq, startedAt: x.startedAt ?? e.at });
        break;
      }
      case "step_done": Object.assign(st(e.step), { status: "done", outputs: e.outputs, lastSeq: e.seq, endedAt: e.at, wait: undefined, resume: undefined }); for (const n of e.next) ready(s, n); break;
      case "step_waiting": Object.assign(st(e.step), { status: "waiting", wait: e.wait, deadline: e.deadline, lastSeq: e.seq }); break;
      case "step_failed": {
        const x = st(e.step); x.lastSeq = e.seq; x.error = e.message;
        if ("retryAt" in e.then) Object.assign(x, { status: "retry", retryAt: e.then.retryAt });
        else { Object.assign(x, { status: "failed", endedAt: e.at, outputs: { error: e.message } }); if ("next" in e.then) for (const n of e.then.next) ready(s, n); }
        break;
      }
      case "step_timed_out": Object.assign(st(e.step), { status: e.port ? "timed_out" : "running", resume: e.port ? undefined : { timedOut: true }, lastSeq: e.seq }); for (const n of e.next) ready(s, n); break;
      case "signal_received": s.signals.push(e.signal); break;
      case "signal_taken": { s.taken.add(e.signalId); const x = st(e.step); const sig = s.signals.find((g) => g.id === e.signalId)!; Object.assign(x, { lastSeq: e.seq, status: x.node.type === "flow.wait" ? x.status : "running", resume: { signal: sig } }); break; }
      case "run_ended": s.ended = e.status; s.reason = e.reason; s.endedAt = e.at; break;
      default: break;
    }
  }
  function ready(s: State, id: StepId): void {
    if (s.steps.has(id)) return;
    s.steps.set(id, { id, node: nodeOf(s.graph, id), status: "ready", attempt: 0 }); s.order.push(id);
  }

  async function load(run: RunId): Promise<State | undefined> {
    let s = states.get(run);
    const fresh = await o.store.read(run, s?.lastSeq ?? 0);
    if (!s) {
      const first = fresh[0];
      if (!first || first.type !== "run_started") return undefined;
      if (first.format > JOURNAL_FORMAT) throw new Error(`journal format ${first.format} is newer than ${JOURNAL_FORMAT}`);
      s = { run, scope: first.scope, workflow: "", graph: first.graph, input: first.input as Json, ...(first.actor !== undefined ? { actor: first.actor } : {}), lastSeq: 0, steps: new Map(), order: [], signals: [], taken: new Set(), startedAt: first.at };
      states.set(run, s);
    }
    for (const e of fresh) apply(s, e);
    return s;
  }

  async function write(s: State, entries: NewEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const at = o.clock.now();
    const last = await o.store.append(s.run, entries, s.lastSeq);
    const written = entries.map((e, i) => ({ ...e, seq: last - entries.length + 1 + i })) as JournalEntry[];
    for (const e of written) apply(s, e);
    o.onAppend?.(s.run, written);
    await o.store.putIndex(row(s, at));
  }

  function status(s: State): RunStatus {
    if (s.ended) return s.ended;
    const open = [...s.steps.values()].filter((x) => !["done", "failed", "timed_out"].includes(x.status));
    return open.length > 0 && open.every((x) => x.status === "waiting") ? "waiting" : "running";
  }
  function row(s: State, at: number): RunIndexRow {
    const waiting = [...s.steps.values()].find((x) => x.status === "waiting");
    const st = status(s);
    return {
      run: s.run, scope: s.scope, workflow: s.workflow, graphVersion: s.graph.version, status: st, startedAt: s.startedAt, updatedAt: at,
      ...(s.endedAt !== undefined ? { endedAt: s.endedAt } : {}),
      ...(st === "failed" && s.reason ? { summary: s.reason } : st === "waiting" && waiting ? { summary: `${waiting.id}: waiting on ${waiting.wait?.on}` } : {}),
      steps: [...s.steps.values()].filter((x) => x.status === "done").length,
    };
  }

  /** One transaction: pass deadlines, start what's ready, end the run if nothing is open. */
  async function step(s: State, recall: boolean): Promise<StepId[]> {
    const now = o.clock.now();
    const out: NewEntry[] = [];
    const call: StepId[] = [];
    if (s.ended) return [];
    for (const x of s.steps.values()) {
      if (x.status === "waiting" && x.deadline != null && x.deadline <= now) {
        if (x.node.type === "flow.wait") {
          if (x.wait?.on === "time") out.push({ type: "step_done", at: now, step: x.id, outputs: {}, port: "then", next: nextOf(s, x.id, "then") });
          else out.push({ type: "step_timed_out", at: now, step: x.id, port: "timeout", next: nextOf(s, x.id, "timeout") });
        } else if (x.wait?.on === "time") out.push({ type: "step_done", at: now, step: x.id, outputs: {}, port: "then", next: nextOf(s, x.id, "then") });
        else { out.push({ type: "step_timed_out", at: now, step: x.id, port: null, next: [] }); call.push(x.id); }
      }
      if (x.status === "retry" && x.retryAt! <= now) { out.push({ type: "step_started", at: now, step: x.id, node: x.node.id, input: x.input!, key: `${s.run}/${x.id}`, attempt: x.attempt + 1 }); call.push(x.id); }
      if (x.status === "running" && recall && !busy(s.run, x.id)) call.push(x.id);
    }
    if (out.length) { await write(s, out); out.length = 0; }
    // fix next lists for timed-out flow waits and done flow waits
    for (let guard = 0; guard < 1000; guard++) {
      const r = [...s.steps.values()].find((x) => x.status === "ready");
      if (!r) break;
      const input = inputOf(s, r.node);
      const key = `${s.run}/${r.id}`;
      if (r.node.type === "flow.parallel") {
        await write(s, [{ type: "step_started", at: now, step: r.id, node: r.node.id, input, key, attempt: 1 }, { type: "step_done", at: now, step: r.id, outputs: {}, port: "*", next: nextOf(s, r.id, "*") }]);
      } else if (r.node.type === "flow.wait") {
        const until = typeof input.until === "number" ? input.until : now + dur(input.duration as string, 0);
        await write(s, [{ type: "step_started", at: now, step: r.id, node: r.node.id, input, key, attempt: 1 }, { type: "step_waiting", at: now, step: r.id, wait: { on: "time", until }, deadline: until }]);
      } else {
        const lim = o.limiter ? await o.limiter.acquire(s.scope, r.node.type) : undefined;
        if (lim && !lim.ok) { await o.timer.wakeAt(s.run, lim.retryAt); break; }
        if (lim?.ok) releases.set(`${s.run}/${r.id}`, lim.release);
        await write(s, [{ type: "step_started", at: now, step: r.id, node: r.node.id, input, key, attempt: 1 }]);
        call.push(r.id);
      }
    }
    // flow.wait that finished: its next
    for (const x of s.steps.values()) {
      if (x.node.type === "flow.wait" && (x.status === "done" || x.status === "timed_out") && !x.endedAt) x.endedAt = now;
    }
    const open = [...s.steps.values()].some((x) => !["done", "failed", "timed_out"].includes(x.status));
    if (!open && call.length === 0 && !s.ended) await write(s, [{ type: "run_ended", at: now, status: "done" }]);
    await setTimer(s);
    return call;
  }

  async function setTimer(s: State): Promise<void> {
    if (s.ended) return o.timer.clear(s.run);
    const times = [...s.steps.values()].flatMap((x) => [x.status === "waiting" ? x.deadline : null, x.status === "retry" ? x.retryAt : null]).filter((t): t is number => typeof t === "number");
    if (times.length) await o.timer.wakeAt(s.run, Math.min(...times));
    else await o.timer.clear(s.run);
  }

  const releases = new Map<string, () => Promise<void>>();
  const flying = new Set<string>();
  const busy = (run: RunId, step: StepId) => flying.has(`${run}/${step}`);

  function launch(s: State, ids: StepId[]): void {
    for (const id of ids) {
      const key = `${s.run}/${id}`;
      if (flying.has(key)) continue;
      flying.add(key);
      const p = callHost(s.run, id).finally(() => flying.delete(key));
      const set = inflight.get(s.run) ?? new Set();
      inflight.set(s.run, set);
      set.add(p);
      void p.finally(() => set.delete(p));
    }
  }

  async function callHost(run: RunId, id: StepId): Promise<void> {
    const s0 = states.get(run)!;
    const x = s0.steps.get(id)!;
    const now = o.clock.now();
    const timeout = dur(x.node.timeout ?? o.host.nodeType(x.node.type)?.timeout, 60_000);
    let res: StepResult;
    try {
      res = await o.host.runStep({
        run, step: id, node: x.node, input: x.input ?? {}, key: `${run}/${id}`, attempt: x.attempt, deadline: now + timeout, scope: s0.scope,
        ...(s0.actor !== undefined ? { actor: s0.actor } : {}), ...(x.resume ? { resume: x.resume } : {}),
      });
    } catch (err) {
      res = { failed: { message: String((err as Error)?.message ?? err) } };
    } finally {
      const rel = releases.get(`${run}/${id}`);
      releases.delete(`${run}/${id}`);
      await rel?.();
    }
    await o.lock.withRun(run, async () => {
      const s = (await load(run))!;
      const y = s.steps.get(id)!;
      if (s.ended || y.status !== "running") return;
      const at = o.clock.now();
      if ("done" in res) {
        const port = res.done.port ?? "then";
        await write(s, [{ type: "step_done", at, step: id, outputs: res.done.outputs ?? {}, port, next: nextOf(s, id, port) }]);
      } else if ("wait" in res) {
        const w = res.wait;
        const match = w.match ?? (w.on === "answer" ? { name: "answer", where: { step: id } } : w.on === "job" ? { name: "job.done", where: { job: w.job ?? "" } } : undefined);
        const wait: WaitSpec = { ...w, ...(match ? { match } : {}) };
        const deadline = w.on === "time" ? w.until ?? at : at + dur(w.timeout, 0);
        const entries: NewEntry[] = [{ type: "step_waiting", at, step: id, wait, deadline }];
        const sig = s.signals.find((g) => !s.taken.has(g.id) && matches(g, wait));
        if (sig) entries.push({ type: "signal_taken", at, signalId: sig.id, step: id });
        await write(s, entries);
        if (sig) launch(s, [id]);
      } else {
        const max = y.node.retry?.maxAttempts ?? 1;
        if (res.failed.retryable !== false && !res.failed.unknownOutcome && y.attempt < max) {
          const wait = Math.min(dur(y.node.retry?.initialInterval, 1000) * (y.node.retry?.backoff ?? 2) ** (y.attempt - 1), dur(y.node.retry?.maxInterval, 300_000));
          await write(s, [{ type: "step_failed", at, step: id, attempt: y.attempt, message: res.failed.message, then: { retryAt: at + wait } }]);
        } else {
          const next = nextOf(s, id, "failed");
          if (next.length) await write(s, [{ type: "step_failed", at, step: id, attempt: y.attempt, message: res.failed.message, then: { port: "failed", next } }]);
          else await write(s, [{ type: "step_failed", at, step: id, attempt: y.attempt, message: res.failed.message, then: { runFails: true } }, { type: "run_ended", at, status: "failed", reason: `${id}: ${res.failed.message}` }]);
        }
      }
      launch(s, await step(s, false));
    });
  }

  async function txn(run: RunId, fn: (s: State) => Promise<boolean | void>, recall = false): Promise<void> {
    await o.lock.withRun(run, async () => {
      const s = await load(run);
      if (!s) throw new Error(`unknown run ${run}`);
      if ((await fn(s)) === false) return;
      launch(s, await step(s, recall));
    });
  }

  const api = {
    async start(req: StartRequest) {
      const run = o.ids.run();
      if (req.startKey) {
        const holder = await o.store.claimStartKey(req.scope, req.startKey, run);
        if (holder !== run) return { run: holder, existing: true };
      }
      await o.lock.withRun(run, async () => {
        const at = o.clock.now();
        const s: State = { run, scope: req.scope, workflow: req.workflow ?? "", graph: req.graph, input: req.input ?? {}, lastSeq: 0, steps: new Map(), order: [], signals: [], taken: new Set(), startedAt: at };
        states.set(run, s);
        const ev = req.graph.nodes.find((n) => o.host.nodeType(n.type)?.kind === "event");
        const types: Record<string, string> = {};
        for (const n of req.graph.nodes) { const t = o.host.nodeType(n.type); if (t) types[n.type] = t.version ?? ""; }
        const unknown = req.graph.nodes.find((n) => !n.type.startsWith("flow.") && !o.host.nodeType(n.type));
        const entries: NewEntry[] = [{ type: "run_started", at, format: JOURNAL_FORMAT, run, scope: req.scope, graph: req.graph, input: req.input ?? {}, ...(req.startKey ? { startKey: req.startKey } : {}), ...(req.actor !== undefined ? { actor: req.actor } : {}), nodeTypes: types }];
        if (unknown || !ev) {
          entries.push({ type: "run_ended", at, status: "failed", reason: unknown ? `unknown node type ${unknown.type}` : "no event node" });
          await write(s, entries);
          return;
        }
        const outputs = (req.input && typeof req.input === "object" && !Array.isArray(req.input) ? req.input : { value: req.input ?? null }) as Record<string, Json>;
        s.steps.set(ev.id, { id: ev.id, node: ev, status: "ready", attempt: 0 }); s.order.push(ev.id);
        entries.push({ type: "step_started", at, step: ev.id, node: ev.id, input: {}, key: `${run}/${ev.id}`, attempt: 1 });
        entries.push({ type: "step_done", at, step: ev.id, outputs, port: "then", next: [] });
        await write(s, entries);
        const next = nextOf(s, ev.id, "then");
        for (const n of next) ready(s, n);
        launch(s, await step(s, false));
      });
      return { run, existing: false };
    },
    async signal(run: RunId, signal: Signal) {
      await txn(run, async (s) => {
        if (s.signals.some((g) => g.id === signal.id) || s.ended) return false;
        const at = o.clock.now();
        const entries: NewEntry[] = [{ type: "signal_received", at, signal }];
        const x = s.order.map((id) => s.steps.get(id)!).find((y) => y.status === "waiting" && y.wait && matches(signal, y.wait));
        if (x) {
          entries.push({ type: "signal_taken", at, signalId: signal.id, step: x.id });
          if (x.node.type === "flow.wait") entries.push({ type: "step_done", at, step: x.id, outputs: { payload: signal.payload ?? null, signal: signal.id }, port: "then", next: nextOf(s, x.id, "then") });
        }
        await write(s, entries);
        if (x && x.node.type !== "flow.wait") launch(s, [x.id]);
      });
    },
    async cancel(run: RunId, reason: string) {
      await txn(run, async (s) => {
        if (s.ended) return false;
        const at = o.clock.now();
        const jobs = [...s.steps.values()].filter((x) => x.status === "waiting" && x.wait?.on === "job" && x.wait.job);
        await write(s, [...jobs.map((x) => ({ type: "job_cancel_requested" as const, at, step: x.id, job: x.wait!.job! })), { type: "run_ended", at, status: "cancelled", reason }]);
        await o.timer.clear(run);
        for (const x of jobs) await o.host.cancelJob?.({ run, step: x.id, job: x.wait!.job!, key: `${run}/${x.id}` }).catch(() => {});
        return false;
      });
    },
    async wake(run: RunId) {
      const s = await load(run);
      if (!s || s.ended) return;
      await txn(run, async () => {}, true);
    },
    async listRuns(q: Parameters<EngineApi["listRuns"]>[0]) { return o.store.listRuns(q); },
    async getRun(run: RunId): Promise<RunView | undefined> {
      const s = await load(run);
      if (!s) return undefined;
      const idx = (await o.store.getIndex(run)) ?? row(s, o.clock.now());
      const steps: StepView[] = s.order.map((id) => {
        const x = s.steps.get(id)!;
        const st = s.ended && !["done", "failed", "timed_out"].includes(x.status) ? "cancelled" : x.status === "retry" ? "running" : x.status === "ready" ? "not_run" : x.status;
        return { step: id, node: x.node.id, status: st as StepView["status"], attempts: x.attempt, ...(x.startedAt !== undefined ? { startedAt: x.startedAt } : {}), ...(x.endedAt !== undefined ? { endedAt: x.endedAt } : {}), ...(x.firstSeq !== undefined ? { firstSeq: x.firstSeq, lastSeq: x.lastSeq! } : {}), ...(x.wait ? { waitingOn: x.wait, deadline: x.deadline ?? null } : {}), ...(x.error ? { error: x.error } : {}) };
      });
      for (const n of s.graph.nodes) if (!s.steps.has(n.id)) steps.push({ step: n.id, node: n.id, status: "not_run", attempts: 0 });
      return { index: idx, graph: s.graph, input: s.input, steps, lastSeq: s.lastSeq };
    },
    async listRunEvents(run: RunId, afterSeq?: number, limit?: number) { return o.store.read(run, afterSeq, limit); },
    async getPayload(run: RunId, seq: number): Promise<Json> {
      const [e] = await o.store.read(run, seq - 1, 1);
      if (!e || e.seq !== seq) throw new Error(`run ${run} has no entry ${seq}: not found`);
      switch (e.type) {
        case "step_started": return e.input as Json;
        case "step_done": return e.outputs as Json;
        case "run_started": return e.input as Json;
        case "signal_received": return e.signal.payload ?? null;
        default: return null;
      }
    },
    watchRun(): AsyncIterable<JournalEntry> { throw new Error("not in the stand-in"); },
    async exportJournal(run: RunId) {
      const entries = await o.store.read(run);
      return [JSON.stringify({ format: JOURNAL_FORMAT, run }), ...entries.map((e) => JSON.stringify(e))].join("\n") + "\n";
    },
    async retryStep() { throw new Error("not in the stand-in"); },
    async resetToNode() { throw new Error("not in the stand-in"); },
    async settled(run: RunId) {
      for (;;) {
        const set = inflight.get(run);
        if (!set || set.size === 0) return;
        await Promise.allSettled([...set]);
      }
    },
  };
  return api;
}
