// The Worker's wasm API against the TypeScript engine, in one Node process, on bench/run.ts's in-memory scenarios
// and on a For each that runs at its limiter's cap. Each sample is one whole run (or one wake of a parked one):
// - wasm: through `call` (buffaflow-wasm/glue.mjs), the journal in a JS array, every step, limiter slot and timer
//   crossing as JSON, as a Worker's run object would drive it;
// - ts: packages/core's engine on its memory backend, with bench/doubles.ts's host.
//   cargo build --offline --profile wasm --target wasm32-unknown-unknown -p buffaflow-wasm
//   node crates/wasm-api-bench.mjs [--module path.wasm] [--only wasm|ts] [--quick]
import { readFileSync } from "node:fs";
import { instantiate } from "./buffaflow-wasm/glue.mjs";
import * as ts from "../packages/core/src/index.ts";
import { BenchHost, CountingIds, RecordingTimer, StepClock } from "../bench/doubles.ts";
import { BENCH_TYPES, forEachGraph, items, linearGraph } from "../bench/graphs.ts";

const root = new URL("..", import.meta.url).pathname;
const arg = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const wasm = instantiate(new WebAssembly.Module(readFileSync(arg("--module") ?? `${root}crates/target/wasm32-unknown-unknown/wasm/buffaflow_wasm.wasm`)));
const only = arg("--only");
const quick = process.argv.includes("--quick");
const T0 = Date.UTC(2026, 11, 7);

/** bench/doubles.ts's BenchHost, answering at once. */
const hostStep = (req) => {
  if (req.node.type === "bench.wait") return { wait: { on: "answer", match: { name: "answer", where: { step: req.step } }, timeout: "366d" } };
  if (req.node.type === "bench.start") return { done: { outputs: { items: req.input.items ?? [] } } };
  const n = req.input.n ?? 0;
  return { done: { outputs: req.input.doc === undefined ? { n } : { n, doc: req.input.doc } } };
};

/** At most `concurrent` at once per type ("*": the rest), several slots asked at once: LimiterObject.acquireMany. */
function limiterOf(limits) {
  const active = new Map();
  return {
    acquireMany(type, count) {
      const cap = (limits[type] ?? limits["*"])?.concurrent ?? Infinity;
      const granted = Math.max(0, Math.min(count, cap - (active.get(type) ?? 0)));
      active.set(type, (active.get(type) ?? 0) + granted);
      return granted < count ? { granted, retryAt: T0 + 1000 } : { granted };
    },
    release: (type) => void active.set(type, Math.max(0, (active.get(type) ?? 0) - 1)),
  };
}

/** One run object's side: a journal, an index row, and the engine behind a handle. */
function wasmRig(limits) {
  const run = "run_00000000000000000000000001";
  const store = { lines: [], index: undefined, blobs: new Map() };
  const limiter = limits && limiterOf(limits);
  const seen = { calls: 0, opens: 0, refused: 0 };
  const io = {
    now: () => T0,
    random: (bytes) => bytes.fill(7),
    nodeType: (name) => BENCH_TYPES[name],
    append(_run, lines, expect) {
      if (store.lines.length !== expect) return -(store.lines.length + 1);
      for (const line of lines.split("\n")) store.lines.push(line);
      return store.lines.length;
    },
    readLines: (_run, after, limit) => store.lines.slice(after, limit ? after + limit : undefined).join("\n"),
    lastSeq: () => store.lines.length,
    putIndex: (row) => void (store.index = row),
    getIndex: () => store.index,
    putBlob: (ref, bytes) => void store.blobs.set(ref, bytes.slice()),
    getBlob: (ref) => store.blobs.get(ref),
  };
  const call = (request) => (seen.calls++, wasm.call(io, request));
  const open = () => call({ op: "new", run, options: { limited: limiter ? ["*"] : [] } }).result.handle;
  /** A change op, its effects done and its needs answered until nothing more answers at once. */
  const change = (handle, request) => {
    let answer = call({ ...request, handle });
    for (;;) {
      for (const r of answer.effects?.releases ?? []) limiter.release(r.type);
      if (answer.error) throw new Error(`${request.op}: ${answer.error.message}`);
      const needs = answer.needs;
      if (!needs) return;
      const answers = [];
      for (const n of needs) {
        if (n.kind === "step") answers.push({ id: n.id, result: hostStep(n.request) });
        else {
          const result = limiter.acquireMany(n.type, n.count);
          if (result.granted < n.count) seen.refused++;
          answers.push({ id: n.id, result });
        }
      }
      if (answer.open) seen.opens++;
      answer = call({ op: "answer", handle, answers });
    }
  };
  return { run, store, seen, open, change, drop: (handle) => call({ op: "drop", handle }) };
}

function tsRig(limits, backend = ts.createMemoryBackend({ clock: new StepClock(), limits })) {
  const host = new BenchHost();
  const engine = ts.createEngine({ store: backend.store, lock: backend.lock, timer: new RecordingTimer(), clock: backend.clock, host, ids: new CountingIds(), ...(limits ? { limiter: backend.limiter } : {}) });
  return { engine, backend, host };
}

const rows = [];
const stat = (ms) => {
  ms.sort((a, b) => a - b);
  const q = (p) => ms[Math.min(ms.length, Math.max(1, Math.ceil(ms.length * p))) - 1];
  return { min: ms[0], median: q(0.5), p95: q(0.95), n: ms.length };
};
async function measure(metric, engine, n, sample) {
  if (only && only !== engine) return;
  await sample(); // warm
  const ms = [];
  let note;
  for (let i = 0; i < (quick ? Math.min(n, 5) : n); i++) {
    const t = performance.now();
    const did = await sample(true);
    ms.push(performance.now() - t - (did.untimed ?? 0));
    note = did.note;
  }
  rows.push({ metric, engine, ...stat(ms), note });
}

/** A run from start to done. `limits`: undefined (no limiter), or the limiter's. */
async function toEnd(metric, graph, input, n, limits) {
  await measure(metric, "wasm", n, () => {
    const r = wasmRig(limits);
    const handle = r.open();
    r.change(handle, { op: "start", req: { scope: "bench", workflow: "bench", graph, input } });
    const status = JSON.parse(r.store.index).status;
    if (status !== "done") throw new Error(`${metric}: wasm run is ${status}`);
    r.drop(handle);
    return { note: `${r.store.lines.length} entries, ${r.seen.calls} calls, ${r.seen.opens} open, ${r.seen.refused} refused` };
  });
  await measure(metric, "ts", n, async () => {
    const r = tsRig(limits);
    const { run } = await r.engine.start({ scope: "bench", workflow: "bench", graph, input });
    await r.engine.settled(run);
    const row = await r.backend.store.getIndex(run);
    if (row.status !== "done") throw new Error(`${metric}: ts run is ${row.status}`);
    return { note: `${await r.backend.store.lastSeq(run)} entries` };
  });
}

const size = quick ? { linear: 200, each: 1000, capped: 200 } : { linear: 1000, each: 10_000, capped: 1000 };
const free = { "*": { concurrent: 1_000_000 } };
for (const [label, limits] of [["no limiter", undefined], ["a limiter that never refuses", free]]) {
  await toEnd(`linear ${size.linear}, ${label}`, linearGraph(size.linear), {}, 30, limits);
  await toEnd(`for_each ${size.each}, ${label}`, forEachGraph(size.each), { items: items(size.each) }, 15, limits);
  await toEnd(`for_each ${size.each} x100, ${label}`, forEachGraph(size.each, 100), { items: items(size.each) }, 15, limits);
}
// The Worker bench's capped case (packages/worker/bench/dev.ts): 20 asked at once, 4 allowed.
await toEnd(`for_each ${size.capped} x20, 4 allowed`, forEachGraph(size.capped, 20), { items: items(size.capped) }, 15, { "*": { concurrent: 4 } });

// A parked run of about 10,000 entries: a new engine (a new handle) wakes it, which replays the journal.
{
  const graph = linearGraph(quick ? 500 : 5000, { waitAtEnd: true });
  const w = wasmRig();
  const first = w.open();
  w.change(first, { op: "start", req: { scope: "bench", workflow: "bench", graph, input: {} } });
  w.drop(first);
  await measure(`resume ${w.store.lines.length} entries: new engine, wake`, "wasm", 30, () => {
    const handle = w.open();
    w.change(handle, { op: "wake" });
    const t = performance.now();
    w.drop(handle);
    return { note: `${w.store.lines.length} entries`, untimed: performance.now() - t };
  });
  const t = tsRig();
  const { run } = await t.engine.start({ scope: "bench", workflow: "bench", graph, input: {} });
  await t.engine.settled(run);
  await measure(`resume ${w.store.lines.length} entries: new engine, wake`, "ts", 30, async () => {
    const fresh = tsRig(undefined, t.backend);
    await fresh.engine.wake(run);
    return { note: `${await t.backend.store.lastSeq(run)} entries` };
  });
}

const metrics = [...new Set(rows.map((r) => r.metric))];
console.log("| Scenario | wasm API median (ms) | TS median (ms) | wasm / TS | wasm p95 | TS p95 | Note |");
console.log("|---|---|---|---|---|---|---|");
const f = (x) => (x === undefined ? "" : x >= 100 ? x.toFixed(0) : x >= 10 ? x.toFixed(1) : x.toFixed(2));
for (const m of metrics) {
  const [w, t] = ["wasm", "ts"].map((e) => rows.find((r) => r.metric === m && r.engine === e));
  console.log(`| ${m} | ${f(w?.median)} | ${f(t?.median)} | ${w && t ? (w.median / t.median).toFixed(2) : ""} | ${f(w?.p95)} | ${f(t?.p95)} | ${w?.note ?? t?.note ?? ""} |`);
}
