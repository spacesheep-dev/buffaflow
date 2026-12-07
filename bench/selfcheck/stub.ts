// A toy engine and memory store, only to check the bench harness end to end (`node bench/run.ts --stub`) before the
// core lands. It walks the bench's own graphs (linear, for_each, a wait) and nothing else. Its numbers are not the
// engine's: run.ts never writes them to RESULTS.md.

import type {
  BlobRef, EngineApi, EngineOptions, Json, JournalEntry, ListRunsQuery, NewEntry, RunId, RunIndexRow, RunStore, StepId,
} from "../../packages/core/src/contract.ts";
import { ConflictError } from "../../packages/core/src/contract.ts";
import { ProcessLock } from "../doubles.ts";
import { PORTS } from "../graphs.ts";
import { load, type Loaded } from "../targets.ts";

class StubStore implements RunStore {
  journals = new Map<RunId, JournalEntry[]>();
  index = new Map<RunId, RunIndexRow>();
  async append(run: RunId, entries: NewEntry[], expectSeq: number): Promise<number> {
    const j = this.journals.get(run) ?? [];
    if (j.length !== expectSeq) throw new ConflictError(run, expectSeq, j.length);
    for (const e of entries) j.push(structuredClone({ ...e, seq: j.length + 1 }) as JournalEntry);
    this.journals.set(run, j);
    return j.length;
  }
  async read(run: RunId, afterSeq = 0, limit = Infinity) {
    return (this.journals.get(run) ?? []).slice(afterSeq, afterSeq + limit);
  }
  async lastSeq(run: RunId) {
    return this.journals.get(run)?.length ?? 0;
  }
  async putIndex(row: RunIndexRow) {
    this.index.set(row.run, { ...row });
  }
  async getIndex(run: RunId) {
    return this.index.get(run);
  }
  async listRuns(_q: ListRunsQuery) {
    return { runs: [...this.index.values()] };
  }
  async claimStartKey(_s: string, _k: string, run: RunId) {
    return run;
  }
  async putBlob(data: Uint8Array): Promise<BlobRef> {
    return { blob: "sha256:stub", bytes: data.length };
  }
  async getBlob(): Promise<Uint8Array> {
    return new Uint8Array();
  }
  async getSharedState() {
    return {};
  }
  async setSharedState() {}
}

function stubEngine(o: EngineOptions): EngineApi {
  const { store, clock, host, ids, lock } = o;
  const execNext = (g: Extract<JournalEntry, { type: "run_started" }>["graph"], node: string, port: string) =>
    g.wires.filter((w) => w.from.node === node && w.from.port === port).map((w) => w.to.node);

  async function drive(run: RunId) {
    const j = await store.read(run);
    const started = j[0] as Extract<JournalEntry, { type: "run_started" }>;
    const graph = started.graph;
    let seq = j.length;
    const done = new Set<StepId>();
    const ready: StepId[] = [];
    let steps = 0;
    for (const e of j) {
      if (e.type === "step_done") {
        done.add(e.step);
        steps++;
        ready.push(...e.next);
      }
      if (e.type === "step_waiting" || e.type === "run_ended") return;
    }
    if (seq === 1) ready.push(graph.nodes.find((n) => n.type === "bench.start")!.id);
    const pending = ready.filter((s) => !done.has(s));
    const put = async (entries: NewEntry[], status: RunIndexRow["status"]) => {
      seq = await store.append(run, entries, seq);
      await store.putIndex({ run, scope: started.scope, workflow: "", graphVersion: graph.version, status, startedAt: started.at, updatedAt: clock.now(), steps });
    };
    while (pending.length) {
      const step = pending.shift()!;
      const nodeId = step.replace(/\[\d+\]$/, "");
      const node = graph.nodes.find((n) => n.id === nodeId)!;
      const at = clock.now();
      if (node.type === "bench.start") {
        steps++;
        const next = execNext(graph, node.id, PORTS.then);
        await put([{ type: "step_done", at, step, outputs: { items: (started.input as { items?: Json }).items ?? [] }, port: "then", next }], "running");
        pending.push(...next);
        continue;
      }
      if (node.type === "flow.for_each") {
        steps++;
        const list = ((started.input as { items?: number[] }).items ?? []);
        const body = execNext(graph, node.id, PORTS.forEach.each);
        const next = list.flatMap((_, i) => body.map((b) => `${b}[${i}]`));
        await put([{ type: "step_done", at, step, outputs: {}, port: "each", next }], "running");
        pending.push(...next);
        continue;
      }
      const m = /\[(\d+)\]$/.exec(step);
      const input = { n: m ? Number(m[1]) : ((node.values?.n ?? 0) as Json) };
      const key = `${run}/${step}`;
      const res = await host.runStep({ run, step, node, input, key, attempt: 1, deadline: at + 60_000, scope: started.scope });
      if ("wait" in res) {
        await put([{ type: "step_started", at, step, node: node.id, input, key, attempt: 1 }, { type: "step_waiting", at, step, wait: res.wait, deadline: at + 366 * 86_400_000 }], "waiting");
        return;
      }
      if (!("done" in res)) throw new Error("stub: failed step");
      steps++;
      const next = m ? [] : execNext(graph, node.id, res.done.port ?? "then");
      await put([{ type: "step_started", at, step, node: node.id, input, key, attempt: 1 }, { type: "step_done", at, step, outputs: res.done.outputs ?? {}, port: res.done.port ?? "then", next }], "running");
      pending.push(...next);
    }
    await put([{ type: "run_ended", at: clock.now(), status: "done" }], "done");
  }

  const nope = async (): Promise<never> => {
    throw new Error("stub: not built");
  };
  return {
    async start(req) {
      const run = ids.run();
      await store.append(run, [{ type: "run_started", at: clock.now(), format: 1, run, scope: req.scope, graph: req.graph, input: req.input ?? null, nodeTypes: {} }], 0);
      await lock.withRun(run, () => drive(run));
      return { run, existing: false };
    },
    wake: (run) => lock.withRun(run, () => drive(run)),
    async exportJournal(run) {
      const j = await store.read(run);
      return [JSON.stringify({ format: 1, run }), ...j.map((e) => JSON.stringify(e))].join("\n") + "\n";
    },
    signal: nope, cancel: nope, listRuns: nope, getRun: nope, listRunEvents: nope, getPayload: nope, retryStep: nope, resetToNode: nope,
    watchRun: () => ({ [Symbol.asyncIterator]: () => ({ next: nope }) }),
    exportJournalPages: () => ({ [Symbol.asyncIterator]: () => ({ next: nope }) }),
  };
}

/** The toy engine over its own memory store, and over the real SQLite store when it's there. */
export async function loadStub(): Promise<Loaded> {
  const real = await load();
  return {
    createEngine: stubEngine,
    targets: [...real.targets.filter((t) => t.name === "sqlite"), {
      name: "memory",
      async open() {
        const env = { store: new StubStore(), lock: new ProcessLock(), diskBytes: () => undefined, reopen: async () => env, close: async () => {} };
        return env;
      },
    }],
    missing: [],
    core: new URL("../../packages/core/src/index.ts", import.meta.url).pathname,
  };
}
