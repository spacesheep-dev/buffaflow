# Benchmarks

Written by `node bench/run.ts` on 2026-12-07 14:47 UTC. Median and p95 over each task's samples (n).

- Machine: Apple M4 Max × 16, 128 GB, Node v26.12.1
- Bench: `339fe13` (gecore); core: `339fe13` (gecore)
- Power: Battery Power
- Host: a stand-in that answers each step at once, so these are the engine's and the store's costs alone.

## Results

| Metric | memory median | memory p95 | sqlite median | sqlite p95 | n | Notes |
|---|--:|--:|--:|--:|--:|---|
| linear 1,000: run time (ms) | 4.89 | 5.93 | 85.3 | 101 | 30 |  |
| linear 1,000: steps/s (steps/s) | 204,832 | 168,677 | 11,729 | 9,945 | 30 | 1001 step_done (flow steps too); p95 = rate at the p95 run time |
| linear 1,000: host steps/s (steps/s) | 204,627 | 168,509 | 11,717 | 9,935 | 30 | 1000 host calls |
| linear 1,000: journal bytes/step (B) | 395 | 395 | 395 | 395 | 1 | 2004 entries, 1001 steps done, 395384 B exported |
| linear 1,000: journal bytes/step without run_started (B) | 269 | 269 | 269 | 269 | 1 | run_started (the pinned graph) is 125862 B |
| linear 1,000: disk bytes/step (B) | – | – | 597 | 597 | 1 | db file after a WAL checkpoint |
| for_each 10,000: run time (ms) | 64.8 | 77.8 | 994 | 1,161 | 15 |  |
| for_each 10,000: steps/s (steps/s) | 308,590 | 257,233 | 20,121 | 17,225 | 15 | 20002 step_done (flow steps too); p95 = rate at the p95 run time |
| for_each 10,000: host steps/s (steps/s) | 154,280 | 128,604 | 10,060 | 8,612 | 15 | 10000 host calls |
| for_each 10,000: journal bytes/step (B) | 312 | 312 | 312 | 312 | 1 | 40006 entries, 20002 steps done, 6237190 B exported |
| for_each 10,000: journal bytes/step without run_started (B) | 312 | 312 | 312 | 312 | 1 | run_started (the pinned graph) is 774 B |
| for_each 10,000: disk bytes/step (B) | – | – | 455 | 455 | 1 | db file after a WAL checkpoint |
| for_each 10,000, concurrency 100: run time (ms) | 51.4 | 61.4 | 142 | 158 | 15 |  |
| for_each 10,000, concurrency 100: steps/s (steps/s) | 388,865 | 325,898 | 140,868 | 126,378 | 15 | 20002 step_done (flow steps too); p95 = rate at the p95 run time |
| for_each 10,000, concurrency 100: host steps/s (steps/s) | 194,413 | 162,933 | 70,427 | 63,183 | 15 | 10000 host calls |
| for_each 10,000, concurrency 100: journal bytes/step (B) | 312 | 312 | 312 | 312 | 1 | 40006 entries, 20002 steps done, 6237211 B exported |
| for_each 10,000, concurrency 100: journal bytes/step without run_started (B) | 312 | 312 | 312 | 312 | 1 | run_started (the pinned graph) is 795 B |
| for_each 10,000, concurrency 100: disk bytes/step (B) | – | – | 454 | 454 | 1 | db file after a WAL checkpoint |
| resume 10,001-entry run: new engine, wake (ms) | 16.4 | 20.2 | 20.7 | 23.0 | 30 | 10001 entries |
| resume 10,001-entry run: reopen file, new engine, wake (ms) | – | – | 21.7 | 24.1 | 30 | 10001 entries |
| waiting run: heap bytes/run (B) | 3,282 | 3,363 | 2,543 | 2,614 | 10 | 1000 runs parked per sample; store + engine, after GC |
| waiting run: journal bytes/run (B) | 1,024 | 1,024 | 1,024 | 1,024 | 10 | export JSONL |
| waiting run: disk bytes/run (B) | – | – | 1,958 | 1,958 | 10 | db file growth, WAL checkpointed |

## How it measures

- **linear**: start → 1,000 `bench.step` actions in a row. **for_each**: one `flow.for_each` over 10,000 items, one host step each, at the default concurrency (1) and at 100. Each item is two `step_done` entries (its iteration and its host step), so host steps/s is the per-item rate. Each sample is a whole run on a fresh store; steps/s counts `step_done` entries.
- **resume**: a run of ~10,000 journal entries parked on a year-long wait. A new engine over the same store calls `wake()`, which must replay the journal and write nothing. On SQLite, also after reopening the file.
- **bytes**: journal bytes are the `exportJournal` JSONL. Heap is `heapUsed` growth after GC across 1,000 parked runs, divided by their count. It includes the memory store's copy of each journal, and the engine's in-memory state for the runs it caches (`maxCachedRuns`, default 256; the rest are replayed when next touched).
- Timers fire only when the bench says (a recorded `wakeAt`, then `wake()`); the clock moves only then. Ids are a counter.
