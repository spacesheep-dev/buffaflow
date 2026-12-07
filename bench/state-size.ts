// How much memory a run's state takes, and how big getRun's answer is, by journal size (Node; same V8 as workerd).
import v8 from "node:v8";
import { createEngine, createMemoryBackend, FakeClock, countingIds, testNodeTypes, type Graph } from "../packages/core/src/index.ts";
v8.setFlagsFromString("--expose-gc");
const gc = (await import("node:vm")).runInNewContext("gc") as () => void;
const w = (from: string, port: string, to: string) => ({ from: { node: from, port }, to: { node: to, port: "run" } });
function graph(stepsPerItem: number): Graph {
  const body = Array.from({ length: stepsPerItem }, (_, i) => `b${i}`);
  return { version: "1", nodes: [{ id: "ev", type: "test.event" }, { id: "f", type: "flow.for_each", values: { concurrency: 50 } }, ...body.map((id) => ({ id, type: "test.action" })), { id: "w", type: "test.action" }],
    wires: [w("ev", "then", "f"), { from: { node: "ev", port: "items" }, to: { node: "f", port: "items" } }, w("f", "each", body[0]!), ...body.slice(1).map((id, i) => w(body[i]!, "then", id)), w("f", "done", "w")] } as unknown as Graph;
}
const host = { nodeType: testNodeTypes(), cancelJob: async () => {}, runStep: async (req: any) => (req.step === "w" ? { wait: { on: "event", match: { name: "go" }, timeout: "300d" } } : { done: {} }) } as any;
const mk = (b: any) => createEngine({ store: b.store, lock: b.lock, timer: { wakeAt: async () => {}, clear: async () => {} }, clock: new FakeClock(), ids: countingIds(), host } as any);
const MB = (n: number) => (n / 1048576).toFixed(1);
async function size(items: number, stepsPerItem: number) {
  const b = createMemoryBackend({});
  const e = mk(b);
  const { run } = await e.start({ scope: "s", workflow: "w", graph: graph(stepsPerItem), input: { items: Array.from({ length: items }, (_, i) => i) } });
  await (e as any).settled(run);
  const last = await b.store.lastSeq(run);
  const journal = (b.store as any).journalBytes(run) as number;
  gc(); gc();
  const h0 = process.memoryUsage().heapUsed;
  const e2 = mk(b);
  await e2.wake(run); // replays: e2 now holds the run's state
  gc(); gc();
  const state = process.memoryUsage().heapUsed - h0;
  const view = await e2.getRun(run);
  const viewBytes = JSON.stringify(view).length;
  const t = performance.now(); await e2.getRun(run); const viewMs = performance.now() - t;
  const all = await e2.listRunEvents(run, 0, 1e9).catch((err: Error) => err.message);
  console.log(`${String(items).padStart(6)} items x ${stepsPerItem} steps: ${last} entries, journal ${MB(journal)} MB, state in memory ${MB(state)} MB (${(state / last).toFixed(0)} B/entry), getRun ${view!.steps.length} steps = ${MB(viewBytes)} MB JSON in ${viewMs.toFixed(0)} ms, listRunEvents(no limit) ${Array.isArray(all) ? all.length + " entries" : all}`);
  return { last, state, viewBytes };
}
await size(10000, 1);
await size(10000, 4);
await size(10000, 10);
