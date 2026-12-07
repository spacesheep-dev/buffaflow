// The Worker's benchmark: `node bench/worker.ts` (or `pnpm bench:worker`). It runs packages/worker/bench inside
// workerd (Miniflare) and writes the "Worker" part of RESULTS.md, between the two marker lines, and worker.json.
// `node bench/run.ts` keeps that part when it rewrites the rest. `--label <text>` names the run (e.g. "before").
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const dir = join(here, "../packages/worker/bench");
export const WORKER_START = "<!-- worker:start -->";
export const WORKER_END = "<!-- worker:end -->";

interface Row {
  name: string; hostSteps: number; reps: number; ms: number; stepsPerSec: number; usPerStep: number;
  hostUs: number; limiterUs: number; indexUs: number; hostCalls: number; limiterCalls: number; indexCalls: number; entries: number;
}

const labelAt = process.argv.indexOf("--label");
const label = labelAt > 0 ? process.argv[labelAt + 1]! : "";
const out = spawnSync("npx", ["vitest", "run", "-c", "vitest.config.ts", "--silent=false", "--reporter=verbose"], { cwd: dir, encoding: "utf8" });
const rows = (out.stdout + out.stderr).split("\n").filter((l) => l.startsWith("BENCH ")).map((l) => JSON.parse(l.slice(6)) as Row);
if (out.status !== 0 || rows.length === 0) {
  console.error(out.stdout, out.stderr);
  throw new Error("the Worker bench did not finish");
}
let commit = "unknown";
try {
  commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: here, encoding: "utf8" }).trim();
} catch {
  // not a checkout
}
const n = (v: number) => v.toLocaleString("en");
// The numbers to compare with: worker.baseline.json, a copy of an earlier worker.json (the first measurement).
const baseFile = join(here, "worker.baseline.json");
const base = existsSync(baseFile) ? (JSON.parse(readFileSync(baseFile, "utf8")) as { commit: string; label: string; rows: Row[] }) : undefined;
const baseLines = base
  ? [
      "",
      `Baseline at \`${base.commit}\`${base.label ? ` (${base.label})` : ""}:`,
      "",
      "| Run | run time (ms) | host steps/s | per step (µs) | waiting on HOST (µs) | waiting on the limiter (µs) | index pushes (µs) | host / limiter / index calls |",
      "|---|--:|--:|--:|--:|--:|--:|---|",
      ...base.rows.map((r) => `| ${r.name} | ${n(r.ms)} | ${n(r.stepsPerSec)} | ${n(r.usPerStep)} | ${n(r.hostUs)} | ${n(r.limiterUs)} | ${n(r.indexUs)} | ${n(r.hostCalls)} / ${n(r.limiterCalls)} / ${n(r.indexCalls)} |`),
    ]
  : [];
const lines = [
  WORKER_START,
  "## Worker (Durable Objects, in workerd)",
  "",
  `Written by \`node bench/worker.ts\` on ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC at \`${commit}\`${label ? ` (${label})` : ""}. Median of ${rows[0]!.reps} runs after one warm-up run.`,
  "",
  "| Run | run time (ms) | host steps/s | per step (µs) | waiting on HOST (µs) | waiting on the limiter (µs) | index pushes (µs) | host / limiter / index calls |",
  "|---|--:|--:|--:|--:|--:|--:|---|",
  ...rows.map((r) => `| ${r.name} | ${n(r.ms)} | ${n(r.stepsPerSec)} | ${n(r.usPerStep)} | ${n(r.hostUs)} | ${n(r.limiterUs)} | ${n(r.indexUs)} | ${n(r.hostCalls)} / ${n(r.limiterCalls)} / ${n(r.indexCalls)} |`),
  ...baseLines,
  "",
  "- The real Worker in Miniflare, with a host on the same Worker that answers every step at once, so the HOST column is one service-binding call and back. `LIMITS` is the Worker's default without `perMinute` (300 a minute would hold these runs back).",
  "- Each column is time the run object spent waiting for that call, summed and divided by the host steps. Calls overlap (an index push runs beside the next step, and so do the steps of a For each with concurrency), so the columns can add up to more than the time per step. What is left of a step after HOST and the limiter is the run object itself: the engine, its SQLite and its alarm.",
  "- workerd's clock moves only when the object waits for something, so times under a millisecond are sums of many calls, not single measurements.",
  WORKER_END,
];
const block = lines.join("\n");
const file = join(here, "RESULTS.md");
const old = existsSync(file) ? readFileSync(file, "utf8") : "# Benchmarks\n";
const a = old.indexOf(WORKER_START);
const b = old.indexOf(WORKER_END);
const md = a >= 0 && b > a ? old.slice(0, a) + block + old.slice(b + WORKER_END.length) : old.trimEnd() + "\n\n" + block + "\n";
writeFileSync(file, md);
writeFileSync(join(here, "worker.json"), JSON.stringify({ at: new Date().toISOString(), commit, label, rows }, null, 2) + "\n");
console.log(block);
