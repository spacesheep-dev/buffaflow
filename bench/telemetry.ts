// What telemetry costs the engine: `node bench/telemetry.ts` (or --quick). Writes bench/TELEMETRY.md.
//
// The same runs on the memory store (so the engine's own work is all that's timed, the worst case for overhead):
//   main A, main B   main's core (`git show <ref>:packages/core/src`, default ref main), two copies loaded apart: their
//                    gap is the noise between two module copies of the same code, which is what unset is to main
//   unset            this branch, no telemetry option
//   off              this branch, @graph-engine/otel on the OpenTelemetry API with no SDK (every call a no-op)
//   context          this branch, trace context only (the Worker's: a span id per span, nothing recorded)
//   on               this branch, the SDK recording every span and metric, spans exported in batches to nowhere
// Variants take turns, round by round, so a slow patch of the machine hits each one alike.
//   linear     1,000 host steps in a row
//   for_each   one For each over 2,000 items
// Flags: --quick, --ref <git ref> (default main), --only cost|modes, --no-write.

import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { cpus, tmpdir, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { trace, metrics } from "@opentelemetry/api";
import { BatchSpanProcessor, TracerProvider, type SpanExporter } from "@opentelemetry/sdk-trace";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import type { EngineApi, EngineOptions, Graph, Json, RunId, Telemetry } from "../packages/core/src/contract.ts";
import { createEngine, MemoryLock, MemoryStore } from "../packages/core/src/index.ts";
import { otelTelemetry, traceContextTelemetry } from "../packages/otel/src/index.ts";
import { BenchHost, CountingIds, RecordingTimer, StepClock } from "./doubles.ts";
import { forEachGraph, items, linearGraph } from "./graphs.ts";

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const QUICK = argv.includes("--quick");
const WRITE = !argv.includes("--no-write");
const refAt = argv.indexOf("--ref");
const REF = refAt >= 0 ? argv[refAt + 1]! : "main";
const ROUNDS = { linear: QUICK ? 8 : 100, forEach: QUICK ? 4 : 40 };
const SIZE = { linear: 1_000, forEach: 2_000 };

type Create = (opts: EngineOptions) => EngineApi;

// ---------- main's core, from git ----------

async function mainCore(): Promise<{ createEngine: Create; sha: string }> {
  const git = (...a: string[]) => execFileSync("git", a, { cwd: join(here, ".."), encoding: "utf8" });
  const sha = git("rev-parse", "--short", REF).trim();
  const dir = mkdtempSync(join(tmpdir(), "ge-main-core-"));
  for (const file of git("ls-tree", "--name-only", `${REF}:packages/core/src`).trim().split("\n")) {
    if (!file.endsWith(".ts")) continue;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, file), git("show", `${REF}:packages/core/src/${file}`));
  }
  const mod = (await import(pathToFileURL(join(dir, "index.ts")).href)) as { createEngine: Create };
  return { createEngine: mod.createEngine, sha };
}

// ---------- telemetry variants ----------

class DropReader extends MetricReader {
  protected override async onForceFlush(): Promise<void> {}
  protected override async onShutdown(): Promise<void> {}
}
const nowhere: SpanExporter = { export: (_spans, done) => done({ code: 0 }), shutdown: async () => {} };

function sdkTelemetry(): { telemetry: Telemetry; spans: () => number; close: () => Promise<void> } {
  let n = 0;
  const counting: SpanExporter = { export: (s, done) => ((n += s.length), nowhere.export(s, done)), shutdown: async () => {} };
  const tracerProvider = new TracerProvider({ spanProcessors: [new BatchSpanProcessor({ exporter: counting, maxQueueSize: 65_536, maxExportBatchSize: 4_096 })] });
  const reader = new DropReader();
  const meterProvider = new MeterProvider({ readers: [reader] });
  return {
    telemetry: otelTelemetry({ tracer: tracerProvider.getTracer("bench"), meter: meterProvider.getMeter("bench") }),
    spans: () => n,
    close: async () => {
      await reader.collect();
      await tracerProvider.shutdown();
      await meterProvider.shutdown();
    },
  };
}

// ---------- one timed run ----------

const STOPPED = new Set(["waiting", "done", "failed", "cancelled"]);

async function oneRun(create: Create, telemetry: Telemetry | undefined, graph: Graph, input: Json): Promise<{ ms: number; steps: number }> {
  const store = new MemoryStore();
  const timer = new RecordingTimer();
  const clock = new StepClock();
  const host = new BenchHost();
  const opts: EngineOptions = { store, lock: new MemoryLock(), timer, clock, host, ids: new CountingIds() };
  if (telemetry) opts.telemetry = telemetry;
  const engine = create(opts) as EngineApi & { settled(run: RunId): Promise<void> };
  const t0 = performance.now();
  const { run } = await engine.start({ scope: "bench", workflow: graph.version, graph, input });
  for (let i = 0; ; i++) {
    await engine.settled(run);
    const row = await store.getIndex(run);
    if (row && STOPPED.has(row.status)) {
      if (row.status !== "done") throw new Error(`${graph.version} ended ${row.status}: ${row.summary}`);
      break;
    }
    const due = timer.due.get(run);
    if (due !== undefined) clock.t = Math.max(clock.t, due);
    await engine.wake(run);
    if (i > 1000) throw new Error(`${graph.version} stuck`);
  }
  return { ms: performance.now() - t0, steps: host.calls };
}

// ---------- the rounds ----------

interface Variant {
  name: string;
  create: Create;
  telemetry: () => Telemetry | undefined;
}

function quantile(sorted: number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

async function measure(label: string, variants: Variant[], graph: Graph, input: Json, rounds: number) {
  const ms = new Map<string, number[]>(variants.map((v) => [v.name, []]));
  let steps = 0;
  // Warm up until each variant's code is optimised: a few hundred ms of runs each, taking turns.
  for (let w = 0, until = performance.now() + (QUICK ? 300 : 1500) * variants.length; w < 6 || performance.now() < until; w++) {
    for (const v of variants) await oneRun(v.create, v.telemetry(), graph, input);
  }
  for (let r = 0; r < rounds; r++) {
    const order = r % 2 === 0 ? variants : [...variants].reverse();
    for (const v of order) {
      const got = await oneRun(v.create, v.telemetry(), graph, input);
      ms.get(v.name)!.push(got.ms);
      steps = got.steps;
    }
  }
  const rows = variants.map((v) => {
    const s = [...ms.get(v.name)!].sort((a, b) => a - b);
    const median = quantile(s, 0.5);
    return { name: v.name, median, p25: quantile(s, 0.25), p75: quantile(s, 0.75), p95: quantile(s, 0.95), stepsPerSec: (steps / median) * 1000 };
  });
  const base = rows[0]!.median;
  console.log(`\n${label} (${steps} host steps, ${rounds} rounds)`);
  for (const r of rows) console.log(`  ${r.name.padEnd(8)} median ${r.median.toFixed(1).padStart(7)} ms  p95 ${r.p95.toFixed(1).padStart(7)} ms  ${Math.round(r.stepsPerSec).toString().padStart(7)} steps/s  ${(((r.median - base) / base) * 100).toFixed(1).padStart(6)}% vs ${rows[0]!.name}`);
  return { label, steps, rounds, rows };
}

const main = await mainCore();
// A second copy of main's code in its own module graph: unset is a separate copy too, so this is the fair control.
const mainB = await mainCore();
const sdk = sdkTelemetry();
const offTelemetry = otelTelemetry({ tracer: trace.getTracer("bench"), meter: metrics.getMeter("bench") }); // no SDK registered: no-ops
const contextTelemetry = traceContextTelemetry();
const unset: Variant = { name: "unset", create: createEngine as Create, telemetry: () => undefined };
// Phase 1, the cost check, on its own so the "on" variant's garbage can't land on it: main against this branch unset.
const cost: Variant[] = [
  { name: "main A", create: main.createEngine, telemetry: () => undefined },
  unset,
  { name: "main B", create: mainB.createEngine, telemetry: () => undefined },
];
// Phase 2: what each way of turning it on costs, against unset.
const modes: Variant[] = [
  unset,
  { name: "off", create: createEngine as Create, telemetry: () => offTelemetry },
  { name: "context", create: createEngine as Create, telemetry: () => contextTelemetry },
  { name: "on", create: createEngine as Create, telemetry: () => sdk.telemetry },
];

const ONLY = argv.includes("--only") ? argv[argv.indexOf("--only") + 1] : undefined;
const results = [];
if (ONLY !== "modes") {
  results.push(await measure("linear: main vs unset", cost, linearGraph(SIZE.linear), {}, ROUNDS.linear));
  results.push(await measure("for_each: main vs unset", cost, forEachGraph(SIZE.forEach), { items: items(SIZE.forEach) }, ROUNDS.forEach));
}
if (ONLY !== "cost") {
  results.push(await measure("linear: telemetry modes", modes, linearGraph(SIZE.linear), {}, ROUNDS.linear));
  results.push(await measure("for_each: telemetry modes", modes, forEachGraph(SIZE.forEach), { items: items(SIZE.forEach) }, ROUNDS.forEach));
}
await sdk.close();
console.log(`\nspans exported by "on": ${sdk.spans()}`);

let battery = "";
try {
  battery = execFileSync("pmset", ["-g", "batt"], { encoding: "utf8" }).includes("Battery Power") ? "on battery" : "on AC power";
} catch {}

if (WRITE) {
  const lines = [
    "# What telemetry costs",
    "",
    "`node bench/telemetry.ts`: the engine on the memory store, so only its own work is timed (the worst case for",
    "overhead). Variants take turns round by round. main A and main B are the same code loaded twice: their gap is the noise.",
    "The cost check (main against unset) runs first, on its own, so the recording variants' garbage can't land on it.",
    "",
    `- main: \`${REF}\` at \`${main.sha}\`; this branch: \`${execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: here, encoding: "utf8" }).trim()}\``,
    `- Machine: ${cpus()[0]?.model ?? "?"} × ${cpus().length}, ${Math.round(totalmem() / 2 ** 30)} GB, Node ${process.version}${battery ? `, ${battery}` : ""}`,
    "- unset: no telemetry option. off: @graph-engine/otel with no SDK. context: trace context only (the Worker's).",
    "  on: the OpenTelemetry SDK recording every span and metric, spans exported in batches to nowhere.",
    "",
  ];
  for (const r of results) {
    const base = r.rows[0]!.median;
    lines.push(`## ${r.label}: ${r.steps.toLocaleString("en")} host steps, ${r.rounds} rounds`, "");
    lines.push(`| Variant | Median ms | p25–p75 ms | p95 ms | Steps/s | vs ${r.rows[0]!.name} |`, "|---|---:|---:|---:|---:|---:|");
    for (const row of r.rows) {
      lines.push(`| ${row.name} | ${row.median.toFixed(1)} | ${row.p25.toFixed(1)}–${row.p75.toFixed(1)} | ${row.p95.toFixed(1)} | ${Math.round(row.stepsPerSec).toLocaleString("en")} | ${(((row.median - base) / base) * 100).toFixed(1)}% |`);
    }
    lines.push("");
  }
  writeFileSync(join(here, "TELEMETRY.md"), lines.join("\n"));
  writeFileSync(join(here, "telemetry.json"), JSON.stringify({ ref: REF, sha: main.sha, battery, results }, null, 2) + "\n");
  console.log("wrote bench/TELEMETRY.md");
}
