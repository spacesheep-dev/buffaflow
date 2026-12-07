# Benchmarks

Written by `node bench/run.ts` on 2026-12-07 14:27 UTC. Median and p95 over each task's samples (n).

- Machine: Apple M4 Max × 16, 128 GB, Node v26.12.1
- Bench: `4daf662` (gehammer); core: `4daf662` (gehammer)
- Power: AC Power
- Host: a stand-in that answers each step at once, so these are the engine's and the store's costs alone.

## Results

| Metric | memory median | memory p95 | sqlite median | sqlite p95 | n | Notes |
|---|--:|--:|--:|--:|--:|---|
| linear 1,000: run time (ms) | 4.85 | 6.50 | 97.2 | 145 | 30 |  |
| linear 1,000: steps/s (steps/s) | 206,499 | 153,955 | 10,301 | 6,894 | 30 | 1001 step_done (flow steps too); p95 = rate at the p95 run time |
| linear 1,000: host steps/s (steps/s) | 206,293 | 153,802 | 10,291 | 6,887 | 30 | 1000 host calls |
| linear 1,000: journal bytes/step (B) | 395 | 395 | 395 | 395 | 1 | 2004 entries, 1001 steps done, 395359 B exported |
| linear 1,000: journal bytes/step without run_started (B) | 269 | 269 | 269 | 269 | 1 | run_started (the pinned graph) is 125837 B |
| linear 1,000: disk bytes/step (B) | – | – | 597 | 597 | 1 | db file after a WAL checkpoint |
| for_each 10,000: run time (ms) | 66.4 | 79.2 | 1,060 | 1,146 | 15 |  |
| for_each 10,000: steps/s (steps/s) | 301,350 | 252,484 | 18,872 | 17,459 | 15 | 20002 step_done (flow steps too); p95 = rate at the p95 run time |
| for_each 10,000: host steps/s (steps/s) | 150,660 | 126,229 | 9,435 | 8,729 | 15 | 10000 host calls |
| for_each 10,000: journal bytes/step (B) | 312 | 312 | 312 | 312 | 1 | 40006 entries, 20002 steps done, 6237159 B exported |
| for_each 10,000: journal bytes/step without run_started (B) | 312 | 312 | 312 | 312 | 1 | run_started (the pinned graph) is 743 B |
| for_each 10,000: disk bytes/step (B) | – | – | 455 | 455 | 1 | db file after a WAL checkpoint |
| for_each 10,000, concurrency 100: run time (ms) | 54.2 | 64.5 | 143 | 192 | 15 |  |
| for_each 10,000, concurrency 100: steps/s (steps/s) | 368,849 | 309,896 | 140,239 | 103,981 | 15 | 20002 step_done (flow steps too); p95 = rate at the p95 run time |
| for_each 10,000, concurrency 100: host steps/s (steps/s) | 184,406 | 154,933 | 70,113 | 51,985 | 15 | 10000 host calls |
| for_each 10,000, concurrency 100: journal bytes/step (B) | 312 | 312 | 312 | 312 | 1 | 40006 entries, 20002 steps done, 6237178 B exported |
| for_each 10,000, concurrency 100: journal bytes/step without run_started (B) | 312 | 312 | 312 | 312 | 1 | run_started (the pinned graph) is 762 B |
| for_each 10,000, concurrency 100: disk bytes/step (B) | – | – | 454 | 454 | 1 | db file after a WAL checkpoint |
| resume 10,001-entry run: new engine, wake (ms) | 16.0 | 19.4 | 21.3 | 23.3 | 30 | 10001 entries |
| resume 10,001-entry run: reopen file, new engine, wake (ms) | – | – | 21.3 | 24.2 | 30 | 10001 entries |
| waiting run: heap bytes/run (B) | 3,268 | 3,374 | 1,749 | 1,807 | 10 | 1000 runs parked per sample; store + engine, after GC |
| waiting run: journal bytes/run (B) | 1,003 | 1,003 | 1,003 | 1,003 | 10 | export JSONL |
| waiting run: disk bytes/run (B) | – | – | 1,864 | 1,864 | 10 | db file growth, WAL checkpointed |

## How it measures

- **linear**: start → 1,000 `bench.step` actions in a row. **for_each**: one `flow.for_each` over 10,000 items, one host step each, at the default concurrency (1) and at 100. Each item is two `step_done` entries (its iteration and its host step), so host steps/s is the per-item rate. Each sample is a whole run on a fresh store; steps/s counts `step_done` entries.
- **resume**: a run of ~10,000 journal entries parked on a year-long wait. A new engine over the same store calls `wake()`, which must replay the journal and write nothing. On SQLite, also after reopening the file.
- **bytes**: journal bytes are the `exportJournal` JSONL. Heap is `heapUsed` growth after GC across 1,000 parked runs, divided by their count. It includes the memory store's copy of each journal, and the engine's in-memory state for the runs it caches (`maxCachedRuns`, default 256; the rest are replayed when next touched).
- Timers fire only when the bench says (a recorded `wakeAt`, then `wake()`); the clock moves only then. Ids are a counter.
