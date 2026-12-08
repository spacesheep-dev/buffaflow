// What the soaks share: the mix of touches, the pacing, the samples, and SOAK.md (one part per target, from
// soak.<target>.json). bench/soak.ts runs the dev server on the memory store or SQLite; bench/soak-worker.ts
// runs the Worker in local workerd.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { engineAt } from "../packages/cli/src/remote.ts";
import { seeded, signalToProto } from "../packages/core/src/index.ts";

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

/** What the slow WatchRun readers did (the Connect soak). */
export interface SlowResult {
  readers: number;
  delayMs: number;
  /** The long run's journal: entries, and bytes as exported. */
  entries: number;
  bytes: number;
  /** Whole journals read, first entry to last. */
  passes: number;
  entriesRead: number;
  /** Streams the server ended early (too slow, or an error): the reader carried on from the last seq it saw. */
  dropped: number;
  /** Entries that came out of order or twice. */
  outOfOrder: number;
}

export interface SoakResult {
  target: string;
  /** "connect": the touches went through EngineService. Unset: the /v1 JSON routes. */
  api?: "connect";
  slow?: SlowResult;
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
  /** "connect": the same touches through an EngineService client (Connect over HTTP/1.1). Default: the /v1 JSON routes. */
  api?: "json" | "connect";
  /**
   * Connect only. Readers that take a long journal slowly, beside the touches: each opens WatchRun on `run` from the
   * start, waits `delayMs` after every entry, leaves at `lastSeq`, and starts again.
   */
  slow?: { run: string; lastSeq: number; bytes: number; readers: number; delayMs: number };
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

  // Over Connect an answer is counted under the HTTP status its code has on a unary call, so both soaks read alike.
  const client = o.api === "connect" ? engineAt(base) : undefined;
  // By Connect's code numbers: canceled 1, invalid_argument 3, deadline_exceeded 4, not_found 5, already_exists 6,
  // permission_denied 7, resource_exhausted 8, failed_precondition 9, aborted 10, unimplemented 12, unavailable 14,
  // unauthenticated 16. Anything else (unknown, internal, data_loss, not a Connect error) is a 500.
  const HTTP: Record<number, number> = { 1: 499, 3: 400, 4: 504, 5: 404, 6: 409, 7: 403, 8: 429, 9: 400, 10: 409, 12: 501, 14: 503, 16: 401 };
  const statusOf = (err: unknown): number => HTTP[(err as { code?: number } | null)?.code ?? 0] ?? 500;
  const called = async (what: string, call: () => Promise<unknown>): Promise<void> => {
    try {
      await call();
      count(what, 200);
    } catch (err) {
      count(what, statusOf(err));
    }
  };

  async function touchConnect(): Promise<void> {
    const run = runs[Math.floor(rand() * runs.length)]!;
    const r = only >= 0 ? [0.1, 0.5, 0.7, 0.8, 0.9, 0.99][only]! : rand();
    if (r < 0.4) {
      await called("read the run", () => client!.getRun({ run }));
    } else if (r < 0.6) {
      await called("read events", () => client!.listRunEvents({ run, afterSeq: Math.floor(rand() * 5), limit: 20 }));
    } else if (r < 0.75) {
      await called("resend a signal", () => client!.sendSignal({ run, signal: signalToProto({ id: "soak-1", name: "noise", payload: { n: 1 } }) }));
    } else if (r < 0.85) {
      const ctl = new AbortController();
      await called("open a live view and leave", async () => {
        // The first message is the run's first entry: then leave, as a closed tab does.
        for await (const _ of client!.watchRun({ run }, { signal: ctl.signal })) break;
        ctl.abort();
      });
    } else if (r < 0.93) {
      // Not a message the client can make: straight to the call's path.
      const res = await post(`/graphengine.v1.EngineService/${rand() < 0.5 ? "RetryStep" : "SendSignal"}`, rand() < 0.5 ? "{nope" : JSON.stringify({ step: 5, name: [] }));
      await res.arrayBuffer();
      count("a malformed body", res.status);
    } else {
      await called("a run that doesn't exist", () => client!.getRun({ run: `run_${Math.floor(rand() * 1e15).toString(36).padStart(26, "0")}` }));
    }
  }

  async function touch(): Promise<void> {
    if (client) return touchConnect();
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
  // The slow readers, beside the paced touches. One that is dropped carries on from the last seq it saw.
  const slow: SlowResult | undefined = o.slow && client
    ? { readers: o.slow.readers, delayMs: o.slow.delayMs, entries: o.slow.lastSeq, bytes: o.slow.bytes, passes: 0, entriesRead: 0, dropped: 0, outOfOrder: 0 }
    : undefined;
  const slowReader = async (): Promise<void> => {
    const { run, lastSeq, delayMs } = o.slow!;
    while (Date.now() < end) {
      let seq = 0;
      while (seq < lastSeq && Date.now() < end) {
        const ctl = new AbortController();
        try {
          for await (const m of client!.watchRun({ run, afterSeq: seq }, { signal: ctl.signal })) {
            if (!m.entry) continue;
            if (m.entry.seq !== seq + 1) slow!.outOfOrder++;
            seq = m.entry.seq;
            slow!.entriesRead++;
            if (seq >= lastSeq || Date.now() >= end) break;
            await new Promise((r) => setTimeout(r, delayMs));
          }
        } catch {
          slow!.dropped++;
          await new Promise((r) => setTimeout(r, 250));
        }
        ctl.abort();
      }
      if (seq >= lastSeq) slow!.passes++;
    }
  };
  await Promise.all([...Array.from({ length: 8 }, worker), sampler, ...(slow ? Array.from({ length: slow.readers }, slowReader) : [])]);
  await o.settle?.();
  await sample();
  if (slow) console.log(`slow readers: ${slow.readers} at a time, ${slow.passes} whole journals (${slow.entries} entries, ${mb(slow.bytes)} MB), ${slow.entriesRead} entries read, ${slow.dropped} ended early, ${slow.outOfOrder} out of order`);

  // The slope after the first two minutes (warm-up: JIT, the HTTP client's pools), by least squares.
  const steady = steadyOf(samples, o.minutes);
  const n = steady.length;
  const mx = steady.reduce((a, s) => a + s.minute, 0) / n;
  const my = steady.reduce((a, s) => a + s.heapMB, 0) / n;
  const slope = steady.reduce((a, s) => a + (s.minute - mx) * (s.heapMB - my), 0) / (steady.reduce((a, s) => a + (s.minute - mx) ** 2, 0) || 1);
  return {
    target: o.target, ...(client ? { api: "connect" as const } : {}), ...(slow ? { slow } : {}), what: o.what, notes: o.notes, commit: commit(), runtime: o.runtime, date: new Date().toISOString().slice(0, 10),
    minutes: o.minutes, runs: runs.length, rate: o.rate, touches, statuses, counts, slopeMBPerMinute: slope, samples,
  };
}

const steadyOf = (samples: Sample[], minutes: number): Sample[] => samples.filter((s) => s.minute >= Math.min(2, minutes / 5));
const n = (v: number): string => v.toLocaleString("en");
const bad = (r: SoakResult): number => Object.entries(r.statuses).reduce((a, [s, c]) => a + (Number(s) >= 500 ? c : 0), 0);
export const failed = bad;

const TARGETS = ["memory", "sqlite", "worker", "memory-connect", "sqlite-connect", "worker-connect"];
const TITLES: Record<string, string> = {
  memory: "Dev server, memory store", sqlite: "Dev server, SQLite store", worker: "Worker (Durable Objects, in local workerd)",
  "memory-connect": "Dev server, memory store, over Connect", "sqlite-connect": "Dev server, SQLite store, over Connect", "worker-connect": "Worker, over Connect",
};

/**
 * Before a Connect soak: one more run with a long journal, for the slow readers. `entries` signals of `bytes` each,
 * every one written (nothing waits for them), sent eight at a time.
 */
export async function longRun(base: string, start: () => Promise<string>, entries = 1500, bytes = 4096): Promise<{ run: string; lastSeq: number; bytes: number }> {
  const client = engineAt(base);
  const run = await start();
  let i = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (i < entries) {
      const n = i++;
      await client.sendSignal({ run, signal: signalToProto({ id: `long-${n}`, name: "noise", payload: { n, text: "y".repeat(bytes) } }) });
    }
  }));
  let size = 0;
  for await (const page of client.exportJournal({ run })) size += page.lines.length;
  const lastSeq = (await client.getRun({ run })).run!.lastSeq;
  if (lastSeq < entries) throw new Error(`the long run has ${lastSeq} entries, expected at least ${entries}`);
  return { run, lastSeq, bytes: size };
}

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
    ...(r.slow
      ? [
          `| Slow WatchRun readers at a time (${r.slow.delayMs} ms after each entry) | ${r.slow.readers} |`,
          `| The journal they read | ${n(r.slow.entries)} entries, ${(r.slow.bytes / (1024 * 1024)).toFixed(1)} MB |`,
          `| Whole journals read / entries read | ${n(r.slow.passes)} / ${n(r.slow.entriesRead)} |`,
          `| Streams ended early by the server (the reader carried on from its last seq) | ${n(r.slow.dropped)} |`,
          `| Entries out of order or twice | ${n(r.slow.outOfOrder)} |`,
        ]
      : []),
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
    "With `--api connect` the same touches go through an EngineService client (Connect over HTTP/1.1, binary), counted under",
    "the HTTP status of each answer's code, and four more readers take a long journal slowly with WatchRun all the while:",
    "from the first entry, a pause after each, then again. Their reads are not in the touch counts.",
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
