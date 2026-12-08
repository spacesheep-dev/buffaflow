// The measuring half of bench/cloud.sh, against a deployed bench Worker. Prints one `CLOUDBENCH {json}` line.
//   node bench/cloud.ts cold --base https://… --rev <BENCH_REV of the deploy just made> --engine ts|wasm
//       [--waited-s S --door-ms D --door-warm-ms W]   (cloud.sh's wait for the new version, carried into the line)
//     a new process (so a new connection), right after a deploy (so a new run object on a new version): the first
//     POST /v1/runs to its first byte, that first 10-step run end to end, then the same chain warm (median of 3).
//   node bench/cloud.ts foreach --base https://… --engine ts|wasm
//     one For each over 10,000 (concurrency 20), end to end and on the Worker's clock, and the run object's own
//     account of it (/bench/spent): its calls to the limiter and the time it waited for their answers (and how often the
//     limiter asked for its slots back, pokes: another run waited), the same for
//     the host (20 steps wait at once, so their sum is more than the run took) and the index, and the journal's length.
//   node bench/cloud.ts pair --base https://… --engine ts|wasm
//     two For each runs over 2,000 (concurrency 20 each) started together in one scope, so the 20 slots of "*" are
//     shared and each waits for the other's: both done, how far apart they ended, and their limiter calls and pokes.
// Polls every 50 ms (not dev.ts's 10): each GET crosses the internet, so end to end carries up to a poll and a round
// trip of slack; serverMs (endedAt − startedAt from the run's index) has none.
import { forEach, linear, median, once, readJson, sleep } from "./runs.ts";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) throw new Error(`--${name} is needed`);
  return process.argv[i + 1]!;
};
const mode = process.argv[2];
const base = arg("base");
const engine = arg("engine");
const tag = `${engine}_${Date.now().toString(36)}`;
const r = (x: number) => Math.round(x);
const num = (name: string) => (process.argv.includes(`--${name}`) ? Number(arg(name)) : -1);

if (mode === "cold") {
  const rev = arg("rev");
  const first = await once(base, `cold_${tag}`, linear(10), 50);
  const warm = [];
  for (let i = 0; i < 3; i++) warm.push(await once(base, `cold_${tag}_warm_${i}`, linear(10), 50));
  // A first answer from the old deploy means the isolate wasn't new: the rep is marked, not counted.
  const waited = { waitedS: num("waited-s"), doorMs: num("door-ms"), doorWarmMs: num("door-warm-ms") };
  console.log(`CLOUDBENCH ${JSON.stringify({ engine, mode, rev: first.rev, fresh: first.rev === rev, ...waited, firstByteMs: r(first.firstByteMs), firstRunMs: r(first.ms), firstRunServerMs: r(first.serverMs), warmFirstByteMs: r(median(warm.map((w) => w.firstByteMs))), warmRunMs: r(median(warm.map((w) => w.ms))), warmRunServerMs: r(median(warm.map((w) => w.serverMs))) })}`);
} else if (mode === "foreach") {
  const t = await once(base, `foreach_${tag}`, forEach(10_000, 20), 50);
  const s = await readJson<{ entries: number; host: number; hostCalls: number; limiter: number; limiterCalls: number; limiterKept?: number; pokes?: number; index: number; indexCalls: number; error?: string }>(
    await fetch(`${base}/bench/spent/${t.run}`),
    `GET /bench/spent/${t.run}`,
  );
  if (s.error) throw new Error(`GET /bench/spent/${t.run}: ${s.error}`);
  const limits = process.argv.includes("--limits") ? arg("limits") : "on";
  const out = { engine, mode, limits, ms: r(t.ms), serverMs: r(t.serverMs), limiterMs: s.limiter, limiterCalls: s.limiterCalls, limiterKept: s.limiterKept ?? 0, pokes: s.pokes ?? 0, restMs: r(t.serverMs) - s.limiter, hostMs: s.host, hostCalls: s.hostCalls, indexMs: s.index, indexCalls: s.indexCalls, entries: s.entries };
  console.log(`CLOUDBENCH ${JSON.stringify(out)}`);
} else if (mode === "pair") {
  const scope = `pair_${tag}`;
  const runs = await Promise.all([0, 1].map(() => once(base, scope, forEach(2000, 20), 50)));
  const spent = await Promise.all(runs.map(async (t) => readJson<{ limiterCalls: number; limiterKept?: number; pokes?: number }>(await fetch(`${base}/bench/spent/${t.run}`), `GET /bench/spent/${t.run}`)));
  const sum = (f: (s: (typeof spent)[number]) => number | undefined) => spent.reduce((n, s) => n + (f(s) ?? 0), 0);
  console.log(`CLOUDBENCH ${JSON.stringify({ engine, mode, ms: r(Math.max(...runs.map((t) => t.ms))), apartMs: r(Math.abs(runs[0]!.ms - runs[1]!.ms)), limiterCalls: sum((s) => s.limiterCalls), limiterKept: sum((s) => s.limiterKept), pokes: sum((s) => s.pokes) })}`);
} else {
  throw new Error("mode: cold | foreach | pair");
}
await sleep(0);
process.exit(0);
