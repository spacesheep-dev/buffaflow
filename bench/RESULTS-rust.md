# Benchmarks: the Rust core

Written by hand on 2026-12-08 07:20 UTC from `crates/target/release/examples/bench` (branch `bfrust`) and, a minute apart
on the same machine, `node bench/run.ts --only memory --no-write`. The scenarios, graphs, host and sample counts are
RESULTS.md's; the store is each core's own memory store (both keep the journal as JSON lines).

- Machine: Apple M4 Max × 16, on battery, **busy** (load average 17 to 19 from other work). RESULTS.md was taken on a
  quiet machine on AC, so its TS numbers are lower than the ones here. Compare the two columns below, not the files.

| Run time, median (ms) | TypeScript | Rust | n |
|---|--:|--:|--:|
| linear 1,000 | 9.67 | 10.6 | 30 |
| for_each 10,000 | 119 | 120 | 15 |
| for_each 10,000, concurrency 100 | 93.2 | 98.5 | 15 |
| resume 10,001-entry run: new engine, wake | 29.3 | 55.3 | 30 |

The journals are the same size to the byte, bar the ids (linear: 2,004 entries, 395,378 B; for_each: 40,006 entries).

**Rust is level with TypeScript on a run and about 2× slower on a replay.** It is a port line for line, so it does what
the TS does, with JSON held as `serde_json::Value` (an index map per object, to keep key order): a sample profile is
spread over allocation, SipHash and copies, with no single hot spot left. What was found and fixed on the way: a
whole-plan clone per node in `compile`, and serde buffering every entry twice on read. What would make it fast, in
order of value: typed step state instead of `Value` on the hot path, entries read straight from bytes into state (no
`Value` between), and one arena per transaction. None of it changes the journal.

## wasm (`wasm32-unknown-unknown`)

`cargo build --profile wasm --target wasm32-unknown-unknown -p buffaflow-wasm` (opt-level z, LTO, panic = abort,
stripped; no wasm-opt on this machine). The module has no imports, and replays the 37 goldens byte for byte.

| | Rust core as wasm | TS Worker |
|---|--:|--:|
| Upload, gzipped (`wrangler deploy --dry-run`) | 179.3 KiB | 119.8 KiB |
| Upload, raw | 456.5 KiB | 560.8 KiB |
| First request after `wrangler dev` starts, median of 5 (ms) | 292 | 437 |
| the same for an empty Worker | 230 | 230 |
| Warm request (ms) | 6 | 6 |

- The wasm side is the core, its memory store and the fixture runner behind one `job(json) -> json` export, in a probe
  Worker (`crates/buffaflow-wasm/worker`) that runs one fixture per request. It has no Durable Objects, no HTTP routes
  and no telemetry. The TS side is the whole Worker, asked for `/v1/runs` through the dev stub (two Workers and the
  index object). So the cold starts are not like for like: read them as "loading the wasm core costs about 60 ms over
  an empty Worker in `wrangler dev`", with a spread of 216 to 437 ms over five starts on a busy machine.
- In V8 alone (Node 26), compiling and instantiating the module takes 0.25 ms (median of 15): functions compile lazily.
- At opt-level 3 the module is 896 KiB (287 KiB gzipped); at s, 571 KiB (212 KiB).
