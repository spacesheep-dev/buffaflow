// The measuring half of bench/cloud.sh, against a deployed bench Worker. Prints one `CLOUDBENCH {json}` line.
//   node bench/cloud.ts cold --base https://… --rev <BENCH_REV of the deploy just made> --engine ts|wasm
//     a new process (so a new connection), right after a deploy (so a new isolate): the first POST /v1/runs to its
//     first byte, that first 10-step run end to end, then the same chain warm (median of 3).
//   node bench/cloud.ts foreach --base https://… --engine ts|wasm
//     one For each over 10,000 (concurrency 20), end to end and on the Worker's clock, and the run object's own
//     account of it (/bench/spent): its calls to the limiter and the time it waited for their answers, the same for
//     the host (20 steps wait at once, so their sum is more than the run took) and the index, and the journal's length.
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

if (mode === "cold") {
  const rev = arg("rev");
  const first = await once(base, `cold_${tag}`, linear(10), 50);
  const warm = [];
  for (let i = 0; i < 3; i++) warm.push(await once(base, `cold_${tag}_warm_${i}`, linear(10), 50));
  // A first answer from the old deploy means the isolate wasn't new: the rep is marked, not counted.
  console.log(`CLOUDBENCH ${JSON.stringify({ engine, mode, rev: first.rev, fresh: first.rev === rev, firstByteMs: r(first.firstByteMs), firstRunMs: r(first.ms), firstRunServerMs: r(first.serverMs), warmFirstByteMs: r(median(warm.map((w) => w.firstByteMs))), warmRunMs: r(median(warm.map((w) => w.ms))), warmRunServerMs: r(median(warm.map((w) => w.serverMs))) })}`);
} else if (mode === "foreach") {
  const t = await once(base, `foreach_${tag}`, forEach(10_000, 20), 50);
  const s = await readJson<{ entries: number; host: number; hostCalls: number; limiter: number; limiterCalls: number; limiterKept?: number; index: number; indexCalls: number; error?: string }>(
    await fetch(`${base}/bench/spent/${t.run}`),
    `GET /bench/spent/${t.run}`,
  );
  if (s.error) throw new Error(`GET /bench/spent/${t.run}: ${s.error}`);
  const limits = process.argv.includes("--limits") ? arg("limits") : "on";
  const out = { engine, mode, limits, ms: r(t.ms), serverMs: r(t.serverMs), limiterMs: s.limiter, limiterCalls: s.limiterCalls, limiterKept: s.limiterKept ?? 0, restMs: r(t.serverMs) - s.limiter, hostMs: s.host, hostCalls: s.hostCalls, indexMs: s.index, indexCalls: s.indexCalls, entries: s.entries };
  console.log(`CLOUDBENCH ${JSON.stringify(out)}`);
} else {
  throw new Error("mode: cold | foreach");
}
await sleep(0);
process.exit(0);
