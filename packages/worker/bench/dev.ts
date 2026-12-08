// End to end through `wrangler dev`: HTTP in, the Engine entrypoint, a run object, the host binding, and back, for
// each engine build. The clock runs from the POST that starts a run to the GET that first sees it ended.
//   node bench/dev.ts [--engine ts|wasm] [--reps 5]
//   node bench/dev.ts --engine ts|wasm --cold 5      cold start: a new wrangler dev each time
// Scenarios: a 1,000-step chain, a For each over 10,000 items (concurrency 20), and a For each over 1,000 at its
// limiter's cap (4 at once), against a host that answers at once (bench-host.ts). Prints a line a scenario and a `DEVBENCH {json}` line for each.
// Cold start, on a new wrangler dev (so a new workerd, isolate and objects) each rep: the time from spawning it to
// "Ready on" (wrangler's bundling plus workerd loading and compiling the script and any wasm), and the first run on
// it, a 10-step chain, end to end; beside it the same chain once warm. These runs are asked about every millisecond
// (the others every 10). Local only: Cloudflare's own cold start needs a deploy.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forEach, linear, list, median, once as timed, sleep } from "./runs.ts";

const arg = (name: string, d: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1]! : d;
};
const engine = arg("engine", "ts");
const reps = Number(arg("reps", "5"));
const cold = Number(arg("cold", "0"));

const SCENARIOS = [
  { name: "linear 1,000", graph: linear(1000) },
  { name: "for_each 10,000, concurrency 20", graph: forEach(10_000, 20) },
  // At its limit: 20 asked at once, the limiter gives 4, so most asks are refused and wait for a slot.
  { name: "for_each 1,000, limit 4", graph: forEach(1000, 20, "bench.capped") },
];

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });

interface Dev {
  base: string;
  readyMs: number;
  stop(): void;
}

async function startDev(): Promise<Dev> {
  const port = await freePort();
  const state = mkdtempSync(join(tmpdir(), "bf-devbench-"));
  const t0 = performance.now();
  const dev = spawn("npx", ["wrangler", "dev", "-c", "bench/wrangler.toml", ...(engine === "ts" ? [] : ["--env", engine]), "--ip", "127.0.0.1", "--port", String(port), "--persist-to", state, "--show-interactive-dev-session=false"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NO_COLOR: "1" },
  });
  let log = "";
  dev.stdout.on("data", (d) => (log += d));
  dev.stderr.on("data", (d) => (log += d));
  const stop = () => {
    dev.kill("SIGINT");
    rmSync(state, { recursive: true, force: true });
  };
  process.on("exit", stop);
  for (let i = 0; ; i++) {
    if (/Ready on/.test(log)) break;
    if (dev.exitCode !== null || i > 6000) throw new Error(`wrangler dev didn't start:\n${log}`);
    await sleep(10);
  }
  const readyMs = performance.now() - t0;
  return {
    base: `http://127.0.0.1:${port}`,
    readyMs,
    stop: () => {
      stop();
      process.off("exit", stop);
    },
  };
}

const once = async (base: string, scope: string, graph: unknown, pollMs?: number) => (await timed(base, scope, graph, pollMs)).ms;
/**
 * The cold lines ask every millisecond. A 10-step run ends in 30 to 60 ms, and at the default 10 ms an engine whose
 * run ends just after a look is charged a whole look more: wasm's first run read 70 ms against TypeScript's 45 when
 * the runs themselves were 60 and 48.
 */
const COLD_POLL_MS = 1;


if (cold > 0) {
  const ready: number[] = [];
  const first: number[] = [];
  const warm: number[] = [];
  for (let rep = 0; rep < cold; rep++) {
    const dev = await startDev();
    ready.push(dev.readyMs);
    first.push(await once(dev.base, `cold_${rep}`, linear(10), COLD_POLL_MS));
    for (let i = 0; i < 3; i++) warm.push(await once(dev.base, `cold_${rep}_warm_${i}`, linear(10), COLD_POLL_MS));
    dev.stop();
    await sleep(500);
  }
  const row = { engine, name: "cold start", reps: cold, readyMs: Math.round(median(ready)), firstRunMs: Math.round(median(first)), warmRunMs: Math.round(median(warm)), ready: ready.map(Math.round), first: first.map(Math.round) };
  console.log(`${engine.padEnd(4)} to Ready     median ${row.readyMs.toString().padStart(6)} ms  (${list(ready)})`);
  console.log(`${engine.padEnd(4)} first run    median ${row.firstRunMs.toString().padStart(6)} ms  (${list(first)})  10 steps, on a new wrangler dev`);
  console.log(`${engine.padEnd(4)} warm run     median ${row.warmRunMs.toString().padStart(6)} ms  the same chain once warm`);
  console.log(`DEVBENCH ${JSON.stringify(row)}`);
  process.exit(0);
}

const dev = await startDev();
await once(dev.base, "bench_warm", linear(10));
for (const s of SCENARIOS) {
  const ms: number[] = [];
  for (let rep = 0; rep < reps + 1; rep++) {
    const t = await once(dev.base, `bench_${engine}_${s.name.replace(/\W/g, "_")}_${rep}`, s.graph);
    if (rep > 0) ms.push(t); // the first is a warm-up
  }
  const m = median(ms);
  console.log(`${engine.padEnd(4)} ${s.name.padEnd(32)} median ${m.toFixed(0).padStart(6)} ms  (${list(ms)})`);
  console.log(`DEVBENCH ${JSON.stringify({ engine, name: s.name, reps, medianMs: Math.round(m), ms: ms.map(Math.round) })}`);
}
dev.stop();
process.exit(0);
