// Resume of a 100,000-entry run (a For each over 10,000 items, four steps each, parked on a wait): a new engine wakes it.
// `node bench/resume-100k.ts`. Prints the wake time and its two parts, on the memory store and on SQLite (file reopened).
import v8 from "node:v8";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEngine, createMemoryBackend, replay, FakeClock, countingIds, testNodeTypes, type Graph, type JournalEntry } from "../packages/core/src/index.ts";
import { openSqlite } from "../packages/store-sqlite/src/index.ts";
const N = Number(process.argv[2] ?? 25000);
const body = ["a", "b", "c", "d"];
const w = (from: string, port: string, to: string) => ({ from: { node: from, port }, to: { node: to, port: "run" } });
const g = { version: "1", nodes: [{ id: "ev", type: "test.event" }, { id: "f", type: "flow.for_each", values: { concurrency: 50 } }, ...body.map((id) => ({ id, type: "test.action" })), { id: "w", type: "test.action" }],
  wires: [w("ev", "then", "f"), { from: { node: "ev", port: "items" }, to: { node: "f", port: "items" } }, w("f", "each", "a"), w("a", "then", "b"), w("b", "then", "c"), w("c", "then", "d"), w("f", "done", "w")] } as unknown as Graph;
const host = { nodeType: testNodeTypes(), cancelJob: async () => {}, runStep: async (req: any) => (req.step === "w" ? { wait: { on: "event", match: { name: "go" }, timeout: "300d" } } : { done: {} }) } as any;
const med = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1]!;
const alloc = () => (v8.getHeapStatistics() as any).total_allocated_bytes as number;
async function go(name: string, b: any, reopen?: () => any) {
  const clock = new FakeClock();
  const mk = (bb: any) => createEngine({ store: bb.store, lock: bb.lock, timer: { wakeAt: async () => {}, clear: async () => {} }, clock, ids: countingIds(), host } as any);
  const e = mk(b);
  const t0 = performance.now();
  const { run } = await e.start({ scope: "s", workflow: "w", graph: g, input: { items: Array.from({ length: N }, (_, i) => i) } });
  await (e as any).settled(run);
  const built = performance.now() - t0;
  const last = await b.store.lastSeq(run);
  const row = await b.store.getIndex(run);
  // parts
  const read: number[] = [], rep: number[] = [], wake: number[] = [], bytes: number[] = [];
  let entries: JournalEntry[] = [];
  for (let i = 0; i < 7; i++) {
    let t = performance.now(); entries = [];
    for (let seq = 0; seq < last; ) { const page = await b.store.read(run, seq, 2000); if (!page.length) break; for (const x of page) entries.push(x); seq = page[page.length - 1]!.seq; }
    read.push(performance.now() - t);
    t = performance.now(); replay(entries); rep.push(performance.now() - t);
    const bb = reopen ? reopen() : b;
    const e2 = mk(bb);
    const a0 = alloc(); t = performance.now(); await e2.wake(run); wake.push(performance.now() - t); bytes.push(alloc() - a0);
    if (reopen) await bb.close();
  }
  const journalBytes = entries.reduce((n, x) => n + JSON.stringify(x).length, 0);
  console.log(`${name.padEnd(8)} ${last} entries (${row?.status}, ${(journalBytes / 1e6).toFixed(1)} MB, built in ${built.toFixed(0)} ms)  wake(new engine) ${med(wake).toFixed(0)} ms = ${(med(wake) / last * 1000).toFixed(2)} us/entry | read+parse ${med(read).toFixed(0)} ms | apply ${med(rep).toFixed(0)} ms | alloc ${(med(bytes) / 1e6).toFixed(0)} MB`);
}
await go("memory", createMemoryBackend({}));
const file = join(mkdtempSync(join(tmpdir(), "ge-resume-")), "runs.sqlite");
const sq = openSqlite(file);
await go("sqlite", sq, () => openSqlite(file));
await sq.close();
