// How much memory a run's state takes when its steps carry big payloads: 1,000 items x 4 steps, each step's output
// about 15 KB (just under what an entry keeps inline). `node bench/state-payloads.ts [wired] [case]`: `wired` also
// passes each output to the next step's input; one case a process gives a clean heap reading, e.g.
// `node bench/state-payloads.ts wired "15 KB string"`.
import v8 from "node:v8";
import { createEngine, createMemoryBackend, FakeClock, countingIds, testNodeTypes, type Graph } from "../packages/core/src/index.ts";
v8.setFlagsFromString("--expose-gc");
const gc = (await import("node:vm")).runInNewContext("gc") as () => void;
const w = (from: string, port: string, to: string) => ({ from: { node: from, port }, to: { node: to, port: "run" } });
const body = ["b0", "b1", "b2", "b3"];
const g = { version: "1", nodes: [{ id: "ev", type: "test.event" }, { id: "f", type: "flow.for_each", values: { concurrency: 50 } }, ...body.map((id) => ({ id, type: "big.action" })), { id: "w", type: "test.action" }],
  wires: [w("ev", "then", "f"), { from: { node: "ev", port: "items" }, to: { node: "f", port: "items" } }, w("f", "each", "b0"), ...body.slice(1).map((id, i) => w(body[i]!, "then", id)), w("f", "done", "w"), ...(process.argv[2] === "wired" ? body.slice(1).map((id, i) => ({ from: { node: body[i]!, port: "value" }, to: { node: id, port: "in" } })) : [])] } as unknown as Graph;
const MB = (n: number) => (n / 1048576).toFixed(1);
for (const [name, out] of [["small {}", () => ({})], ["15 KB string", (i: number) => ({ value: String(i).padEnd(15000, "x") })], ["15 KB of numbers", (i: number) => ({ value: Array.from({ length: 2100 }, (_, k) => 100000 + ((i + k) % 899999)) })], ["15 KB of small objects", (i: number) => ({ value: Array.from({ length: 300 }, (_, k) => ({ id: i + k, name: "customer " + k, ok: true, tag: "abc" })) })]] as const) {
  if (!name.startsWith(process.argv[3] ?? "")) continue;
  let n = 0;
  const host = { nodeType: testNodeTypes({ "big.action": { inputs: [{ name: "run", execution: true }, { name: "in" }] as any, outputs: [{ name: "then", execution: true }, { name: "failed", execution: true }, { name: "timeout", execution: true }, { name: "value" }] as any } }), cancelJob: async () => {}, runStep: async (req: any) => (req.step === "w" ? { wait: { on: "event", match: { name: "go" }, timeout: "300d" } } : { done: { outputs: (out as any)(n++) } }) } as any;
  const mk = (b: any) => createEngine({ store: b.store, lock: b.lock, timer: { wakeAt: async () => {}, clear: async () => {} }, clock: new FakeClock(), ids: countingIds(), host } as any);
  const b = createMemoryBackend({});
  const e = mk(b);
  const { run } = await e.start({ scope: "s", workflow: "w", graph: g, input: { items: Array.from({ length: 1000 }, (_, i) => i) } });
  await (e as any).settled(run);
  const last = await b.store.lastSeq(run);
  const journal = (b.store as any).journalBytes(run) as number;
  gc(); gc();
  const h0 = process.memoryUsage().heapUsed;
  const e2 = mk(b);
  await e2.wake(run);
  gc(); gc();
  const state = process.memoryUsage().heapUsed - h0;
  const view = JSON.stringify(await e2.getRun(run)).length;
  console.log(`${name.padEnd(24)} ${last} entries, journal ${MB(journal)} MB, state ${MB(state)} MB = ${(state / journal).toFixed(2)} x journal, getRun ${MB(view)} MB, `);
}
