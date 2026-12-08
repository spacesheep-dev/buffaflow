# Benchmarks

Written by `node bench/run.ts` on 2026-12-08 00:58 UTC. Median and p95 over each task's samples (n).

- Machine: Apple M4 Max × 16, 128 GB, Node v26.12.1
- Bench: `84ae271` (gecore-names); core: `84ae271` (gecore-names)
- Power: AC Power
- Host: a stand-in that answers each step at once, so these are the engine's and the store's costs alone.

## Results

| Metric | memory median | memory p95 | sqlite median | sqlite p95 | n | Notes |
|---|--:|--:|--:|--:|--:|---|
| linear 1,000: run time (ms) | 5.71 | 6.88 | 46.3 | 87.2 | 30 |  |
| linear 1,000: steps/s (steps/s) | 175,424 | 145,517 | 21,599 | 11,478 | 30 | 1001 step_done (flow steps too); p95 = rate at the p95 run time |
| linear 1,000: host steps/s (steps/s) | 175,249 | 145,372 | 21,577 | 11,466 | 30 | 1000 host calls |
| linear 1,000: journal bytes/step (B) | 395 | 395 | 395 | 395 | 1 | 2004 entries, 1001 steps done, 395384 B exported |
| linear 1,000: journal bytes/step without run_started (B) | 269 | 269 | 269 | 269 | 1 | run_started (the pinned graph) is 125862 B |
| linear 1,000: disk bytes/step (B) | – | – | 606 | 606 | 1 | db file after a WAL checkpoint |
| for_each 10,000: run time (ms) | 74.9 | 88.4 | 506 | 521 | 15 |  |
| for_each 10,000: steps/s (steps/s) | 267,157 | 226,214 | 39,499 | 38,386 | 15 | 20002 step_done (flow steps too); p95 = rate at the p95 run time |
| for_each 10,000: host steps/s (steps/s) | 133,565 | 113,096 | 19,748 | 19,191 | 15 | 10000 host calls |
| for_each 10,000: journal bytes/step (B) | 312 | 312 | 312 | 312 | 1 | 40006 entries, 20002 steps done, 6237190 B exported |
| for_each 10,000: journal bytes/step without run_started (B) | 312 | 312 | 312 | 312 | 1 | run_started (the pinned graph) is 774 B |
| for_each 10,000: disk bytes/step (B) | – | – | 455 | 455 | 1 | db file after a WAL checkpoint |
| for_each 10,000, concurrency 100: run time (ms) | 54.2 | 63.8 | 129 | 138 | 15 |  |
| for_each 10,000, concurrency 100: steps/s (steps/s) | 369,355 | 313,463 | 154,970 | 144,492 | 15 | 20002 step_done (flow steps too); p95 = rate at the p95 run time |
| for_each 10,000, concurrency 100: host steps/s (steps/s) | 184,659 | 156,716 | 77,477 | 72,239 | 15 | 10000 host calls |
| for_each 10,000, concurrency 100: journal bytes/step (B) | 312 | 312 | 312 | 312 | 1 | 40006 entries, 20002 steps done, 6237211 B exported |
| for_each 10,000, concurrency 100: journal bytes/step without run_started (B) | 312 | 312 | 312 | 312 | 1 | run_started (the pinned graph) is 795 B |
| for_each 10,000, concurrency 100: disk bytes/step (B) | – | – | 455 | 455 | 1 | db file after a WAL checkpoint |
| resume 10,001-entry run: new engine, wake (ms) | 17.7 | 23.2 | 18.8 | 22.8 | 30 | 10001 entries |
| resume 10,001-entry run: reopen file, new engine, wake (ms) | – | – | 19.5 | 22.6 | 30 | 10001 entries |
| waiting run: heap bytes/run (B) | 3,304 | 3,440 | 2,070 | 2,207 | 10 | 1000 runs parked per sample; store + engine, after GC |
| waiting run: journal bytes/run (B) | 1,024 | 1,024 | 1,024 | 1,024 | 10 | export JSONL |
| waiting run: disk bytes/run (B) | – | – | 1,962 | 1,962 | 10 | db file growth, WAL checkpointed |

## How it measures

- **linear**: start → 1,000 `bench.step` actions in a row. **for_each**: one `flow.for_each` over 10,000 items, one host step each, at the default concurrency (1) and at 100. Each item is two `step_done` entries (its iteration and its host step), so host steps/s is the per-item rate. Each sample is a whole run on a fresh store; steps/s counts `step_done` entries.
- **resume**: a run of ~10,000 journal entries parked on a year-long wait. A new engine over the same store calls `wake()`, which must replay the journal and write nothing. On SQLite, also after reopening the file.
- **bytes**: journal bytes are the `exportJournal` JSONL. Heap is `heapUsed` growth after GC across 1,000 parked runs, divided by their count. It includes the memory store's copy of each journal, and the engine's in-memory state for the runs it caches (`maxCachedRuns`, default 256; the rest are replayed when next touched).
- Timers fire only when the bench says (a recorded `wakeAt`, then `wake()`); the clock moves only then. Ids are a counter.

<!-- worker:start -->
## Worker (Durable Objects, in workerd)

Written by `node bench/worker.ts` on 2026-12-08 00:57 UTC at `84ae271` (at gecore-names, host over Workers RPC). Median of 5 runs after one warm-up run.

| Run | run time (ms) | host steps/s | per step (µs) | waiting on HOST (µs) | waiting on the limiter (µs) | index pushes (µs) | host / limiter / index calls |
|---|--:|--:|--:|--:|--:|--:|---|
| linear 1,000 | 635 | 1,575 | 635 | 266 | 274 | 5 | 1,000 / 1,000 / 2 |
| for_each 1,000 | 647 | 1,546 | 647 | 235 | 297 | 3 | 1,000 / 1,001 / 2 |
| for_each 1,000, concurrency 20 | 456 | 2,193 | 456 | 1,586 | 397 | 5 | 1,000 / 1,001 / 2 |

### The host over Connect (`HOST_PROTOCOL = "connect"`)

Written by `node bench/worker.ts --host connect` on 2026-12-08 00:58 UTC at `84ae271`. Median of 5 runs after one warm-up run. The same runs; each step is a RunStep call to the host's HostService (binary), through the same binding's fetch.

| Run | run time (ms) | host steps/s | per step (µs) | waiting on HOST (µs) | waiting on the limiter (µs) | index pushes (µs) | host / limiter / index calls |
|---|--:|--:|--:|--:|--:|--:|---|
| linear 1,000 | 900 | 1,111 | 900 | 505 | 303 | 6 | 1,000 / 1,000 / 2 |
| for_each 1,000 | 869 | 1,151 | 869 | 470 | 307 | 3 | 1,000 / 1,001 / 2 |
| for_each 1,000, concurrency 20 | 703 | 1,422 | 703 | 4,444 | 606 | 9 | 1,000 / 1,001 / 2 |

Baseline at `dbb3ddc` (before any Worker speed work):

| Run | run time (ms) | host steps/s | per step (µs) | waiting on HOST (µs) | waiting on the limiter (µs) | index pushes (µs) | host / limiter / index calls |
|---|--:|--:|--:|--:|--:|--:|---|
| linear 1,000 | 1,214 | 824 | 1,214 | 350 | 730 | 507 | 1,000 / 2,000 / 1,001 |
| for_each 1,000 | 1,264 | 791 | 1,264 | 367 | 755 | 521 | 1,000 / 2,000 / 1,001 |
| for_each 1,000, concurrency 20 | 631 | 1,585 | 631 | 1,525 | 580 | 149 | 1,000 / 2,000 / 101 |

- The real Worker in Miniflare, with a host on the same Worker that answers every step at once, so the HOST column is one service-binding call and back. `LIMITS` is the Worker's default without `perMinute` (300 a minute would hold these runs back).
- Each column is time the run object spent waiting for that call, summed and divided by the host steps. Calls overlap (an index push runs beside the next step, and so do the steps of a For each with concurrency), so the columns can add up to more than the time per step. What is left of a step after HOST and the limiter is the run object itself: the engine, its SQLite and its alarm.
- workerd's clock moves only when the object waits for something, so times under a millisecond are sums of many calls, not single measurements.
<!-- worker:end -->
