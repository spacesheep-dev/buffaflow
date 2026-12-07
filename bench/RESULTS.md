# Benchmarks

Written by `node bench/run.ts` on 2026-12-07 14:50 UTC. Median and p95 over each task's samples (n).

- Machine: Apple M4 Max × 16, 128 GB, Node v26.12.1
- Bench: `0ba6260` (gecore); core: `0ba6260` (gecore)
- Power: Battery Power
- Host: a stand-in that answers each step at once, so these are the engine's and the store's costs alone.

## Results

| Metric | memory median | memory p95 | sqlite median | sqlite p95 | n | Notes |
|---|--:|--:|--:|--:|--:|---|
| linear 1,000: run time (ms) | 4.91 | 6.21 | 43.2 | 48.4 | 30 |  |
| linear 1,000: steps/s (steps/s) | 203,900 | 161,209 | 23,152 | 20,662 | 30 | 1001 step_done (flow steps too); p95 = rate at the p95 run time |
| linear 1,000: host steps/s (steps/s) | 203,696 | 161,048 | 23,129 | 20,641 | 30 | 1000 host calls |
| linear 1,000: journal bytes/step (B) | 395 | 395 | 395 | 395 | 1 | 2004 entries, 1001 steps done, 395384 B exported |
| linear 1,000: journal bytes/step without run_started (B) | 269 | 269 | 269 | 269 | 1 | run_started (the pinned graph) is 125862 B |
| linear 1,000: disk bytes/step (B) | – | – | 597 | 597 | 1 | db file after a WAL checkpoint |
| for_each 10,000: run time (ms) | 65.5 | 77.7 | 510 | 536 | 15 |  |
| for_each 10,000: steps/s (steps/s) | 305,152 | 257,572 | 39,234 | 37,285 | 15 | 20002 step_done (flow steps too); p95 = rate at the p95 run time |
| for_each 10,000: host steps/s (steps/s) | 152,561 | 128,773 | 19,615 | 18,641 | 15 | 10000 host calls |
| for_each 10,000: journal bytes/step (B) | 312 | 312 | 312 | 312 | 1 | 40006 entries, 20002 steps done, 6237190 B exported |
| for_each 10,000: journal bytes/step without run_started (B) | 312 | 312 | 312 | 312 | 1 | run_started (the pinned graph) is 774 B |
| for_each 10,000: disk bytes/step (B) | – | – | 455 | 455 | 1 | db file after a WAL checkpoint |
| for_each 10,000, concurrency 100: run time (ms) | 52.6 | 62.6 | 133 | 139 | 15 |  |
| for_each 10,000, concurrency 100: steps/s (steps/s) | 380,566 | 319,360 | 150,584 | 144,126 | 15 | 20002 step_done (flow steps too); p95 = rate at the p95 run time |
| for_each 10,000, concurrency 100: host steps/s (steps/s) | 190,264 | 159,664 | 75,284 | 72,056 | 15 | 10000 host calls |
| for_each 10,000, concurrency 100: journal bytes/step (B) | 312 | 312 | 312 | 312 | 1 | 40006 entries, 20002 steps done, 6237211 B exported |
| for_each 10,000, concurrency 100: journal bytes/step without run_started (B) | 312 | 312 | 312 | 312 | 1 | run_started (the pinned graph) is 795 B |
| for_each 10,000, concurrency 100: disk bytes/step (B) | – | – | 454 | 454 | 1 | db file after a WAL checkpoint |
| resume 10,001-entry run: new engine, wake (ms) | 17.3 | 22.4 | 20.4 | 22.1 | 30 | 10001 entries |
| resume 10,001-entry run: reopen file, new engine, wake (ms) | – | – | 21.8 | 24.2 | 30 | 10001 entries |
| waiting run: heap bytes/run (B) | 3,283 | 3,368 | 2,542 | 2,614 | 10 | 1000 runs parked per sample; store + engine, after GC |
| waiting run: journal bytes/run (B) | 1,024 | 1,024 | 1,024 | 1,024 | 10 | export JSONL |
| waiting run: disk bytes/run (B) | – | – | 1,958 | 1,958 | 10 | db file growth, WAL checkpointed |

## How it measures

- **linear**: start → 1,000 `bench.step` actions in a row. **for_each**: one `flow.for_each` over 10,000 items, one host step each, at the default concurrency (1) and at 100. Each item is two `step_done` entries (its iteration and its host step), so host steps/s is the per-item rate. Each sample is a whole run on a fresh store; steps/s counts `step_done` entries.
- **resume**: a run of ~10,000 journal entries parked on a year-long wait. A new engine over the same store calls `wake()`, which must replay the journal and write nothing. On SQLite, also after reopening the file.
- **bytes**: journal bytes are the `exportJournal` JSONL. Heap is `heapUsed` growth after GC across 1,000 parked runs, divided by their count. It includes the memory store's copy of each journal, and the engine's in-memory state for the runs it caches (`maxCachedRuns`, default 256; the rest are replayed when next touched).
- Timers fire only when the bench says (a recorded `wakeAt`, then `wake()`); the clock moves only then. Ids are a counter.
