// Memory under load, behind the dev server: parked runs touched at random through its HTTP API, with the engine's
// cache of runs (maxCachedRuns) evicting all the while. The heap after a GC should stay flat. See soak-lib.ts.
//
//   node --expose-gc bench/soak.ts [--store sqlite] [--api connect] [--minutes 10] [--runs 2000] [--cached 256] [--rate 400] [--no-write]
//
// --store sqlite: the journals are in a SQLite file (a temp folder, removed afterwards), with its own lock and timer.
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEngine, createMemoryBackend, testNodeTypes, type Engine, type FakeClock, type Graph } from "../packages/core/src/index.ts";
import { createApiServer } from "../packages/cli/src/server.ts";
import { newRunId } from "../packages/cli/src/util.ts";
import { openSqlite } from "../packages/store-sqlite/src/index.ts";
import { arg, failed, longRun, soak, writeReport } from "./soak-lib.ts";

const MINUTES = arg("minutes", 10);
const RUNS = arg("runs", 2000);
const CACHED = arg("cached", 256);
/** Touches a second, all workers together: paced, so the test's own sockets (one per live view) don't run out. */
const RATE = arg("rate", 400);
const WRITE = !process.argv.includes("--no-write");
const STORE = process.argv[process.argv.indexOf("--store") + 1] === "sqlite" && process.argv.includes("--store") ? "sqlite" : "memory";
const CONNECT = process.argv[process.argv.indexOf("--api") + 1] === "connect" && process.argv.includes("--api");
const gc = (globalThis as { gc?: () => void }).gc;
if (!gc) throw new Error("run with: node --expose-gc bench/soak.ts");

/** ev -> a (a host step that parks on an event for a year) -> b */
const graph: Graph = {
  version: "1",
  nodes: [{ id: "ev", type: "test.event" }, { id: "a", type: "test.action" }, { id: "b", type: "test.action" }],
  wires: [{ from: { node: "ev", port: "then" }, to: { node: "a", port: "run" } }, { from: { node: "a", port: "then" }, to: { node: "b", port: "run" } }],
};
const host = {
  nodeType: testNodeTypes(),
  cancelJob: async () => {},
  runStep: async () => ({ wait: { on: "event" as const, match: { name: "never" }, timeout: "366d" } }),
};

let engine: Engine;
let close = async (): Promise<void> => {};
let dbFile = "";
if (STORE === "sqlite") {
  const dir = mkdtempSync(join(tmpdir(), "ge-soak-"));
  dbFile = join(dir, "runs.db");
  const parts = openSqlite(dbFile);
  engine = createEngine({ store: parts.store, timer: parts.timer, lock: parts.lock, clock: { now: () => Date.now() }, host, ids: { run: () => newRunId() }, maxCachedRuns: CACHED });
  const stop = parts.timer.start((run) => engine.wake(run));
  close = async () => {
    stop();
    await parts.close();
    rmSync(dir, { recursive: true, force: true });
  };
} else {
  const b = createMemoryBackend({});
  engine = createEngine({ store: b.store, timer: b.timer, lock: b.lock, clock: b.clock as FakeClock, host, ids: b.ids, maxCachedRuns: CACHED });
}
const server = createApiServer({ engine, scope: "soak" });
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const post = (path: string, body: string) => fetch(base + path, { method: "POST", body, headers: { "content-type": "application/json" } });
const runs: string[] = [];
for (let i = 0; i < RUNS; i++) {
  const res = await post("/v1/runs", JSON.stringify({ graph, input: { n: i, text: "x".repeat(200) } }));
  runs.push(((await res.json()) as { run: string }).run);
}
await engine.settled();
// Each run gets the one signal the soak will keep resending: after this, a resend writes nothing.
for (const run of runs) await post(`/v1/runs/${run}/signal`, JSON.stringify({ id: "soak-1", name: "noise", payload: { n: 1 } }));
await engine.settled();
const waiting = (await engine.listRuns({ scope: "soak", status: ["waiting"], limit: 1 })).runs.length;
if (waiting !== 1) throw new Error("the runs didn't park");

const start = async (): Promise<string> => ((await (await post("/v1/runs", JSON.stringify({ graph, input: { n: -1 } }))).json()) as { run: string }).run;
const slow = CONNECT ? { ...(await longRun(base, start)), readers: 4, delayMs: 2 } : undefined;
await engine.settled();

const api = CONNECT ? "EngineService over Connect" : "HTTP API";
const result = await soak({
  target: CONNECT ? `${STORE}-connect` : STORE,
  ...(CONNECT ? { api: "connect" as const, slow } : {}),
  what:
    STORE === "sqlite"
      ? `The dev server's ${api} over the SQLite store (a file, WAL, its lock and timer); the engine keeps ${CACHED} runs in memory and replays the rest from the file when touched.`
      : `The dev server's ${api} over the memory store; the engine keeps ${CACHED} runs in memory and replays the rest when touched.`,
  notes:
    STORE === "sqlite"
      ? ["Heap is Node's heap after two forced GCs. SQLite's own memory (a 32 MB page cache, the WAL's index) is outside that heap and shows in RSS."]
      : ["Heap is Node's heap after two forced GCs. Each run's journal is in that heap from the start."],
  runtime: `Node ${process.version}`,
  base,
  runs,
  minutes: MINUTES,
  rate: RATE,
  only: arg("only", -1),
  measure: async () => {
    gc();
    gc();
    const m = process.memoryUsage();
    return { heap: m.heapUsed, rss: m.rss };
  },
  settle: () => engine.settled(),
});
server.closeAllConnections();
server.close();
await close();
if (WRITE) writeReport(result);
console.log(`slope ${result.slopeMBPerMinute.toFixed(3)} MB a minute, ${failed(result)} answers of 500 or more; by status ${JSON.stringify(result.statuses)}`);
if (failed(result)) process.exitCode = 1;
