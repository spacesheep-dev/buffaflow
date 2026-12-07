// Resume of a 100,000-entry run on Postgres (PGlite, in this process): a new backend and a new engine wake it.
// `node packages/store-postgres/bench/resume-100k.ts`. The same run as bench/resume-100k.ts at the repo root.
import { PGlite } from "@electric-sql/pglite";
import { createEngine, replay, FakeClock, countingIds, testNodeTypes, type EngineOptions, type Graph, type JournalEntry, type StepRequest, type StepResult } from "@graph-engine/core";
import { openPostgres } from "../src/index.ts";

const body = ["a", "b", "c", "d"];
const w = (from: string, port: string, to: string) => ({ from: { node: from, port }, to: { node: to, port: "run" } });
const g = {
  version: "1",
  nodes: [{ id: "ev", type: "test.event" }, { id: "f", type: "flow.for_each", values: { concurrency: 50 } }, ...body.map((id) => ({ id, type: "test.action" })), { id: "w", type: "test.action" }],
  wires: [w("ev", "then", "f"), { from: { node: "ev", port: "items" }, to: { node: "f", port: "items" } }, w("f", "each", "a"), w("a", "then", "b"), w("b", "then", "c"), w("c", "then", "d"), w("f", "done", "w")],
} as unknown as Graph;
const host = {
  nodeType: testNodeTypes(),
  cancelJob: async () => {},
  runStep: async (req: StepRequest): Promise<StepResult> => (req.step === "w" ? { wait: { on: "event", match: { name: "go" }, timeout: "300d" } } : { done: {} }),
};
const med = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1]!;

const db = await PGlite.create();
const open = () => openPostgres(db, { schema: "bench", listen: false, sweepMs: 0 });
const mk = (b: Awaited<ReturnType<typeof open>>) =>
  createEngine({ store: b.store, lock: b.lock, timer: { wakeAt: async () => {}, clear: async () => {} }, clock: new FakeClock(), ids: countingIds(), host } as EngineOptions);

const first = await open();
const e = mk(first);
const t0 = performance.now();
const { run } = await e.start({ scope: "s", workflow: "w", graph: g, input: { items: Array.from({ length: 10_000 }, (_, i) => i) } });
await (e as unknown as { settled(run: string): Promise<void> }).settled(run);
const built = performance.now() - t0;
const last = await first.store.lastSeq(run);
const row = await first.store.getIndex(run);
await first.close();

const read: number[] = [], apply: number[] = [], wake: number[] = [];
for (let i = 0; i < 7; i++) {
  const b = await open();
  let t = performance.now();
  const entries: JournalEntry[] = [];
  for (let seq = 0; seq < last; ) {
    const page = await b.store.read(run, seq, 2000);
    if (!page.length) break;
    for (const x of page) entries.push(x);
    seq = page[page.length - 1]!.seq;
  }
  read.push(performance.now() - t);
  t = performance.now();
  replay(entries);
  apply.push(performance.now() - t);
  const e2 = mk(b);
  t = performance.now();
  await e2.wake(run);
  wake.push(performance.now() - t);
  await b.close();
}
console.log(`pglite   ${last} entries (${row?.status}, built in ${built.toFixed(0)} ms)  wake(new engine) ${med(wake).toFixed(0)} ms = ${((med(wake) / last) * 1000).toFixed(2)} us/entry | read+parse ${med(read).toFixed(0)} ms | apply ${med(apply).toFixed(0)} ms`);
await db.close();
