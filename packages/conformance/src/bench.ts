// Store benchmarks: appends a second, and replaying a 10,000-entry journal. Any RunStore can be measured.
import type { RunStore } from "@graph-engine/core";
import { indexRow, runId, sampleEntries } from "./helpers.ts";

export interface BenchTarget {
  name: string;
  open(): Promise<{ store: RunStore; close(): Promise<void> }>;
}

export interface Stat {
  median: number;
  p95: number;
}

export interface BenchResult {
  name: string;
  /** One entry per append, one after another, one run: the engine's write pattern. */
  appendsPerSec: number;
  /** Two entries per append (a step's result and the next step's start). */
  appends2PerSec: number;
  /** One-entry appends to 100 runs at once. */
  concurrentAppendsPerSec: number;
  /** Reading a 10,000-entry journal whole, ms. */
  replay10k: Stat;
  /** Reading it in pages of 1,000, ms. */
  replay10kPaged: Stat;
  /** One page of 50 from 10,000 runs, failed first, ms. */
  listRuns: Stat;
}

function stat(xs: number[]): Stat {
  const s = [...xs].sort((a, b) => a - b);
  const at = (q: number) => s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
  return { median: at(0.5), p95: at(0.95) };
}

async function time(fn: () => Promise<unknown>): Promise<number> {
  const t = performance.now();
  await fn();
  return performance.now() - t;
}

export async function benchStore(t: BenchTarget, opts: { appends?: number; iterations?: number } = {}): Promise<BenchResult> {
  const N = opts.appends ?? 3000;
  const iters = opts.iterations ?? 25;
  const b = await t.open();
  try {
    const s = b.store;
    // appends, one entry each
    let run = runId();
    let es = sampleEntries(run, N);
    let seq = 0;
    await s.append(run, es.slice(0, 1), 0); // warm-up
    seq = 1;
    let ms = await time(async () => {
      for (let i = 1; i < N; i++) seq = await s.append(run, [es[i]!], seq);
    });
    const appendsPerSec = ((N - 1) / ms) * 1000;

    run = runId();
    es = sampleEntries(run, N * 2);
    seq = 0;
    ms = await time(async () => {
      for (let i = 0; i < es.length; i += 2) seq = await s.append(run, es.slice(i, i + 2), seq);
    });
    const appends2PerSec = (N / ms) * 1000;

    const runs = Array.from({ length: 100 }, () => runId());
    const per = Math.ceil(N / 100);
    const seqs = new Map(runs.map((r) => [r, 0]));
    ms = await time(() =>
      Promise.all(
        runs.map(async (r) => {
          const e = sampleEntries(r, per);
          for (let i = 0; i < per; i++) seqs.set(r, await s.append(r, [e[i]!], seqs.get(r)!));
        }),
      ),
    );
    const concurrentAppendsPerSec = ((per * 100) / ms) * 1000;

    // replay a 10,000-entry journal
    run = runId();
    es = sampleEntries(run, 10_000);
    seq = 0;
    for (let i = 0; i < es.length; i += 500) seq = await s.append(run, es.slice(i, i + 500), seq);
    const whole: number[] = [];
    const paged: number[] = [];
    for (let i = 0; i < iters; i++) {
      whole.push(
        await time(async () => {
          const got = await s.read(run);
          if (got.length !== 10_000) throw new Error(`read ${got.length}`);
        }),
      );
      paged.push(
        await time(async () => {
          let after = 0;
          for (;;) {
            const page = await s.read(run, after, 1000);
            if (page.length === 0) break;
            after = page[page.length - 1]!.seq;
          }
          if (after !== 10_000) throw new Error(`paged to ${after}`);
        }),
      );
    }

    // the runs list
    const statuses = ["running", "waiting", "done", "failed", "cancelled"] as const;
    const rows = Array.from({ length: 10_000 }, (_, i) =>
      indexRow(runId(), { status: statuses[i % 5]!, startedAt: 1_700_000_000_000 + i, scope: `space_${i % 10}` }),
    );
    for (const r of rows) await s.putIndex(r);
    const list: number[] = [];
    for (let i = 0; i < iters; i++) {
      list.push(await time(() => s.listRuns({ scope: "space_3", failedFirst: true, limit: 50 })));
    }

    return {
      name: t.name,
      appendsPerSec,
      appends2PerSec,
      concurrentAppendsPerSec,
      replay10k: stat(whole),
      replay10kPaged: stat(paged),
      listRuns: stat(list),
    };
  } finally {
    await b.close();
  }
}

const fmt = (n: number) => (n >= 100 ? Math.round(n).toLocaleString("en-US") : n.toFixed(n >= 10 ? 1 : 2));

export function resultsTable(results: BenchResult[]): string {
  const lines = [
    "| Store | Appends/s (1 entry) | Appends/s (2 entries) | Appends/s (100 runs at once) | Replay 10k, median / p95 ms | Replay 10k in pages of 1k | listRuns page, median / p95 ms |",
    "|---|---|---|---|---|---|---|",
  ];
  for (const r of results) {
    lines.push(
      `| ${r.name} | ${fmt(r.appendsPerSec)} | ${fmt(r.appends2PerSec)} | ${fmt(r.concurrentAppendsPerSec)} | ` +
        `${fmt(r.replay10k.median)} / ${fmt(r.replay10k.p95)} | ${fmt(r.replay10kPaged.median)} / ${fmt(r.replay10kPaged.p95)} | ` +
        `${fmt(r.listRuns.median)} / ${fmt(r.listRuns.p95)} |`,
    );
  }
  return lines.join("\n");
}
