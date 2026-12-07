// A small reference engine, for the fuzz harness only: docs/semantics.md read for the graphs the generator makes
// (one event, actions, router, for_each, join with one arriving branch, wait; retries, unknown outcomes, signals).
// It exists so the driver, the oracle and the checks are proven end to end before core's engine runs, and as a
// second opinion when core and the oracle disagree. It is not core and nothing ships it.

import {
  STORE_INLINE_LIMIT,
  JOURNAL_FORMAT,
  EVENTS_PAGE_MAX,
  type BlobRef,
  type EngineApi,
  type EngineOptions,
  type Graph,
  type GraphNode,
  type JournalEntry,
  type Json,
  type NewEntry,
  type RunId,
  type RunIndexRow,
  type Signal,
  type StepId,
  type StepRequest,
  type StepResult,
  type WaitSpec,
} from "../../src/index.ts";
import { FLOW, FOR_EACH, ROUTER, WAIT, isFlow } from "./dialect.ts";

type Status = "ready" | "running" | "waiting" | "asking" | "retry" | "closed";

interface Step {
  id: StepId;
  node: string;
  place: string; // "" or "f3[0]." …
  status: Status;
  attempt: number;
  input: Record<string, Json>;
  outputs?: Record<string, Json>;
  waitSpec?: WaitSpec;
  deadline?: number | null;
  retryAt?: number;
  resume?: StepRequest["resume"];
  order: number;
}

interface State {
  run: RunId;
  graph: Graph;
  scope: string;
  workflow: string;
  startedAt: number;
  input: Json;
  steps: Map<StepId, Step>;
  signals: Map<string, { signal: Signal; taken: boolean; order: number }>;
  ended?: "done" | "failed" | "cancelled";
  endedAt?: number;
  lastSeq: number;
  order: number;
  doneCount: number;
}

const DUR = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/;
export function ms(d: string): number {
  const m = DUR.exec(d);
  if (!m) throw new Error(`bad duration ${d}`);
  const n = Number(m[1]);
  return n * { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "ms" | "s" | "m" | "h" | "d"];
}

const isRef = (v: unknown): v is BlobRef => !!v && typeof v === "object" && typeof (v as BlobRef).blob === "string" && "bytes" in (v as object);

function contains(payload: Json | undefined, where: Record<string, Json> | undefined): boolean {
  if (!where) return true;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  return Object.entries(where).every(([k, v]) => JSON.stringify((payload as Record<string, Json>)[k]) === JSON.stringify(v));
}

export function createModelEngine(o: EngineOptions): EngineApi & { settled(run: RunId): Promise<void> } {
  const { store, clock, lock, host, timer } = o;
  const inFlight = new Map<RunId, Set<string>>();
  const pending = new Map<RunId, number>();
  const waiters = new Map<RunId, { ok: () => void; no: (e: unknown) => void }[]>();
  const failures = new Map<RunId, unknown>();

  // ---------- replay ----------

  function apply(st: State, e: JournalEntry): void {
    st.lastSeq = e.seq;
    const get = (id: StepId) => st.steps.get(id);
    const ready = (ids: StepId[]) => {
      for (const id of ids) {
        if (st.steps.has(id)) continue;
        const { node, place } = split(id);
        st.steps.set(id, { id, node, place, status: "ready", attempt: 0, input: {}, order: st.order++ });
      }
    };
    switch (e.type) {
      case "run_started":
        Object.assign(st, { run: e.run, graph: e.graph, scope: e.scope, startedAt: e.at, input: e.input });
        break;
      case "step_started": {
        const s = get(e.step) ?? (st.steps.set(e.step, { ...split(e.step), id: e.step, status: "ready", attempt: 0, input: {}, order: st.order++ }), get(e.step)!);
        s.status = "running";
        s.attempt = e.attempt;
        s.input = isRef(e.input) ? s.input : e.input;
        s.resume = undefined;
        break;
      }
      case "step_done": {
        const s = get(e.step)!;
        s.status = "closed";
        s.outputs = isRef(e.outputs) ? { __blob: e.outputs as unknown as Json } : e.outputs;
        st.doneCount++;
        ready(e.next);
        break;
      }
      case "step_waiting": {
        const s = get(e.step)!;
        if (s.status !== "asking") s.status = "waiting";
        s.waitSpec = e.wait;
        s.deadline = e.deadline;
        break;
      }
      case "step_failed": {
        const s = get(e.step)!;
        const t = e.then;
        if ("retryAt" in t) {
          s.status = "retry";
          s.retryAt = t.retryAt;
        } else if ("ask" in t) s.status = "asking";
        else {
          s.status = "closed";
          s.outputs = { error: e.message };
          if ("port" in t) ready(t.next);
        }
        break;
      }
      case "signal_received":
        st.signals.set(e.signal.id, { signal: e.signal, taken: false, order: st.order++ });
        break;
      case "signal_taken": {
        const sig = st.signals.get(e.signalId)!;
        sig.taken = true;
        const s = get(e.step)!;
        if (s.status === "asking") break; // the answer's own entries say what happens
        s.status = "running";
        s.resume = { signal: sig.signal };
        break;
      }
      case "step_timed_out": {
        const s = get(e.step)!;
        if (e.port !== null || isFlow(nodeType(st, s.node))) {
          s.status = "closed";
          ready(e.next);
        } else {
          s.status = "running";
          s.resume = { timedOut: true };
        }
        break;
      }
      case "run_ended":
        st.ended = e.status;
        st.endedAt = e.at;
        break;
      default:
        break;
    }
  }

  function split(id: StepId): { node: string; place: string } {
    const i = id.lastIndexOf(".");
    const last = i < 0 ? id : id.slice(i + 1);
    return { node: last.replace(/\[\d+\]$/, ""), place: i < 0 ? "" : id.slice(0, i + 1) };
  }
  const nodeType = (st: State, node: string) => st.graph.nodes.find((n) => n.id === node)?.type ?? "";
  const nodeOf = (st: State, node: string) => st.graph.nodes.find((n) => n.id === node)!;

  const blob = async (ref: BlobRef) => JSON.parse(new TextDecoder().decode(await store.getBlob(ref))) as Record<string, Json>;

  async function load(run: RunId): Promise<State> {
    const entries = await store.read(run);
    const st: State = { run, graph: { nodes: [], wires: [], version: "" }, scope: "", workflow: "", startedAt: 0, input: null, steps: new Map(), signals: new Map(), lastSeq: 0, order: 0, doneCount: 0 };
    for (const e of entries) apply(st, e);
    // outputs and inputs kept as blobs: read them back
    for (const e of entries) {
      const s = "step" in e ? st.steps.get(e.step) : undefined;
      if (!s) continue;
      if (e.type === "step_done" && isRef(e.outputs) && s.outputs && "__blob" in s.outputs) s.outputs = await blob(e.outputs);
      if (e.type === "step_started" && isRef(e.input)) s.input = await blob(e.input);
    }
    const row = await store.getIndex(run);
    st.workflow = row?.workflow ?? "";
    return st;
  }

  // ---------- one transaction ----------

  class Tx {
    st: State;
    out: NewEntry[] = [];
    toCall: Step[] = [];
    constructor(st: State) {
      this.st = st;
    }
    now() {
      return clock.now();
    }
    async add(e: NewEntry): Promise<void> {
      const big = async (v: Json | undefined): Promise<Json | BlobRef> => {
        if (v === undefined) return {};
        const text = JSON.stringify(v);
        return text.length > STORE_INLINE_LIMIT ? store.putBlob(new TextEncoder().encode(text)) : v;
      };
      let w = e;
      if (e.type === "step_done") w = { ...e, outputs: (await big(e.outputs as Json)) as Record<string, Json> | BlobRef };
      if (e.type === "step_started") w = { ...e, input: (await big(e.input as Json)) as Record<string, Json> | BlobRef };
      const numbered = { ...w, seq: this.st.lastSeq + 1 } as JournalEntry;
      this.out.push(w);
      apply(this.st, numbered);
      // keep real values in memory even when the journal holds a ref
      if (e.type === "step_done") this.st.steps.get(e.step)!.outputs = e.outputs as Record<string, Json>;
      if (e.type === "step_started") this.st.steps.get(e.step)!.input = e.input as Record<string, Json>;
    }

    targets(s: Step, port: string): StepId[] {
      return this.st.graph.wires.filter((w) => w.from.node === s.node && w.from.port === port && !(nodeType(this.st, w.from.node) === FLOW.forEach && port === FOR_EACH.bodyPort)).map((w) => s.place + w.to.node);
    }

    /** next for a closing step: its targets, plus what finishing its iteration(s) starts. */
    nextFor(s: Step, targets: StepId[]): StepId[] {
      const next = [...targets];
      let place = s.place;
      const closing = new Set([s.id]);
      while (place !== "") {
        const open = [...this.st.steps.values()].some((x) => x.status !== "closed" && !closing.has(x.id) && x.id.startsWith(place)) || next.some((n) => n.startsWith(place));
        if (open) break;
        // the iteration `place` = "<outer>F[i]." is finished
        const iter = place.slice(0, -1);
        const m = /^(.*?)([a-z][a-z0-9_]*)\[(\d+)\]$/.exec(iter)!;
        const outer = m[1]!;
        const f = m[2]!;
        const fStep = this.st.steps.get(outer + f)!;
        const items = (fStep.input[FOR_EACH.listKey] as Json[]) ?? [];
        const started = items.findIndex((_, i) => !this.st.steps.has(`${outer}${f}[${i}]`) && !next.includes(`${outer}${f}[${i}]`));
        if (started >= 0) {
          next.push(`${outer}${f}[${started}]`);
          break;
        }
        const allDone = items.every((_, i) => {
          const p = `${outer}${f}[${i}].`;
          if (p === place) return true;
          // an item made ready but not run yet is only its own step, which is outside its place
          if (this.st.steps.get(`${outer}${f}[${i}]`)?.status !== "closed") return false;
          return ![...this.st.steps.values()].some((x) => x.status !== "closed" && !closing.has(x.id) && x.id.startsWith(p));
        });
        if (!allDone) break;
        next.push(...this.targets(fStep, FOR_EACH.donePort));
        closing.add(fStep.id);
        place = outer;
      }
      return next;
    }

    resolveInput(s: Step): Record<string, Json> {
      const node = nodeOf(this.st, s.node);
      const input: Record<string, Json> = { ...(node.values ?? {}) };
      for (const w of this.st.graph.wires.filter((x) => x.to.node === s.node)) {
        if (isExec(this.st, w.from.node, w.from.port)) continue;
        // the source's step in the reader's place, or an enclosing one
        let place = s.place;
        for (;;) {
          const src = this.st.steps.get(place + w.from.node);
          if (src?.status === "closed" && src.outputs && w.from.port in src.outputs) {
            input[w.to.port] = src.outputs[w.from.port]!;
            break;
          }
          if (place === "") break;
          place = place.slice(0, place.slice(0, -1).lastIndexOf(".") + 1);
        }
      }
      return input;
    }

    async close(s: Step, outputs: Record<string, Json>, port: string): Promise<void> {
      await this.add({ type: "step_done", at: this.now(), step: s.id, outputs, port, next: this.nextFor(s, this.targets(s, port)) });
    }

    async failForGood(s: Step, message: string, attempt: number): Promise<void> {
      const failedWired = this.targets(s, "failed");
      if (this.st.graph.wires.some((w) => w.from.node === s.node && w.from.port === "failed")) {
        await this.add({ type: "step_failed", at: this.now(), step: s.id, attempt, message, then: { port: "failed", next: this.nextFor(s, failedWired) } });
      } else {
        await this.add({ type: "step_failed", at: this.now(), step: s.id, attempt, message, then: { runFails: true } });
        await this.add({ type: "run_ended", at: this.now(), status: "failed", reason: `${s.id}: ${message}` });
      }
    }

    /** Run every ready step: flow nodes now, host steps get step_started and are called after. */
    async advance(): Promise<void> {
      for (let guard = 0; guard < 100_000 && !this.st.ended; guard++) {
        const ready = [...this.st.steps.values()].filter((s) => s.status === "ready").sort((a, b) => a.order - b.order)[0];
        if (!ready) break;
        await this.startStep(ready);
      }
      if (!this.st.ended && ![...this.st.steps.values()].some((s) => s.status !== "closed")) {
        await this.add({ type: "run_ended", at: this.now(), status: "done" });
      }
    }

    async startStep(s: Step): Promise<void> {
      const node = nodeOf(this.st, s.node);
      const input = this.resolveInput(s);
      const iter = /\[(\d+)\]$/.exec(s.id);
      if (node.type === FLOW.forEach && iter) {
        // an iteration step F[i]
        const f = this.st.steps.get(s.place + s.node)!;
        const i = Number(iter[1]);
        const item = ((f.input[FOR_EACH.listKey] as Json[]) ?? [])[i] ?? null;
        await this.add({ type: "step_started", at: this.now(), step: s.id, node: s.node, input: {}, key: `${this.st.run}/${s.id}`, attempt: 1 });
        const body = this.st.graph.wires.filter((w) => w.from.node === s.node && w.from.port === FOR_EACH.bodyPort).map((w) => `${s.id}.${w.to.node}`);
        await this.add({ type: "step_done", at: this.now(), step: s.id, outputs: { item, index: i }, port: FOR_EACH.bodyPort, next: body.length ? body : this.nextFor(s, []) });
        return;
      }
      await this.add({ type: "step_started", at: this.now(), step: s.id, node: s.node, input, key: `${this.st.run}/${s.id}`, attempt: s.attempt + 1 });
      switch (node.type) {
        case FLOW.router: {
          const routes = (input.routes as { port: string; when?: { equals?: Json } }[]) ?? [];
          const v = input[ROUTER.valueInput];
          const hit = routes.find((r) => !r.when || JSON.stringify(r.when.equals) === JSON.stringify(v));
          const port = hit?.port ?? ROUTER.elsePort;
          return this.close(s, { value: v ?? null, route: port }, port);
        }
        case FLOW.forEach: {
          const items = (input[FOR_EACH.listKey] as Json[]) ?? [];
          const conc = Number(input[FOR_EACH.concurrencyKey] ?? 1);
          if (items.length === 0) return this.close(s, { count: 0 }, FOR_EACH.donePort);
          const first = items.slice(0, conc).map((_, i) => `${s.id}[${i}]`);
          return void (await this.add({ type: "step_done", at: this.now(), step: s.id, outputs: { count: items.length }, port: FOR_EACH.bodyPort, next: first }));
        }
        case FLOW.join:
          return this.close(s, { arrived: [] }, "then");
        case FLOW.wait: {
          if (typeof input.duration === "string") {
            const until = this.now() + ms(input.duration);
            return void (await this.add({ type: "step_waiting", at: this.now(), step: s.id, wait: { on: "time", until }, deadline: until }));
          }
          const wait: WaitSpec = { on: "event", match: { name: String(input.event) }, timeout: String(input.timeout) };
          await this.add({ type: "step_waiting", at: this.now(), step: s.id, wait, deadline: this.now() + ms(wait.timeout!) });
          return this.takeBuffered(this.st.steps.get(s.id)!);
        }
        default:
          this.toCall.push(this.st.steps.get(s.id)!);
      }
    }

    async takeBuffered(s: Step): Promise<void> {
      const sigs = [...this.st.signals.values()].filter((x) => !x.taken).sort((a, b) => a.order - b.order);
      for (const x of sigs) if (await this.offer(s, x.signal)) return;
    }

    /** A signal to a waiting step: take it if it matches. */
    async offer(s: Step, sig: Signal): Promise<boolean> {
      const m = s.waitSpec?.match;
      if (!m || s.waitSpec?.on === "time" || sig.name !== m.name || !contains(sig.payload, m.where)) return false;
      if (s.status === "asking") {
        const d = (sig.payload as Record<string, Json>).decision;
        if (d !== "retry" && d !== "skip" && d !== "fail") return false;
        await this.add({ type: "signal_taken", at: this.now(), signalId: sig.id, step: s.id });
        if (d === "skip") await this.close(s, {}, "then");
        else if (d === "fail") await this.failForGood(s, "a person chose fail", s.attempt);
        else {
          await this.add({ type: "step_started", at: this.now(), step: s.id, node: s.node, input: s.input, key: `${this.st.run}/${s.id}`, attempt: s.attempt + 1 });
          this.toCall.push(s);
        }
        return true;
      }
      if (s.status !== "waiting") return false;
      await this.add({ type: "signal_taken", at: this.now(), signalId: sig.id, step: s.id });
      if (isFlow(nodeType(this.st, s.node))) await this.close(s, { payload: sig.payload ?? null, signal: sig.id }, WAIT.thenPort);
      else this.toCall.push(s);
      return true;
    }

    /** Deadlines and retries that are due. */
    async due(): Promise<void> {
      const now = this.now();
      for (const s of [...this.st.steps.values()].sort((a, b) => a.order - b.order)) {
        if (this.st.ended) return;
        if (s.status === "retry" && s.retryAt! <= now) {
          await this.add({ type: "step_started", at: now, step: s.id, node: s.node, input: s.input, key: `${this.st.run}/${s.id}`, attempt: s.attempt + 1 });
          this.toCall.push(s);
        } else if ((s.status === "waiting" || s.status === "asking") && s.deadline != null && s.deadline <= now) {
          const flow = isFlow(nodeType(this.st, s.node));
          if (s.waitSpec?.on === "time") await this.close(s, {}, WAIT.thenPort);
          else if (s.status === "asking") {
            await this.add({ type: "step_timed_out", at: now, step: s.id, port: null, next: [] });
            await this.failForGood(s, "no answer in 7 days", s.attempt);
          } else if (flow) {
            const wired = this.st.graph.wires.some((w) => w.from.node === s.node && w.from.port === WAIT.timeoutPort);
            if (wired) await this.add({ type: "step_timed_out", at: now, step: s.id, port: "timeout", next: this.nextFor(s, this.targets(s, WAIT.timeoutPort)) });
            else {
              await this.add({ type: "step_timed_out", at: now, step: s.id, port: null, next: [] });
              await this.failForGood(s, "timed out waiting on event", s.attempt);
            }
          } else {
            await this.add({ type: "step_timed_out", at: now, step: s.id, port: null, next: [] });
            this.toCall.push(s);
          }
        }
      }
    }

    async answer(s: Step, r: StepResult): Promise<void> {
      const node = nodeOf(this.st, s.node);
      if ("done" in r) return this.close(s, r.done.outputs ?? {}, r.done.port ?? "then");
      if ("wait" in r) {
        const deadline = r.wait.on === "time" ? r.wait.until! : this.now() + ms(r.wait.timeout!);
        await this.add({ type: "step_waiting", at: this.now(), step: s.id, wait: r.wait, deadline });
        return this.takeBuffered(this.st.steps.get(s.id)!);
      }
      const f = r.failed;
      if (f.unknownOutcome) {
        await this.add({ type: "step_failed", at: this.now(), step: s.id, attempt: s.attempt, message: f.message, then: { ask: true } });
        const wait: WaitSpec = { on: "answer", match: { name: "answer", where: { step: s.id } }, timeout: "7d" };
        await this.add({ type: "step_waiting", at: this.now(), step: s.id, wait, deadline: this.now() + ms("7d") });
        return this.takeBuffered(this.st.steps.get(s.id)!);
      }
      const max = node.retry?.maxAttempts ?? 1;
      if (f.retryable !== false && s.attempt < max) {
        const init = ms(node.retry?.initialInterval ?? "1s");
        const cap = ms(node.retry?.maxInterval ?? "5m");
        const delay = Math.min(init * (node.retry?.backoff ?? 2) ** (s.attempt - 1), cap);
        return void (await this.add({ type: "step_failed", at: this.now(), step: s.id, attempt: s.attempt, message: f.message, then: { retryAt: this.now() + delay } }));
      }
      return this.failForGood(s, f.message, s.attempt);
    }
  }

  function isExec(st: State, node: string, port: string): boolean {
    const n = nodeOf(st, node);
    if (n.type === FLOW.router) return port !== "value" && port !== "route";
    const t = host.nodeType(n.type);
    return !!t?.outputs.find((p) => p.name === port)?.execution;
  }

  async function commit(tx: Tx, expect: number): Promise<void> {
    const st = tx.st;
    if (tx.out.length) {
      await store.append(st.run, tx.out, expect);
      await writeIndex(st);
      o.onAppend?.(st.run, []);
    }
    // the run's one timer
    let next = Infinity;
    if (!st.ended)
      for (const s of st.steps.values()) {
        if (s.status === "retry") next = Math.min(next, s.retryAt!);
        if ((s.status === "waiting" || s.status === "asking") && s.deadline != null) next = Math.min(next, s.deadline);
      }
    if (next === Infinity) await timer.clear(st.run);
    else await timer.wakeAt(st.run, next);
  }

  async function writeIndex(st: State): Promise<void> {
    const open = [...st.steps.values()].filter((s) => s.status !== "closed");
    const waiting = open.length > 0 && open.every((s) => s.status === "waiting" || s.status === "asking");
    const row: RunIndexRow = {
      run: st.run,
      scope: st.scope,
      workflow: st.workflow,
      graphVersion: st.graph.version,
      status: st.ended ?? (waiting ? "waiting" : "running"),
      startedAt: st.startedAt,
      updatedAt: clock.now(),
      steps: st.doneCount,
      ...(st.endedAt !== undefined ? { endedAt: st.endedAt } : {}),
    };
    await store.putIndex(row);
  }

  /** One transaction: lock, replay, decide, one append, release; then call the host for what it started. */
  async function transact(run: RunId, decide: (tx: Tx) => Promise<void>): Promise<void> {
    const calls = await lock.withRun(run, async () => {
      const st = await load(run);
      const expect = st.lastSeq;
      const tx = new Tx(st);
      if (!st.ended) {
        await decide(tx);
        if (!st.ended) await tx.advance();
      }
      await commit(tx, expect);
      return { st, steps: tx.toCall };
    });
    for (const s of calls.steps) dispatch(calls.st, s);
  }

  function track(run: RunId, p: Promise<void>): void {
    pending.set(run, (pending.get(run) ?? 0) + 1);
    p.catch((e) => failures.set(run, e)).finally(() => {
      pending.set(run, pending.get(run)! - 1);
      if (pending.get(run) === 0) {
        const err = failures.get(run);
        failures.delete(run);
        for (const w of waiters.get(run) ?? []) (err ? w.no(err) : w.ok());
        waiters.delete(run);
      }
    });
  }

  function dispatch(st: State, s: Step): void {
    const flight = inFlight.get(st.run) ?? new Set<string>();
    inFlight.set(st.run, flight);
    const tag = `${s.id}#${s.attempt}`;
    if (flight.has(tag)) return;
    flight.add(tag);
    const node = nodeOf(st, s.node);
    const t = host.nodeType(node.type);
    const req: StepRequest = {
      run: st.run,
      step: s.id,
      node,
      input: s.input,
      key: `${st.run}/${s.id}`,
      attempt: s.attempt,
      deadline: clock.now() + ms(node.timeout ?? t?.timeout ?? "60s"),
      scope: st.scope,
      ...(s.resume ? { resume: s.resume } : {}),
    };
    track(
      st.run,
      (async () => {
        let r: StepResult;
        try {
          r = await host.runStep(req);
        } catch (e) {
          r = { failed: { message: String(e), retryable: true } };
        } finally {
          flight.delete(tag);
        }
        await transact(st.run, async (tx) => {
          const cur = tx.st.steps.get(s.id);
          if (!cur || cur.status !== "running" || cur.attempt !== s.attempt) return; // a late or duplicate answer
          await tx.answer(cur, r);
        });
      })(),
    );
  }

  const api: EngineApi & { settled(run: RunId): Promise<void> } = {
    async start(req) {
      if (req.startKey) {
        const held = await store.claimStartKey(req.scope, req.startKey, "");
        if (held) return { run: held, existing: true };
      }
      const run = o.ids.run();
      const now = clock.now();
      const types: Record<string, string> = {};
      for (const n of req.graph.nodes) types[n.type] = host.nodeType(n.type)?.version ?? "";
      const event = req.graph.nodes.find((n) => host.nodeType(n.type)?.kind === "event") as GraphNode;
      const input = req.input ?? {};
      const outputs = (input && typeof input === "object" && !Array.isArray(input) ? input : { value: input }) as Record<string, Json>;
      await store.putIndex({ run, scope: req.scope, workflow: req.workflow ?? "", graphVersion: req.graph.version, status: "running", startedAt: now, updatedAt: now, steps: 0 });
      const st: State = { run, graph: req.graph, scope: req.scope, workflow: req.workflow ?? "", startedAt: now, input, steps: new Map(), signals: new Map(), lastSeq: 0, order: 0, doneCount: 0 };
      const tx = new Tx(st);
      await lock.withRun(run, async () => {
        await tx.add({ type: "run_started", at: now, format: JOURNAL_FORMAT, run, scope: req.scope, graph: req.graph, input, nodeTypes: types });
        await tx.add({ type: "step_started", at: now, step: event.id, node: event.id, input: {}, key: `${run}/${event.id}`, attempt: 1 });
        await tx.close(st.steps.get(event.id)!, outputs, "then");
        await tx.advance();
        await commit(tx, 0);
      });
      for (const s of tx.toCall) dispatch(st, s);
      return { run, existing: false };
    },
    async signal(run, sig) {
      if ((await store.lastSeq(run)) === 0) throw new Error(`no run ${run}`);
      await transact(run, async (tx) => {
        if (tx.st.signals.has(sig.id)) return;
        await tx.add({ type: "signal_received", at: tx.now(), signal: sig });
        const waiting = [...tx.st.steps.values()].filter((s) => s.status === "waiting" || s.status === "asking").sort((a, b) => a.order - b.order);
        for (const s of waiting) if (await tx.offer(s, sig)) return;
      });
    },
    async cancel(run, reason) {
      await transact(run, async (tx) => void (await tx.add({ type: "run_ended", at: tx.now(), status: "cancelled", reason })));
    },
    async wake(run) {
      if ((await store.lastSeq(run)) === 0) return;
      let st: State | undefined;
      await transact(run, async (tx) => {
        await tx.due();
        st = tx.st;
      });
      // steps running in the journal but not in flight here: call the host again (no new entry)
      if (st && !st.ended) for (const s of st.steps.values()) if (s.status === "running" && !isFlow(nodeType(st, s.node))) dispatch(st, s);
    },
    async settled(run) {
      if (!pending.get(run)) return;
      return new Promise((ok, no) => waiters.set(run, [...(waiters.get(run) ?? []), { ok, no }]));
    },
    listRuns: (q) => store.listRuns(q),
    async getRun(run) {
      if ((await store.lastSeq(run)) === 0) return undefined;
      const st = await load(run);
      const index = (await store.getIndex(run))!;
      return { index, graph: st.graph, input: st.input, steps: [], lastSeq: st.lastSeq };
    },
    listRunEvents: (run, after, limit) => store.read(run, after, Math.min(limit ?? EVENTS_PAGE_MAX, EVENTS_PAGE_MAX)),
    async getPayload(run, seq) {
      const [e] = await store.read(run, seq - 1, 1);
      if (!e) return null;
      const v = e.type === "step_done" ? e.outputs : e.type === "step_started" ? e.input : e.type === "run_started" ? e.input : null;
      if (isRef(v)) return JSON.parse(new TextDecoder().decode(await store.getBlob(v))) as Json;
      return (v ?? null) as Json;
    },
    watchRun() {
      throw new Error("not in the model");
    },
    async exportJournal(run) {
      const entries = await store.read(run);
      return [JSON.stringify({ format: JOURNAL_FORMAT, run }), ...entries.map((e) => JSON.stringify(e))].join("\n") + "\n";
    },
    async *exportJournalPages(run) {
      yield JSON.stringify({ format: JOURNAL_FORMAT, run }) + "\n";
      for (const e of await store.read(run)) yield JSON.stringify(e) + "\n";
    },
    async retryStep() {
      throw new Error("not in the model");
    },
    async resetToNode() {
      throw new Error("not in the model");
    },
  };
  return api;
}
