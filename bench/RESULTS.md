# Benchmarks

The Worker's numbers below; the Rust core's are in RESULTS-rust.md. These were measured on the TypeScript engine,
before the Worker ran wasm only: the next `pnpm bench:worker` replaces them.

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
