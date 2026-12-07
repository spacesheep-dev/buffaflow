// Memory under load: parked runs touched at random through the dev server's HTTP API, with the engine's cache of
// runs (maxCachedRuns) evicting all the while. The heap after a GC should stay flat.
//
//   node --expose-gc bench/soak.ts [--minutes 10] [--runs 2000] [--cached 256] [--rate 400] [--no-write]
//
// A touch is one of: read the run, read a page of its events, send it a signal it has seen before (dropped, nothing
// written), open a live view and leave after the first bytes, a malformed body, a run that doesn't exist. None of
// them writes to a journal, so nothing here should grow: any slope is a leak. Writes bench/SOAK.md.
import { writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createEngine, createMemoryBackend, seeded, testNodeTypes, type FakeClock, type Graph } from "../packages/core/src/index.ts";
import { createApiServer } from "../packages/cli/src/server.ts";

const here = dirname(fileURLToPath(import.meta.url));
const arg = (name: string, fallback: number): number => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : fallback;
};
const MINUTES = arg("minutes", 10);
const RUNS = arg("runs", 2000);
const CACHED = arg("cached", 256);
/** Touches a second, all workers together: paced, so the test's own sockets (one per live view) don't run out. */
const RATE = arg("rate", 400);
/** Only this kind of touch (0-5), to find which one leaks; -1: the mix. */
const ONLY = arg("only", -1);
const WRITE = !process.argv.includes("--no-write");
const gc = (globalThis as { gc?: () => void }).gc;
if (!gc) throw new Error("run with: node --expose-gc bench/soak.ts");

/** ev -> a (a host step that parks on an event for a year) -> b */
const graph: Graph = {
  version: "1",
  nodes: [{ id: "ev", type: "test.event" }, { id: "a", type: "test.action" }, { id: "b", type: "test.action" }],
  wires: [{ from: { node: "ev", port: "then" }, to: { node: "a", port: "run" } }, { from: { node: "a", port: "then" }, to: { node: "b", port: "run" } }],
};

const b = createMemoryBackend({});
const host = {
  nodeType: testNodeTypes(),
  cancelJob: async () => {},
  runStep: async () => ({ wait: { on: "event" as const, match: { name: "never" }, timeout: "366d" } }),
};
const engine = createEngine({ store: b.store, timer: b.timer, lock: b.lock, clock: b.clock as FakeClock, host, ids: b.ids, maxCachedRuns: CACHED });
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

const rand = seeded(2026);
const counts: Record<string, number> = {};
const statuses: Record<number, number> = {};
const count = (what: string, status: number): void => {
  counts[what] = (counts[what] ?? 0) + 1;
  statuses[status] = (statuses[status] ?? 0) + 1;
};

async function touch(): Promise<void> {
  const run = runs[Math.floor(rand() * runs.length)]!;
  const r = ONLY >= 0 ? [0.1, 0.5, 0.7, 0.8, 0.9, 0.99][ONLY]! : rand();
  if (r < 0.4) {
    const res = await fetch(`${base}/v1/runs/${run}`);
    await res.arrayBuffer();
    count("read the run", res.status);
  } else if (r < 0.6) {
    const res = await fetch(`${base}/v1/runs/${run}/events?after=${Math.floor(rand() * 5)}&limit=20`);
    await res.arrayBuffer();
    count("read events", res.status);
  } else if (r < 0.75) {
    const res = await post(`/v1/runs/${run}/signal`, JSON.stringify({ id: "soak-1", name: "noise", payload: { n: 1 } }));
    await res.arrayBuffer();
    count("resend a signal", res.status);
  } else if (r < 0.85) {
    const ctl = new AbortController();
    const res = await fetch(`${base}/v1/runs/${run}/watch`, { signal: ctl.signal });
    const reader = res.body!.getReader();
    await reader.read();
    ctl.abort();
    await reader.cancel().catch(() => {});
    count("open a live view and leave", res.status);
  } else if (r < 0.93) {
    const res = await post(`/v1/runs/${run}/${rand() < 0.5 ? "retry" : "signal"}`, rand() < 0.5 ? "{nope" : JSON.stringify({ step: 5, name: [] }));
    await res.arrayBuffer();
    count("a malformed body", res.status);
  } else {
    const res = await fetch(`${base}/v1/runs/run_${Math.floor(rand() * 1e15).toString(36).padStart(26, "0")}`);
    await res.arrayBuffer();
    count("a run that doesn't exist", res.status);
  }
}

interface Sample {
  minute: number;
  heapMB: number;
  rssMB: number;
  touches: number;
}
const mb = (n: number): number => Math.round((n / (1024 * 1024)) * 100) / 100;
const samples: Sample[] = [];
let touches = 0;
const sample = (t0: number): void => {
  gc();
  gc();
  const m = process.memoryUsage();
  const s = { minute: Math.round(((Date.now() - t0) / 60_000) * 100) / 100, heapMB: mb(m.heapUsed), rssMB: mb(m.rss), touches };
  samples.push(s);
  console.log(`${s.minute.toFixed(2).padStart(6)} min  heap ${s.heapMB.toFixed(2).padStart(8)} MB  rss ${s.rssMB.toFixed(1).padStart(7)} MB  ${touches} touches`);
};

const t0 = Date.now();
const end = t0 + MINUTES * 60_000;
sample(t0);
let nextSample = t0 + 15_000;
// Eight at a time, as a few browser tabs would be.
const worker = async (): Promise<void> => {
  while (Date.now() < end) {
    await touch();
    touches++;
    // Ahead of the pace: wait for the clock to catch up.
    const ahead = touches / RATE - (Date.now() - t0) / 1000;
    if (ahead > 0) await new Promise((r) => setTimeout(r, ahead * 1000));
  }
};
const sampler = (async () => {
  while (Date.now() < end) {
    await new Promise((r) => setTimeout(r, Math.max(0, nextSample - Date.now())));
    sample(t0);
    nextSample += 15_000;
  }
})();
await Promise.all([...Array.from({ length: 8 }, worker), sampler]);
await engine.settled();
sample(t0);
server.closeAllConnections();
server.close();

// The slope after the first two minutes (warm-up: JIT, the HTTP client's pools), by least squares.
const steady = samples.filter((s) => s.minute >= Math.min(2, MINUTES / 5));
const n = steady.length;
const mx = steady.reduce((a, s) => a + s.minute, 0) / n;
const my = steady.reduce((a, s) => a + s.heapMB, 0) / n;
const slope = steady.reduce((a, s) => a + (s.minute - mx) * (s.heapMB - my), 0) / (steady.reduce((a, s) => a + (s.minute - mx) ** 2, 0) || 1);
const heaps = steady.map((s) => s.heapMB);
const bad = Object.entries(statuses).filter(([s]) => Number(s) >= 500);
const sha = (() => {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: here }).toString().trim();
  } catch {
    return "?";
  }
})();

const lines = [
  "# Soak: heap under load",
  "",
  `- Commit \`${sha}\`, Node ${process.version}, ${new Date().toISOString().slice(0, 10)}.`,
  `- ${RUNS.toLocaleString("en")} parked runs behind the dev server's HTTP API, touched at random 8 at a time (paced at ${RATE} a second) for ${MINUTES} minutes; the engine keeps ${CACHED} runs in memory and replays the rest when touched.`,
  `- ${touches.toLocaleString("en")} touches, ${Math.round(touches / (MINUTES * 60)).toLocaleString("en")} a second. Answers by status: ${Object.entries(statuses).map(([s, c]) => `${s}: ${c.toLocaleString("en")}`).join(", ")}.`,
  "- The store is the memory store: each run's journal is in the heap from the start and no touch writes to one, so a flat line is the expected result and a slope would be a leak.",
  "",
  "## Result",
  "",
  `| | |`,
  `|---|--:|`,
  `| Heap after GC, first sample | ${samples[0]!.heapMB.toFixed(2)} MB |`,
  `| Heap after GC, last sample | ${samples[samples.length - 1]!.heapMB.toFixed(2)} MB |`,
  `| Steady state (after warm-up): least to most | ${Math.min(...heaps).toFixed(2)} to ${Math.max(...heaps).toFixed(2)} MB |`,
  `| Slope over the steady state | ${slope >= 0 ? "+" : ""}${slope.toFixed(3)} MB a minute |`,
  `| Answers of 500 or more | ${bad.reduce((a, [, c]) => a + c, 0)} |`,
  "",
  "## Touches",
  "",
  "| Touch | Count |",
  "|---|--:|",
  ...Object.entries(counts).sort((a, c) => c[1] - a[1]).map(([what, c]) => `| ${what} | ${c.toLocaleString("en")} |`),
  "",
  "## Samples (every 15 s, after two forced GCs)",
  "",
  "| Minute | Heap MB | RSS MB | Touches so far |",
  "|--:|--:|--:|--:|",
  ...samples.filter((_, i) => i % 4 === 0 || i === samples.length - 1).map((s) => `| ${s.minute.toFixed(2)} | ${s.heapMB.toFixed(2)} | ${s.rssMB.toFixed(1)} | ${s.touches.toLocaleString("en")} |`),
  "",
];
console.log(lines.slice(7, 16).join("\n"));
if (WRITE) {
  writeFileSync(join(here, "SOAK.md"), lines.join("\n"));
  writeFileSync(join(here, "soak.json"), JSON.stringify({ commit: sha, minutes: MINUTES, runs: RUNS, cached: CACHED, touches, statuses, counts, slopeMBPerMinute: slope, samples }, null, 2) + "\n");
}
if (bad.length) process.exitCode = 1;
