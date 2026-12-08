// The engine's benchmarks, on each store: `pnpm bench` (node bench/run.ts), or `node bench/run.ts --quick`.
//
//   linear      a graph of 1,000 steps in a row: steps per second; again with a 4 KiB text in and out of each step
//   for_each    one For each over 10,000 items: steps per second
//   resume      a run with a 10,000-entry journal, parked on a wait: a new engine's wake() (replay), and on SQLite
//               also after reopening the file, as a new process would
//   bytes       journal bytes per step (the export's JSONL), and per waiting run: journal, heap and disk
//
// Every timing is a tinybench task; RESULTS.md gives each one's median and p95 over its samples.
// Flags: --quick (fewer samples), --only memory|sqlite, --stub (check the harness on bench/selfcheck's toy engine;
// its numbers are not the engine's and never go in RESULTS.md), --no-write.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { cpus, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import v8 from "node:v8";
import vm from "node:vm";
import { Bench } from "tinybench";
import type { EngineApi, Graph, Json, JournalEntry, RunId, RunIndexRow } from "../packages/core/src/contract.ts";
import { BenchHost, CountingIds, RecordingTimer, StepClock } from "./doubles.ts";
import { forEachGraph, items, linearGraph, waitingGraph } from "./graphs.ts";
import { load, type CreateEngine, type StoreEnv, type Target } from "./targets.ts";

const here = dirname(fileURLToPath(import.meta.url));
const args = new Set(process.argv.slice(2));
const QUICK = args.has("--quick");
const STUB = args.has("--stub");
const WRITE = !args.has("--no-write") && !STUB;
const onlyIdx = process.argv.indexOf("--only");
const ONLY = onlyIdx > 0 ? process.argv[onlyIdx + 1] : undefined;

const SIZE = {
  linear: 1_000,
  /** Over a sixth of the 16 KiB inline limit and under a third: a size jsonOver serialises to measure. */
  payloadBytes: 4 * 1024,
  forEach: 10_000,
  resumeEntries: 10_000,
  waitingRuns: QUICK ? 200 : 1_000,
};
const SAMPLES = {
  linear: QUICK ? 5 : 30,
  forEach: QUICK ? 3 : 15,
  resume: QUICK ? 5 : 30,
  waiting: QUICK ? 3 : 10,
};

v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc") as () => void;

// ---------- one engine over one store, and driving a run until it stops ----------

interface Rig {
  engine: EngineApi;
  env: StoreEnv;
  timer: RecordingTimer;
  clock: StepClock;
  host: BenchHost;
}

function rig(createEngine: CreateEngine, env: StoreEnv, ids = new CountingIds()): Rig {
  const timer = new RecordingTimer();
  const clock = new StepClock();
  const host = new BenchHost();
  const engine = createEngine({ store: env.store, lock: env.lock, timer, clock, host, ids });
  return { engine, env, timer, clock, host };
}

const STOPPED = new Set(["waiting", "done", "failed", "cancelled"]);

/** The engine's extra (docs/semantics.md 1.6): resolves when nothing is in flight for the run in this process. */
const settledOf = (e: EngineApi) => (e as { settled?: (run: RunId) => Promise<void> }).settled?.bind(e);

/** Let the run go until it is done or parked, firing due wakes. Throws when it stops moving. */
async function settle(r: Rig, run: RunId): Promise<RunIndexRow> {
  const settled = settledOf(r.engine);
  let still = 0;
  let last = -1;
  for (;;) {
    if (settled) await settled(run);
    const row = await r.env.store.getIndex(run);
    if (row && STOPPED.has(row.status)) return row;
    const due = r.timer.due.get(run);
    if (due !== undefined) {
      r.timer.due.delete(run);
      r.clock.t = Math.max(r.clock.t, due);
    }
    await r.engine.wake(run);
    const seq = await r.env.store.lastSeq(run);
    still = seq === last ? still + 1 : 0;
    last = seq;
    if (still > 3) throw new Error(`run ${run} stuck at seq ${seq}, status ${row?.status ?? "no index row"}`);
  }
}

async function runToEnd(r: Rig, graph: Graph, input?: Json): Promise<{ run: RunId; row: RunIndexRow }> {
  const { run } = await r.engine.start({ scope: "bench", workflow: graph.version, graph, input: input ?? {} });
  const row = await settle(r, run);
  return { run, row };
}

function expectStatus(row: RunIndexRow, status: RunIndexRow["status"], what: string): void {
  if (row.status !== status) throw new Error(`${what}: run ended ${row.status}${row.summary ? ` (${row.summary})` : ""}, not ${status}`);
}

async function journal(r: Rig, run: RunId): Promise<JournalEntry[]> {
  const out: JournalEntry[] = [];
  for (let after = 0; ; ) {
    const page = await r.env.store.read(run, after, 5_000);
    if (page.length === 0) return out;
    out.push(...page);
    after = page[page.length - 1]!.seq;
  }
}

const stepsDone = (j: JournalEntry[]) => j.filter((e) => e.type === "step_done").length;
const utf8 = (s: string) => Buffer.byteLength(s, "utf8");

/**
 * The heap once it has stopped shrinking: a few turns of the loop and GCs, until two in a row free nothing. One GC
 * straight after a rep isn't enough: what the rep before held (its closed store, about 3 MB) is sometimes still
 * reachable then, and freed in the middle of the next measurement, which then reads as no growth at all.
 */
async function quietHeap(): Promise<number> {
  let last = Infinity;
  for (let i = 0, quiet = 0; i < 50 && quiet < 2; i++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
    gc();
    gc();
    const h = process.memoryUsage().heapUsed;
    quiet = last - h < 16 * 1024 ? quiet + 1 : 0;
    last = h;
  }
  return last;
}

// ---------- statistics ----------

interface Stat {
  median: number;
  p95: number;
  n: number;
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

function stat(samples: number[]): Stat {
  const s = [...samples].sort((a, b) => a - b);
  return { median: quantile(s, 0.5), p95: quantile(s, 0.95), n: s.length };
}

/** Run one tinybench task and give its samples in ms. */
async function time(
  name: string,
  samples: number[] | null,
  iterations: number,
  fn: () => Promise<unknown>,
  hooks: { beforeEach?: () => Promise<void>; afterEach?: () => Promise<void> } = {},
): Promise<number[]> {
  const bench = new Bench({ name, iterations, time: 0, warmup: true, warmupIterations: 1, warmupTime: 0, retainSamples: true, throws: true });
  bench.add(name, fn, { beforeEach: hooks.beforeEach, afterEach: hooks.afterEach });
  await bench.run();
  const task = bench.tasks[0]!;
  const result = task.result as { state: string; latency?: { samples?: number[] }; error?: unknown };
  if (result.state !== "completed" || !result.latency?.samples) {
    throw new Error(`${name}: ${result.state}${result.error ? ` ${String(result.error)}` : ""}`);
  }
  const out = [...result.latency.samples];
  samples?.push(...out);
  return out;
}

// ---------- the benchmarks ----------

interface Row {
  target: string;
  metric: string;
  unit: string;
  median: number;
  p95: number;
  n: number;
  note?: string;
}

async function throughput(rows: Row[], createEngine: CreateEngine, t: Target, label: string, graph: Graph, input: Json, iterations: number) {
  // One run first: its journal gives the step count and the bytes, and it fails loudly before tinybench does.
  const env = await t.open();
  const r = rig(createEngine, env);
  const { run, row } = await runToEnd(r, graph, input);
  expectStatus(row, "done", `${t.name} ${label}`);
  const j = await journal(r, run);
  const steps = stepsDone(j);
  const hostSteps = r.host.calls;
  const exported = utf8(await r.engine.exportJournal(run));
  const disk = env.diskBytes();
  await env.close();

  let cur: Rig | undefined;
  const ms = await time(`${t.name} ${label}`, null, iterations, async () => {
    const { row } = await runToEnd(cur!, graph, input);
    if (row.status !== "done") throw new Error(`${label}: ${row.status}`);
  }, {
    beforeEach: async () => {
      cur = rig(createEngine, await t.open());
    },
    afterEach: async () => {
      await cur!.env.close();
      cur = undefined;
    },
  });
  const s = stat(ms);
  rows.push({ target: t.name, metric: `${label}: run time`, unit: "ms", ...s });
  // Steps per second: the median run's rate, and the rate at the p95 run time (the slow end).
  rows.push({ target: t.name, metric: `${label}: steps/s`, unit: "steps/s", median: (steps / s.median) * 1000, p95: (steps / s.p95) * 1000, n: s.n, note: `${steps} step_done (flow steps too); p95 = rate at the p95 run time` });
  rows.push({ target: t.name, metric: `${label}: host steps/s`, unit: "steps/s", median: (hostSteps / s.median) * 1000, p95: (hostSteps / s.p95) * 1000, n: s.n, note: `${hostSteps} host calls` });
  rows.push({ target: t.name, metric: `${label}: journal bytes/step`, unit: "B", median: exported / steps, p95: exported / steps, n: 1, note: `${j.length} entries, ${steps} steps done, ${exported} B exported` });
  const pinned = utf8(JSON.stringify(j[0]));
  const rest = j.slice(1).reduce((sum, e) => sum + utf8(JSON.stringify(e)) + 1, 0);
  rows.push({ target: t.name, metric: `${label}: journal bytes/step without run_started`, unit: "B", median: rest / steps, p95: rest / steps, n: 1, note: `run_started (the pinned graph) is ${pinned} B` });
  if (disk !== undefined) rows.push({ target: t.name, metric: `${label}: disk bytes/step`, unit: "B", median: disk / steps, p95: disk / steps, n: 1, note: "db file after a WAL checkpoint" });
}

/** A run whose journal has about `entries` entries, parked on a wait at the end. */
async function bigParkedRun(r: Rig, entries: number): Promise<{ run: RunId; seq: number }> {
  // Measure entries per step on a small run, then size the real one.
  const probe = await runToEnd(r, linearGraph(100, { waitAtEnd: true }));
  expectStatus(probe.row, "waiting", "resume probe");
  const probeSeq = await r.env.store.lastSeq(probe.run);
  const small = await runToEnd(r, linearGraph(10, { waitAtEnd: true }));
  const smallSeq = await r.env.store.lastSeq(small.run);
  const perStep = (probeSeq - smallSeq) / 90;
  const base = smallSeq - perStep * 10;
  const n = Math.max(1, Math.round((entries - base) / perStep));
  const big = await runToEnd(r, linearGraph(n, { waitAtEnd: true }));
  expectStatus(big.row, "waiting", "resume run");
  return { run: big.run, seq: await r.env.store.lastSeq(big.run) };
}

async function resume(rows: Row[], createEngine: CreateEngine, t: Target, iterations: number) {
  const env = await t.open();
  const r = rig(createEngine, env);
  const { run, seq } = await bigParkedRun(r, SIZE.resumeEntries);
  const note = `${seq} entries`;

  // A new engine on the same store: nothing cached, so wake() reads and replays the whole journal.
  const warm = await time(`${t.name} resume`, null, iterations, async () => {
    const fresh = rig(createEngine, env);
    await fresh.engine.wake(run);
  });
  rows.push({ target: t.name, metric: `resume ${seq.toLocaleString("en")}-entry run: new engine, wake`, unit: "ms", ...stat(warm), note });

  if (t.name === "sqlite") {
    let opened: StoreEnv | undefined;
    const cold = await time(`${t.name} resume cold`, null, iterations, async () => {
      opened = await env.reopen();
      const fresh = rig(createEngine, opened);
      await fresh.engine.wake(run);
    }, {
      afterEach: async () => {
        await opened?.close();
        opened = undefined;
      },
    });
    rows.push({ target: t.name, metric: `resume ${seq.toLocaleString("en")}-entry run: reopen file, new engine, wake`, unit: "ms", ...stat(cold), note });
  }
  const after = await env.store.lastSeq(run);
  const row = await env.store.getIndex(run);
  if (row?.status !== "waiting") throw new Error(`resume: the parked run is ${row?.status} after waking`);
  if (after !== seq) rows.push({ target: t.name, metric: "resume: entries written by wake()", unit: "entries", median: after - seq, p95: after - seq, n: 1, note: "a wake of a parked run should write nothing" });
  await env.close();
}

async function waiting(rows: Row[], createEngine: CreateEngine, t: Target, reps: number) {
  const heap: number[] = [];
  const jb: number[] = [];
  const disk: number[] = [];
  const graph = waitingGraph();
  for (let i = 0; i < reps; i++) {
    const env = await t.open();
    const r = rig(createEngine, env);
    // One run first, so the engine's and store's one-off costs aren't counted per run.
    const first = await runToEnd(r, graph);
    expectStatus(first.row, "waiting", "waiting run");
    const h0 = await quietHeap();
    const d0 = env.diskBytes();
    const runs: RunId[] = [];
    for (let k = 0; k < SIZE.waitingRuns; k++) {
      const { run, row } = await runToEnd(r, graph);
      expectStatus(row, "waiting", "waiting run");
      runs.push(run);
    }
    // Let the tick end first: a store may hold its last index rows and lock leases until then.
    heap.push(((await quietHeap()) - h0) / SIZE.waitingRuns);
    const d1 = env.diskBytes();
    if (d0 !== undefined && d1 !== undefined) disk.push((d1 - d0) / SIZE.waitingRuns);
    let bytes = 0;
    for (const run of runs.slice(0, 50)) bytes += utf8(await r.engine.exportJournal(run));
    jb.push(bytes / 50);
    await env.close();
  }
  const note = `${SIZE.waitingRuns} runs parked per sample`;
  rows.push({ target: t.name, metric: "waiting run: heap bytes/run", unit: "B", ...stat(heap), note: `${note}; store + engine, after GC` });
  rows.push({ target: t.name, metric: "waiting run: journal bytes/run", unit: "B", ...stat(jb), note: "export JSONL" });
  if (disk.length) rows.push({ target: t.name, metric: "waiting run: disk bytes/run", unit: "B", ...stat(disk), note: "db file growth, WAL checkpointed" });
}

// ---------- report ----------

function fmt(v: number, unit: string): string {
  if (!Number.isFinite(v)) return "–";
  if (unit === "ms") return v < 10 ? v.toFixed(2) : v < 100 ? v.toFixed(1) : Math.round(v).toLocaleString("en");
  if (v >= 1000) return Math.round(v).toLocaleString("en");
  return v < 10 ? v.toFixed(1) : Math.round(v).toString();
}

function git(cwd: string, ...a: string[]): string {
  try {
    return execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "?";
  }
}

function power(): string {
  try {
    const out = execFileSync("pmset", ["-g", "batt"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return out.split("\n")[0]?.replace(/^Now drawing from /, "").replace(/'/g, "") ?? "?";
  } catch {
    return "unknown";
  }
}

function report(rows: Row[], missing: string[], corePath: string, failures: string[]): string {
  // Rows grouped by benchmark, in the order they ran (a SQLite-only row sits with its group).
  const group = (m: string) => ["linear", "for_each", "resume", "waiting"].findIndex((g) => m.startsWith(g));
  const label = (m: string) => m.split(":")[0]!;
  const labels = [...new Set(rows.map((r) => label(r.metric)))];
  const metrics = [...new Set(rows.map((r) => r.metric))].sort(
    (a, b) => group(a) - group(b) || labels.indexOf(label(a)) - labels.indexOf(label(b)),
  );
  const order = ["memory", "sqlite"];
  const targets = [...new Set(rows.map((r) => r.target))].sort((a, b) => order.indexOf(a) - order.indexOf(b));
  const lines: string[] = [];
  lines.push("# Benchmarks", "");
  lines.push(`Written by \`node bench/run.ts${QUICK ? " --quick" : ""}\` on ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC. Median and p95 over each task's samples (n).`, "");
  lines.push(`- Machine: ${cpus()[0]?.model ?? "?"} × ${cpus().length}, ${Math.round(totalmem() / 2 ** 30)} GB, Node ${process.version}`);
  lines.push(`- Bench: \`${git(here, "rev-parse", "--short", "HEAD")}\` (${git(here, "rev-parse", "--abbrev-ref", "HEAD")}); core: \`${git(dirname(corePath), "rev-parse", "--short", "HEAD")}\` (${git(dirname(corePath), "rev-parse", "--abbrev-ref", "HEAD")})`);
  lines.push(`- Power: ${power()}`);
  lines.push("- Host: a stand-in that answers each step at once, so these are the engine's and the store's costs alone.", "");
  if (missing.length || failures.length) {
    lines.push("## Not measured yet", "");
    for (const m of [...missing, ...failures]) lines.push(`- ${m}`);
    lines.push("");
  }
  if (rows.length) {
    lines.push("## Results", "");
    lines.push(`| Metric | ${targets.map((t) => `${t} median | ${t} p95`).join(" | ")} | n | Notes |`);
    lines.push(`|---|${targets.map(() => "--:|--:").join("|")}|--:|---|`);
    for (const m of metrics) {
      const cells: string[] = [];
      let n = 0;
      const byTarget = new Map<string, string>();
      let unit = "";
      for (const t of targets) {
        const r = rows.find((x) => x.metric === m && x.target === t);
        if (r) {
          unit = r.unit;
          n = Math.max(n, r.n);
          if (r.note) byTarget.set(t, r.note);
        }
        cells.push(r ? fmt(r.median, r.unit) : "–", r ? fmt(r.p95, r.unit) : "–");
      }
      // One note when every store says the same, else each store's own.
      const distinct = [...new Set(byTarget.values())];
      const notes = distinct.length <= 1 ? distinct : [...byTarget].map(([t, note]) => `${t}: ${note}`);
      lines.push(`| ${m} (${unit}) | ${cells.join(" | ")} | ${n} | ${notes.join("; ")} |`);
    }
    lines.push("");
  }
  lines.push("## How it measures", "");
  lines.push(`- **linear**: start → ${SIZE.linear.toLocaleString("en")} \`bench.step\` actions in a row; once more with a ${SIZE.payloadBytes / 1024} KiB text given to each step and given back, so each input and output is a size the engine serialises once to see if it fits inline (over a sixth of the 16 KiB limit). **for_each**: one \`flow.for_each\` over ${SIZE.forEach.toLocaleString("en")} items, one host step each, at the default concurrency (1) and at 100. Each item is two \`step_done\` entries (its iteration and its host step), so host steps/s is the per-item rate. Each sample is a whole run on a fresh store; steps/s counts \`step_done\` entries.`);
  lines.push(`- **resume**: a run of ~${SIZE.resumeEntries.toLocaleString("en")} journal entries parked on a year-long wait. A new engine over the same store calls \`wake()\`, which must replay the journal and write nothing. On SQLite, also after reopening the file.`);
  lines.push(`- **bytes**: journal bytes are the \`exportJournal\` JSONL. Heap is \`heapUsed\` growth after GC across ${SIZE.waitingRuns.toLocaleString("en")} parked runs, divided by their count. It includes the memory store's copy of each journal, and the engine's in-memory state for the runs it caches (\`maxCachedRuns\`, default 256; the rest are replayed when next touched).`);
  lines.push("- Timers fire only when the bench says (a recorded `wakeAt`, then `wake()`); the clock moves only then. Ids are a counter.", "");
  // Paths inside this repo read better relative to its root.
  return lines.join("\n").replaceAll(join(here, "..") + "/", "");
}

// ---------- main ----------

async function main() {
  let loaded = await load();
  if (STUB) loaded = await (await import("./selfcheck/stub.ts")).loadStub();
  const { createEngine, missing } = loaded;
  const targets = loaded.targets.filter((t) => !ONLY || t.name === ONLY);
  for (const m of missing) console.log(`not measured: ${m}`);
  const rows: Row[] = [];
  const failures: string[] = [];
  if (createEngine) {
    for (const t of targets) {
      const step = async (what: string, f: () => Promise<void>) => {
        const t0 = performance.now();
        try {
          await f();
          console.log(`${t.name} ${what}: ${Math.round(performance.now() - t0)} ms`);
        } catch (e) {
          const msg = `${t.name} ${what}: ${(e as Error).message}`;
          failures.push(msg);
          console.log(`FAILED ${msg}`);
        }
      };
      await step("linear", () => throughput(rows, createEngine, t, `linear ${SIZE.linear.toLocaleString("en")}`, linearGraph(SIZE.linear), {}, SAMPLES.linear));
      await step("linear 4 KiB", () => throughput(rows, createEngine, t, `linear ${SIZE.linear.toLocaleString("en")}, 4 KiB in and out a step`, linearGraph(SIZE.linear, { payloadBytes: SIZE.payloadBytes }), {}, SAMPLES.linear));
      await step("for_each", () => throughput(rows, createEngine, t, `for_each ${SIZE.forEach.toLocaleString("en")}`, forEachGraph(SIZE.forEach), { items: items(SIZE.forEach) }, SAMPLES.forEach));
      await step("for_each x100", () => throughput(rows, createEngine, t, `for_each ${SIZE.forEach.toLocaleString("en")}, concurrency 100`, forEachGraph(SIZE.forEach, 100), { items: items(SIZE.forEach) }, SAMPLES.forEach));
      await step("resume", () => resume(rows, createEngine, t, SAMPLES.resume));
      await step("waiting", () => waiting(rows, createEngine, t, SAMPLES.waiting));
    }
  }
  const md = report(rows, missing, loaded.core, failures);
  console.log("\n" + md);
  if (WRITE) {
    // The Worker's part is written by bench/worker.ts: keep it.
    const file = join(here, "RESULTS.md");
    const old = existsSync(file) ? readFileSync(file, "utf8") : "";
    const [from, to] = [old.indexOf("<!-- worker:start -->"), old.indexOf("<!-- worker:end -->")];
    const worker = from >= 0 && to > from ? "\n" + old.slice(from, to + "<!-- worker:end -->".length) + "\n" : "";
    writeFileSync(file, md.trimEnd() + "\n" + worker);
    writeFileSync(join(here, "results.json"), JSON.stringify({ at: new Date().toISOString(), node: process.version, quick: QUICK, rows, missing, failures }, null, 2) + "\n");
  }
  if (failures.length) process.exitCode = 1;
}

await main();
