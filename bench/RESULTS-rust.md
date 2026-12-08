# Benchmarks: the Rust core

## What changed on 2026-12-08

Cloudflare numbers are medians, end to end, TypeScript then wasm; passes differ by about ±2 s. Each line names the
commit it was measured on.

| What | Before | After | Commits |
|---|---|---|---|
| For each 10,000 on Cloudflare, TypeScript | 95.9 s, 10,002 limiter calls | 11.7 s, 222 calls | before `cf-split` 389b854 (2 reps); slot keeping 7d73ac9, measured on 494344c (3 reps) |
| For each 10,000 on Cloudflare, wasm | 20.9 s, 1,001 calls | 10.8 s, 23 calls | the same |
| The same, latest pass | | 11.4 s / 10.4 s | ce65a92 (3 reps) |
| The floor: the same with the limiter off | 6.5 s / 7.9 s | 7.6 s / 6.8 s, then 7.6 s / 8.8 s | 389b854; 494344c; ce65a92 |
| Cold start on Cloudflare: first POST to first byte | | 805 ms / 838 ms | 865fa00 (5 new deploys each) |
| Cold start: first 10-step run on the Worker; the same warm | | 391 / 400 ms; 434 / 440 ms | 865fa00; wasm is the Worker's default from 526d1cd |
| Soak, the two cores' journals compared: 5 seeds × 10,000, in memory and on SQLite | about 1,190 of 10,000 reached an engine | about 8,900 of 10,000; 0 differences | ab780b8 |
| Tried, not kept: warming the module at the Worker's top level | Worker Startup Time 23 to 31 ms (TypeScript) | 34 to 44 ms; the first run's gain is inside the 100 to 150 ms spread | 1efea88 (not merged); note 693bfb8 |
| Tried, no gain, kept: `pending` only when it changes | answers 18.1 MB (30.0 with the limiter) | 7.4 MB (9.1); no speed change on Cloudflare | 26c27cf, e517865; pass ce65a92 |
| Tried, not kept: `wasm-opt -Oz`; core at opt-level "s" | 226,771 bytes gzipped, first run's end 11.07 ms | 223,451, 12.35 ms; 209,808, 9.91 ms, warm 8% to 45% slower | on 3923c0e (table under "the first run") |
| Local, not Cloudflare: index rows pushed to the index object in a For each 10,000 | 46 / 450 | 16 / 17 | 969c9c8 |
| Speed check, 2026-12-08 15:40 UTC, local `wrangler dev` (`bench/dev.ts`), TypeScript / wasm: linear 1,000; For each 10,000 at concurrency 20; For each 1,000 under a limit of 4; first 10-step run; the same warm | | 950 / 1,008 ms; 3,790 / 4,024 ms; 1,089 / 1,086 ms; 45 / 70 ms; 31 / 46 ms | ae38f16 (3 reps; 5 new `wrangler dev` for the first run) |
| Correction to the line above (PROJ-99): its first-run and warm figures were read every 10 ms, which charged wasm a whole look more. Read every 1 ms, TypeScript / wasm: first 10-step run; the same warm | 45 / 70 ms; 31 / 46 ms (10 ms looks) | 48, 45 / 57, 58 ms; 32 / 33 ms. The 10 to 12 ms left on the first run is V8 compiling the module's functions on their first call | df3ffd8 with `bench/dev.ts` asking every 1 ms (2 rounds of 8 new `wrangler dev` each, the engines in turn) |
| Tried, not kept: 1 ms looks on every `bench/dev.ts` scenario, TypeScript / wasm, 10 ms looks against 1 ms (2 rounds of 3 reps, in turn): For each 10,000 at concurrency 20; linear 1,000 | 3,731, 3,757 / 3,949, 3,967 ms; 948, 938 / 941, 965 ms (10 ms looks) | 3,656, 3,892 / 4,115, 4,163 ms; 947, 930 / 1,037, 1,015 ms: wasm reads 4 to 7% slower, TypeScript does not move, because each look is a GET into the run's own object. The scenarios keep 10 ms (under 1% of a run), the cold lines 1 ms; every line now prints `server`, the run's own time on the Worker (For each: 2,831, 2,821 / 3,023, 3,037 ms at 10 ms looks) | on 47942f2; `--poll` |
| Tried again, not kept (PROJ-99): `wasm-opt -Oz` and `-O3` on the shipped module | 600,841 bytes, 228,961 gzipped; a new process's first run 9.2 to 9.5 ms; For each 10,000 through the API 112 to 113 ms | `-Oz` 525,975 / 226,773, 11.5 to 11.6 ms, 109 to 112 ms; `-O3` 530,910 / 226,766, 11.4 ms, 111 ms: the first run is 2 ms slower, warm level | on df3ffd8 (binaryen 132; `crates/wasm-cold.mjs`, 2 rounds of 31 processes; `crates/wasm-api-bench.mjs`, 2 rounds) |
| Speed check, 2026-12-08 16:00 UTC, TypeScript engine in memory against 54fba36 (medians of 8 rounds, the two taken in turn): linear 1,000; For each 10,000; the same at concurrency 100; resume 10,001 entries | 5.58, 75.5, 61.2 ms against 4.99, 69.3, 54.4: 9 to 13% slower (ae38f16; the cause is 3b67ec1) | 5.18, 70.5, 55.6, 17.5 ms against 5.06, 70.1, 55.0, 17.7: +2.3%, +0.6%, +1.0%, -1.1% | 454dc99 |
| The same check, Rust: native, as wasm, and through the wasm API | | native and wasm level or faster than this file's tables; the API 3 to 7% slower, the first run 3% (inside the spread) | ae38f16 |
| Soak after 454dc99: seeds 101 and 202 × 10,000, in memory | | 0 differences | 454dc99 |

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

Two rounds, TypeScript then Rust in each, on 2026-12-08 09:38 to 09:41 UTC, main `5228f1f` with the Rust store's
group commit, on AC (42%, charging), load average 4.8 at the start and 8.0 at the end (a browser, the desktop apps
and other agents' work; no other bench):

- TypeScript: `node bench/run.ts --only sqlite --no-write` (store-sqlite, node:sqlite)
- Rust: `crates/target/release/examples/bench` of the `buffaflow` crate (`crates/buffaflow/examples/bench.rs`): the
  memory bench above with the journal in the binary's SQLite store (rusqlite 0.43.0, bundled), a fresh file for each
  run, opened outside the timer. Both stores: WAL, synchronous = NORMAL, group commit.

| Median (p95), ms, round 1 / round 2 | TypeScript | Rust | Rust / TS, better medians | n |
|---|--:|--:|--:|--:|
| linear 1,000 | 48.9 (52.4) / 48.0 (56.6) | 39.9 (44.9) / 40.1 (125) | 0.83 | 30 |
| for_each 10,000 | 555 (593) / 562 (581) | 449 (472) / 472 (760) | 0.81 | 15 |
| for_each 10,000, concurrency 100 | 147 (158) / 149 (165) | 109 (468) / 104 (111) | 0.71 | 15 |
| resume 10,001-entry run: new engine, wake | 20.3 (23.8) / 25.4 (33.3) | 16.7 (22.2) / 14.8 (19.5) | 0.73 | 30 |
| resume 10,001-entry run: reopen file, new engine, wake | 21.6 (23.7) / 26.2 (30.3) | 15.2 (16.2) / 16.5 (18.7) | 0.70 | 30 |

**On a file, Rust takes 0.70 to 0.83 of TypeScript's time.** One step at a time it was 2.1× before the Rust store
had group commit (103 ms and 1,083 ms for the first two rows, one run on main `53d8213`): a run one step at a time
is the store's commits, and the Rust store committed twice per append, the append and then `put_index` in a
transaction of its own. Now both stores commit once: an index row whose steps and updated_at alone moved waits in
memory for the next append's transaction (the TS store also writes it when the tick ends; the Rust store on a list,
when the binary has nothing waiting, before it lends a run, and when the connection closes), and a row with no
indexed column changed is one UPDATE that leaves the five indexes alone. After a crash a run's index row may be one
append behind its journal, never ahead; the append marked it and the next open rebuilds it
(`crates/buffaflow/tests/group_commit.rs`). The p95s of 125, 760 and 468 are one slow run each under the load.

## The Worker's wasm API against the TypeScript engine, in memory

`node crates/wasm-api-bench.mjs`, one Node process, this Mac, load average 5.0. Each sample is one whole run. wasm:
through `call` (crates/buffaflow-wasm), the journal in a JS array, every step, limiter slot and timer crossing as
JSON text, as a Worker's run object drives it; the module is the Worker's build (no features, built for size).
TypeScript: packages/core on its memory backend. Medians, ms.

| Scenario | wasm API | TS | wasm / TS | Calls into the module |
|---|---|---|---|---|
| linear 1,000, no limiter | 16.7 | 5.85 | 2.85 | 1,003 |
| for_each 10,000, no limiter | 141 | 81.8 | 1.72 | 10,003 |
| for_each 10,000, concurrency 100, no limiter | 88.2 | 63.2 | 1.40 | 103 |
| linear 1,000, a limiter that never refuses | 28.5 | 5.96 | 4.79 | 2,003 (1,000 open) |
| for_each 10,000, a limiter that never refuses | 250 | 78.6 | 3.17 | 20,003 (10,000 open) |
| for_each 10,000, concurrency 100, a limiter that never refuses | 122 | 63.3 | 1.92 | 203 (100 open) |
| for_each 1,000, 20 asked, 4 allowed | 18.5 | 12.1 | 1.53 | 503 (250 open, 249 refused) |
| resume 10,005 entries: new handle, wake | 17.9 | 16.4 | 1.09 | 1 |

What it says:

- **Inside the module the engine is faster than TypeScript** (today, the store in the module too: 3.98 against
  5.84 ms, 52.2 against 72.5, 45.1 against 60.3 and 15.4 against 18.3 on the four scenarios). **Through the API it is slower in memory, 1.1 to 4.8 times**, and
  what it loses is the crossing: of about 17 us a call on linear, the engine's transaction is about 5; the rest is
  the request parsed into a value, the step need and the answer written out, and JS encoding one and parsing the
  other. A limiter doubles the calls (each pass is left open once, as TS awaits once).
- In a Worker a step is a storage write and an RPC to the host, milliseconds each, so 10 to 15 us a call should not
  show end to end: packages/worker/bench/dev.ts is the measure for that, not this table.
- The capped case was 601 ms (49 times TS) when every refusal replayed the journal; with the engine's guess of what
  a refused type will give (buffaflow-wasm/README.md) it is 18.5, the same ratio as the rest.
- Two things would take time off the crossing, neither done: the wasm crate built for speed (linear 16.7 to 13.7,
  for_each 141 to 123; the module grows 306.9 to 372 KiB gzipped), and the module's own JSON in place of serde's
  values (size step 2), which also drops the copy every request makes.

## Size step 2: the core's own JSON (no serde, serde_json or indexmap)

`crates/buffaflow-core/src/json.rs` is the value, the ordered object, the reader and the writer; the contract's types
read and write themselves by hand. The Worker's module (no features), and the same benches as above on this Mac,
load average 6 to 7. Medians, ms.

| | Before (185c6cc) | After | TS |
|---|---|---|---|
| Worker's module, raw bytes | 844,684 | 593,671 | |
| Worker's module, gzip -9 | 306,857 (299.7 KiB) | 226,760 (221.4 KiB) | |
| In the module: linear 1,000 | 3.98 | 3.76 | 5.84 |
| In the module: for_each 10,000 | 52.2 | 46.1 | 72.5 |
| In the module: for_each 10,000, concurrency 100 | 45.1 | 37.8 | 60.3 |
| In the module: resume 10,001 entries | 15.4 | 8.16 | 18.3 |
| Through the API: linear 1,000, no limiter | 16.7 | 11.3 | 5.52 |
| Through the API: for_each 10,000, no limiter | 141 | 111 | 79.5 |
| Through the API: for_each 10,000, concurrency 100, no limiter | 88.2 | 68.0 | 61.6 |
| Through the API: linear 1,000, a limiter that never refuses | 28.5 | 19.1 | 6.13 |
| Through the API: for_each 10,000, a limiter that never refuses | 250 | 182 | 77.9 |
| Through the API: for_each 10,000, concurrency 100, a limiter that never refuses | 122 | 89.1 | 65.4 |
| Through the API: for_each 1,000, 20 asked, 4 allowed | 18.5 | 13.4 | 11.8 |
| Through the API: resume 10,005 entries | 17.9 | 9.70 | 16.8 |

Smaller and faster on every row; a replay is nearly twice as fast (a journal line as the engine writes it is read
straight off, field by field, with no visitor between). The native binary on SQLite, same day: linear 37.9, for_each
401, concurrency 100 95.6, resume 8.50 and 9.53 after a reopen (the table above has 39.9, 449, 109, 16.7, 15.2).

What is left in the module, by part (twiggy on a build with names): the core 331K raw (engine 111K, contract 44K,
state 42K, check 40K, plan 37K, json 36K, util 17K), the API 65K, core/alloc/std 94K (20K of it float parsing and
printing, 17K `fmt`), data 50K, hashbrown 34K, dlmalloc and sha2 14K.

## What a new isolate pays: the first run (crates/wasm-cold.mjs)

`node crates/wasm-cold.mjs --module a.wasm --module b.wasm`: every sample is a new Node process (V8, as workerd has),
which compiles the module, instantiates it and takes a 10-step run through `call` to its end, then again, and a
tenth time. Medians of 21 to 31 processes, ms, Mac load 7. The TypeScript engine's first runs stand beside it (its
import is not timed).

| Module | Raw bytes | gzip -9 | Compile | Instantiate | First run | Second | Tenth | To the first run's end |
|---|---|---|---|---|---|---|---|---|
| After size step 2 (3923c0e) | 593,709 | 226,771 | 0.68 | 0.15 | 9.99 | 0.41 | 0.28 | 10.81 |
| **`call` split (this commit)** | 593,148 | 226,388 | 0.67 | 0.15 | 9.19 | 0.41 | 0.28 | 10.01 |
| TypeScript engine | | | | | 4.63 | 0.40 | 0.19 | 4.63 |

Compiling and instantiating the module is under a millisecond: V8 compiles a wasm function the first time it is
called (Liftoff, on the calling thread), whole, so the first run pays for every function it touches, at about 30
microseconds a KB of function body. With `--no-wasm-lazy-compilation` the same module compiles in 4.5 ms (on all
cores) and its first run takes 0.9. `--trace-wasm-compilation-times` on a build with names says what a first run
touches: 306 of the module's 730 functions, 296 KB of its 540 KB of code. The biggest was `api::call`, 32.7 KB with
every op inlined into it, compiled for a `new` that needs none of it (`new` alone took 2 ms). The ops that ask about
a graph, `new`, the read ops and the close of an open call are functions of their own now and `call` is 1.5 KB: a
first run touches 267 KB. What is left is the run's own path: `plan::compile` 30 KB, `Handle::change` 16, `apply` 16,
`start_ready` 13.5, `finish` 13, `resolve_input` 10, then 300 small ones.

Tried and not kept, each against the same module in the same run of the script:

| Variant | Raw bytes | gzip -9 | To the first run's end | Bench through the API | Why not |
|---|---|---|---|---|---|
| As built (core at opt-level 2) | 593,709 | 226,771 | 11.07 | as above | |
| `wasm-opt -Oz --converge` (binaryen 132) | 519,799 | 223,451 | 12.35 | flat | 12% fewer raw bytes, 1.5% gzipped, and the first run is slower, not faster; `-O3` 524,199 raw, the same |
| The same on df3ffd8's module (600,841 raw, 228,961 gzipped; first run 9.20 and 9.50 in two rounds): `-Oz` | 525,975 | 226,773 | first run 11.53, 11.59 | flat (for_each 109 to 112 against 112 to 113) | the first run is 2 ms slower again; binaryen needs `--enable-bulk-memory` and the other features rustc now emits |
| `-O3` on the same | 530,910 | 226,766 | first run 11.44, 11.37 | flat (111) | the same |
| Core and hashbrown at opt-level "s" | 544,282 | 209,808 | 9.91 | 8% to 45% slower (linear 13.2 against 12.3, for_each 127 against 110, capped 20.0 against 12.5, resume 13.3 against 9.2) | trades speed |
| Core and hashbrown at opt-level "z" | 440,718 | 179,389 | 8.82 | slower again (a warm 10-step run 0.54 against 0.42) | trades speed |
| Core at opt-level 1 | 591,977 | 227,253 | 10.99 | not run | no smaller |


## Tried and not kept: warming the module at the Worker's top level

The idea: instantiate the module at the Worker's top level and take one small run through it there, so V8 compiles
the run's path while the isolate starts and not inside the first request (branch `first-run`, 1efea88, not merged).

| | wasm, as it is | wasm, warmed | TypeScript |
|---|---|---|---|
| Node: warm-up at startup / first 10-step run (ms) | none / 9.45 | 11.00 / 0.70 | none / 4.30 |
| Local workerd, 10 new isolates: first POST to first byte (ms) | 74.9 | 60.3 | 57.6 |
| Local workerd: first 10-step run on the Worker (ms) | 32 | 23 | 23 |
| Cloudflare: Worker Startup Time, as wrangler reports it (ms) | | 34 to 44 | 23 to 31 |
| Cloudflare: first run on the Worker, fresh reps (ms) | 400 (the pass before) | 348 (3 reps) | 483 (2 reps; 391 the pass before) |
| Cloudflare: first POST to first byte (ms) | | 851 | 968 |

Local workerd loads the script before any request, so the warm-up is free there and takes 15 ms off the first
request. On Cloudflare it is about 9 ms more startup, which every new isolate pays, for requests that run no graph
too (a list, a read), and cold reps spread by 100 to 150 ms, so a gain of 10 ms can't be seen. The work is moved, not
saved, so it stays out: the first run pays the lazy compile, as before.
