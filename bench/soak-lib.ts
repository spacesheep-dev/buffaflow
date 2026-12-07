// What the soaks share: the mix of touches, the pacing, the samples, and SOAK.md (one part per target, from
// soak.<target>.json). bench/soak.ts runs the dev server on the memory store or SQLite; bench/soak-worker.ts
// runs the Worker in local workerd.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { seeded } from "../packages/core/src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));

export const arg = (name: string, fallback: number): number => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : fallback;
};
export const mb = (n: number): number => Math.round((n / (1024 * 1024)) * 100) / 100;

export interface Sample {
  minute: number;
  heapMB: number;
  rssMB: number;
  touches: number;
}

export interface SoakResult {
  target: string;
  /** One line: what served the requests and where the journals were. */
  what: string;
  /** What the heap and RSS columns measure here, and anything that makes this target differ. */
  notes: string[];
  commit: string;
  runtime: string;
  date: string;
  minutes: number;
  runs: number;
  rate: number;
  touches: number;
  statuses: Record<string, number>;
  counts: Record<string, number>;
  slopeMBPerMinute: number;
  samples: Sample[];
}

export interface SoakOptions {
  target: string;
  what: string;
  notes: string[];
  runtime: string;
  base: string;
  runs: string[];
  minutes: number;
  rate: number;
  /** Only this kind of touch (0-5), to find which one leaks; -1: the mix. */
  only?: number;
  /** Heap (after a forced GC where the target can force one), and the process's RSS, in bytes. */
  measure(): Promise<{ heap: number; rss: number }>;
  /** Called before the last sample (e.g. wait for the engine to settle). */
  settle?(): Promise<void>;
}

export const commit = (): string => {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: here }).toString().trim();
  } catch {
    return "?";
  }
};

/**
 * Touch the runs at random for `minutes`, eight at a time, paced at `rate` a second. A touch is one of: read the run,
 * read a page of its events, send it a signal it has seen before (dropped, nothing written), open a live view and
 * leave after the first bytes, a malformed body, a run that doesn't exist. None of them writes to a journal, so
 * nothing should grow: any slope is a leak.
 */
export async function soak(o: SoakOptions): Promise<SoakResult> {
  const { base, runs } = o;
  const only = o.only ?? -1;
  const post = (path: string, body: string) => fetch(base + path, { method: "POST", body, headers: { "content-type": "application/json" } });
  const rand = seeded(2026);
  const counts: Record<string, number> = {};
  const statuses: Record<string, number> = {};
  const count = (what: string, status: number): void => {
    counts[what] = (counts[what] ?? 0) + 1;
    statuses[status] = (statuses[status] ?? 0) + 1;
  };

  async function touch(): Promise<void> {
    const run = runs[Math.floor(rand() * runs.length)]!;
    const r = only >= 0 ? [0.1, 0.5, 0.7, 0.8, 0.9, 0.99][only]! : rand();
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

  const samples: Sample[] = [];
  let touches = 0;
  const t0 = Date.now();
  const end = t0 + o.minutes * 60_000;
  const sample = async (): Promise<void> => {
    const m = await o.measure();
    const s = { minute: Math.round(((Date.now() - t0) / 60_000) * 100) / 100, heapMB: mb(m.heap), rssMB: mb(m.rss), touches };
    samples.push(s);
    console.log(`${s.minute.toFixed(2).padStart(6)} min  heap ${s.heapMB.toFixed(2).padStart(8)} MB  rss ${s.rssMB.toFixed(1).padStart(7)} MB  ${touches} touches`);
  };
  await sample();
  let nextSample = t0 + 15_000;
  const worker = async (): Promise<void> => {
    while (Date.now() < end) {
      await touch();
      touches++;
      // Ahead of the pace: wait for the clock to catch up.
      const ahead = touches / o.rate - (Date.now() - t0) / 1000;
      if (ahead > 0) await new Promise((r) => setTimeout(r, ahead * 1000));
    }
  };
  const sampler = (async () => {
    while (nextSample < end) {
      await new Promise((r) => setTimeout(r, Math.max(0, nextSample - Date.now())));
      await sample();
      nextSample += 15_000;
    }
  })();
  await Promise.all([...Array.from({ length: 8 }, worker), sampler]);
  await o.settle?.();
  await sample();

  // The slope after the first two minutes (warm-up: JIT, the HTTP client's pools), by least squares.
  const steady = steadyOf(samples, o.minutes);
  const n = steady.length;
  const mx = steady.reduce((a, s) => a + s.minute, 0) / n;
  const my = steady.reduce((a, s) => a + s.heapMB, 0) / n;
  const slope = steady.reduce((a, s) => a + (s.minute - mx) * (s.heapMB - my), 0) / (steady.reduce((a, s) => a + (s.minute - mx) ** 2, 0) || 1);
  return {
    target: o.target, what: o.what, notes: o.notes, commit: commit(), runtime: o.runtime, date: new Date().toISOString().slice(0, 10),
    minutes: o.minutes, runs: runs.length, rate: o.rate, touches, statuses, counts, slopeMBPerMinute: slope, samples,
  };
}

const steadyOf = (samples: Sample[], minutes: number): Sample[] => samples.filter((s) => s.minute >= Math.min(2, minutes / 5));
const n = (v: number): string => v.toLocaleString("en");
const bad = (r: SoakResult): number => Object.entries(r.statuses).reduce((a, [s, c]) => a + (Number(s) >= 500 ? c : 0), 0);
export const failed = bad;

const TARGETS = ["memory", "sqlite", "worker"];
const TITLES: Record<string, string> = { memory: "Dev server, memory store", sqlite: "Dev server, SQLite store", worker: "Worker (Durable Objects, in local workerd)" };

function part(r: SoakResult): string[] {
  const steady = steadyOf(r.samples, r.minutes);
  const heaps = steady.map((s) => s.heapMB);
  const rss = steady.map((s) => s.rssMB);
  return [
    `## ${TITLES[r.target] ?? r.target}`,
    "",
    `- ${r.what}`,
    `- Commit \`${r.commit}\`, ${r.runtime}, ${r.date}. ${n(r.runs)} parked runs, ${r.minutes} minutes, paced at ${r.rate} touches a second.`,
    `- ${n(r.touches)} touches, ${n(Math.round(r.touches / (r.minutes * 60)))} a second. Answers by status: ${Object.entries(r.statuses).map(([s, c]) => `${s}: ${n(c)}`).join(", ")}.`,
    ...r.notes.map((l) => `- ${l}`),
    "",
    "| | |",
    "|---|--:|",
    `| Heap, first sample | ${r.samples[0]!.heapMB.toFixed(2)} MB |`,
    `| Heap, last sample | ${r.samples[r.samples.length - 1]!.heapMB.toFixed(2)} MB |`,
    `| Heap, steady state (after warm-up): least to most | ${Math.min(...heaps).toFixed(2)} to ${Math.max(...heaps).toFixed(2)} MB |`,
    `| Heap slope over the steady state | ${r.slopeMBPerMinute >= 0 ? "+" : ""}${r.slopeMBPerMinute.toFixed(3)} MB a minute |`,
    `| RSS, steady state: least to most | ${Math.min(...rss).toFixed(1)} to ${Math.max(...rss).toFixed(1)} MB |`,
    `| Answers of 500 or more | ${bad(r)} |`,
    "",
    "| Touch | Count |",
    "|---|--:|",
    ...Object.entries(r.counts).sort((a, c) => c[1] - a[1]).map(([what, c]) => `| ${what} | ${n(c)} |`),
    "",
    "| Minute | Heap MB | RSS MB | Touches so far |",
    "|--:|--:|--:|--:|",
    ...r.samples.filter((_, i) => i % 4 === 0 || i === r.samples.length - 1).map((s) => `| ${s.minute.toFixed(2)} | ${s.heapMB.toFixed(2)} | ${s.rssMB.toFixed(1)} | ${n(s.touches)} |`),
    "",
  ];
}

/** Save one target's result and rewrite SOAK.md from every target's file. */
export function writeReport(result?: SoakResult): void {
  if (result) writeFileSync(join(here, `soak.${result.target}.json`), JSON.stringify(result, null, 2) + "\n");
  const results = TARGETS.map((t) => join(here, `soak.${t}.json`)).filter((f) => existsSync(f)).map((f) => JSON.parse(readFileSync(f, "utf8")) as SoakResult);
  const lines = [
    "# Soak: heap under load",
    "",
    "Parked runs touched at random over HTTP, eight at a time, for ten minutes. A touch is one of: read the run, read a",
    "page of its events, resend a signal it has seen (dropped, nothing written), open a live view and leave, a malformed",
    "body, a run that doesn't exist. None of them writes to a journal, so memory should stay flat: a slope is a leak.",
    "Samples are taken every 15 s (after a forced GC, except on the Worker); the tables show one a minute.",
    "",
    "`node --expose-gc bench/soak.ts [--store sqlite]` and `node bench/soak-worker.ts`, with `--minutes --runs --rate`.",
    "",
    "| Target | Touches | Heap, steady state | Heap slope | RSS, steady state | 5xx |",
    "|---|--:|--:|--:|--:|--:|",
    ...results.map((r) => {
      const steady = steadyOf(r.samples, r.minutes);
      const h = steady.map((s) => s.heapMB);
      const rss = steady.map((s) => s.rssMB);
      return `| ${TITLES[r.target] ?? r.target} | ${n(r.touches)} | ${Math.min(...h).toFixed(1)} to ${Math.max(...h).toFixed(1)} MB | ${r.slopeMBPerMinute >= 0 ? "+" : ""}${r.slopeMBPerMinute.toFixed(3)} MB/min | ${Math.min(...rss).toFixed(0)} to ${Math.max(...rss).toFixed(0)} MB | ${bad(r)} |`;
    }),
    "",
    ...results.flatMap(part),
  ];
  writeFileSync(join(here, "SOAK.md"), lines.join("\n"));
}
