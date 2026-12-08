# Benchmarks: the Rust core

Written by hand on 2026-12-08 07:46 UTC (branch `bfrust`, after the speed pass) from three programs run one after the
other, three rounds, on the same machine:

- TypeScript: `node bench/run.ts --only memory --no-write`
- Rust: `crates/target/release/examples/bench`
- Rust as wasm, in Node 26.12 (V8): `node crates/wasm.mjs --bench` on a module built with `--features bench`

The scenarios, graphs, host and sample counts are RESULTS.md's; the store is each core's own memory store (both keep
the journal as JSON lines). Each cell is the best of the three rounds' medians.

- Machine: Apple M4 Max × 16, on battery, load average 5 to 7 from other work. RESULTS.md was taken on a quiet machine
  on AC: compare the columns below with each other, not with that file.

| Run time, median (ms) | TypeScript | Rust | Rust as wasm | n |
|---|--:|--:|--:|--:|
| linear 1,000 | 4.86 | 3.40 | 4.17 | 30 |
| for_each 10,000 | 71.5 | 41.4 | 50.8 | 15 |
| for_each 10,000, concurrency 100 | 56.4 | 37.2 | 43.3 | 15 |
| resume 10,001-entry run: new engine, wake | 16.7 | 11.7 | 16.0 | 30 |

The three rounds' medians, in order: TS 4.9, 5.3, 5.2 / 71.5, 72.6, 71.7 / 56.4, 58.2, 146 / 17.2, 16.7, 29.4;
Rust 3.4, 3.5, 3.7 / 41.4, 43.9, 47.2 / 39.0, 37.2, 39.5 / 12.1, 11.7, 11.8;
wasm 4.23, 4.17, 4.26 / 51.5, 50.8, 51.1 / 45.0, 43.3, 43.5 / 16.0, 16.1, 16.6.

**Native Rust takes 0.58 to 0.70 of TypeScript's time on all four. As wasm it takes 0.71 to 0.86 on the three runs and
is level on the replay** (0.96: inside the spread between rounds). Before the speed pass Rust was level on a run and
about 2× slower on a replay.

The journals are the same size to the byte, bar the ids (linear: 2,004 entries, 395,378 B; for_each: 40,006 entries).

## What the speed pass changed

None of it changes the journal. On every commit the 37 goldens were byte for byte and the differential runner
(`node crates/diff.ts --cases 2000 --seed N`, a new seed each time, 1 to 6) found every case the same; from the third
commit on the goldens were also replayed through the wasm module (`node crates/wasm.mjs`).

- **A replay reads lines, not entries.** A store that keeps entries as JSON lines hands them over
  (`Store::read_lines`, optional; the memory store does), and each line is read straight into the state: a
  step_started's and a step_done's texts stay in the line, and what the state never reads (node, key) is skipped. Other
  entry types, and a store without lines, go through `read` as before.
- **An entry is read into its type directly** (seq, at, type, then that type's fields), where it was read into a JSON
  map and then into its type. One whose keys come in another order is still read, the old way.
- **Values are shared, not copied.** A step's input and outputs and the graph are held once (`Rc`) by the entry, the
  state and the engine's cache. A node is copied out of the graph for the host when it first runs, not at compile.
- **Entries are written without serde's `flatten`**, step_started and step_done field by field. In a debug build each
  line is checked against the general writer.
- **The engine's own maps hash with FxHash**, mixed once more at the end (its low bits collided in tables). It is not
  proof against chosen keys; the keys are a run's own step ids, node ids and step numbers.
- **Smaller steps.** A step's id is shared with the index, its scope is read off its id, its wait and resume are
  boxed, and its port is gone (nothing read it).
- **compile** works a node type out once per type, reads each wire's ends once, and walks a node's or a wire's few
  keys instead of hashing them.
- Ids and keys are joined without `format!`; a scope's open count stays at 0 instead of leaving the map and coming
  back.

What is left, by a sample profile: on a replay, half the time is the graph itself (reading run_started's 5,000 nodes
into JSON values, then compiling them); on a run, allocation (each entry is built, applied, written and dropped) and
the per-step bookkeeping. JSON values still hash their keys with SipHash (serde_json's map).

## wasm (`wasm32-unknown-unknown`)

`cargo build --profile wasm --target wasm32-unknown-unknown -p buffaflow-wasm`: LTO, panic = abort, stripped, built
for size (opt-level z) except the core, serde_json, indexmap and hashbrown, which are built for speed (opt-level 2).
No wasm-opt on this machine. The module has no imports, and replays the 37 goldens byte for byte
(`node crates/wasm.mjs`).

| | Rust core as wasm | TS Worker |
|---|--:|--:|
| Upload, gzipped (`wrangler deploy --dry-run`) | 255.4 KiB | 120.8 KiB |
| Upload, raw | 736.3 KiB | 560.8 KiB |
| Compile and instantiate in V8 (Node 26), median of 15 (ms) | 0.13 | |

**Speed costs bytes.** The same code at other settings: the module alone gzipped (`gzip -9`), with its bench medians
in ms (one round each, taken before the last change, on the same machine; TS then: 5.09, 67.5, 55.6, 17.8):

| Built at | gzipped | linear | for_each | for_each ×100 | resume |
|---|--:|--:|--:|--:|--:|
| z, all of it | 193 KiB | 6.99 | 84.2 | 77.1 | 24.2 |
| s, all of it | 229 KiB | 5.02 | 61.6 | 51.5 | 18.5 |
| z, the core at 3 | 259 KiB | 4.31 | 53.4 | 48.0 | 17.9 |
| 2, all of it | 285 KiB | 3.95 | 50.1 | 43.4 | 15.4 |
| 3, all of it | 292 KiB | 3.90 | 51.6 | 45.6 | 15.9 |

Built for size alone, wasm is slower than TypeScript on all four. A pool allocator for small blocks in the module was
tried and taken out: better on linear (3.9 against 4.1 ms), worse on the replay (18.5 against 16.7 ms).

- **What the wasm times leave out.** The bench runs with the store and the host inside the module. In a Worker both
  are JavaScript (Durable Object storage, the node handlers), so every store call and host call would cross the
  boundary with its JSON. That cost is not measured here.
- **Cold start was not taken again.** Before the speed pass, in `wrangler dev`: first request 292 ms (median of 5)
  for a probe Worker with a 179 KiB module, 230 ms for an empty Worker, 437 ms for the whole TS Worker through the dev
  stub (not like for like; a busy machine, 216 to 437 ms over five starts). The module is now 255 KiB.
- The wasm side of the upload sizes is the core, its memory store and the fixture runner behind one
  `job(json) -> json` export, in a probe Worker (`crates/buffaflow-wasm/worker`): no Durable Objects, no HTTP routes,
  no telemetry. The TS side is the whole Worker.

## On a SQLite file

One run of each, one after the other, on 2026-12-08 09:32 UTC, main `53d8213`, on AC (34%, charging), load average 5
to 6 (a browser and the desktop apps; no other build or bench):

- TypeScript: `node bench/run.ts --only sqlite --no-write` (store-sqlite, node:sqlite)
- Rust: `crates/target/release/examples/bench` of the `buffaflow` crate (`crates/buffaflow/examples/bench.rs`): the
  memory bench above with the journal in the binary's SQLite store (rusqlite 0.43.0, bundled), a fresh file for each
  run, opened outside the timer. Both stores: WAL, synchronous = NORMAL.

| Median (p95), ms | TypeScript | Rust | n |
|---|--:|--:|--:|
| linear 1,000 | 48.8 (65.8) | 103 (125) | 30 |
| for_each 10,000 | 529 (577) | 1,083 (1,207) | 15 |
| for_each 10,000, concurrency 100 | 139 (145) | 108 (143) | 15 |
| resume 10,001-entry run: new engine, wake | 19.9 (23.6) | 13.2 (14.3) | 30 |
| resume 10,001-entry run: reopen file, new engine, wake | 19.3 (21.2) | 14.3 (15.2) | 30 |

**On a file, Rust takes about twice TypeScript's time where steps run one at a time (2.1×, 2.0×), and less where
they don't: 0.78 with 100 at once, 0.66 to 0.74 on a replay.** A run one step at a time is the store's commits, not
the core: the TS store commits once per append (group commit: an index row whose steps and updated_at alone moved
waits in memory for the next append's transaction, or the end of the tick), and the Rust store commits twice, the
append and then `put_index` in a transaction of its own. With 100 steps at once an append carries many entries, so
commits are few and the core's time shows. The Rust store has no group commit yet.
