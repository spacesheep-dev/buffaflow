# Store results

Every store passes one conformance suite, `runConformance()` in `src/suite.ts`: 35 tests covering the journal, read
paging, the run index, start keys, blobs, shared state, the timer, the lock (also across two processes) and the limiter.

| Store | Conformance | Its own tests | Cross-process lock |
|---|---|---|---|
| SQLite (`node:sqlite`, WAL) | 35 / 35 | 6 | yes: a second Node process on the same file |
| Postgres on PGlite | 35 / 35 | 5 | yes: a second process through pglite-socket |
| Postgres through a node-postgres Pool | 32 / 32 | | not run: see below |
| Memory (core) | waiting for the core's memory store | | n/a (one process) |

## Speed

Appends are awaited one after another, the engine's pattern for one run, except in the "100 runs at once" column.
Entries are realistic journal entries of 200 to 400 bytes of JSON. Replay reads all 10,000 entries of one run and
parses them (25 times). The listRuns column reads one page of 50 from 10,000 index rows, failed first, in one scope.
Run it again with `node packages/conformance/bench/run.ts`.

<!-- bench -->
Measured on darwin arm64, Node v26.12.1, 2026-12-07.

| Store | Appends/s (1 entry) | Appends/s (2 entries) | Appends/s (100 runs at once) | Replay 10k, median / p95 ms | Replay 10k in pages of 1k | listRuns page, median / p95 ms |
|---|---|---|---|---|---|---|
| sqlite (file, WAL, synchronous=NORMAL) | 43,451 | 36,260 | 41,442 | 9.56 / 11.2 | 9.70 / 10.7 | 0.10 / 0.14 |
| sqlite (file, WAL, synchronous=FULL) | 13,059 | 12,240 | 12,378 | 9.17 / 10.3 | 9.14 / 9.35 | 0.10 / 0.13 |
| postgres (PGlite, in-process) | 6,520 | 6,634 | 7,707 | 10.3 / 13.1 | 24.2 / 26.3 | 1.37 / 1.66 |
<!-- /bench -->

## How each store keeps its promises

| Promise | SQLite | Postgres |
|---|---|---|
| Atomic append, ConflictError | `BEGIN IMMEDIATE`, check `max(seq)`, insert, commit | One statement: move the run's head row from expectSeq (compare-and-set), insert the entries |
| One start key per scope | `INSERT … ON CONFLICT DO NOTHING`, then read | The same; a racing insert waits for the winner's commit |
| Blobs | `sha256:<hex>` key, `INSERT … ON CONFLICT DO NOTHING` | The same, in `bytea` |
| Timer | A `wakes` table, polled, with a timeout for the soonest wake | The same, plus `LISTEN`/`NOTIFY` so other processes hear a new wake at once |
| At-least-once wakes | Claiming a wake moves it 30 s on; it's deleted only once the handler resolves | The same, claimed with `FOR UPDATE SKIP LOCKED` |
| Lock across processes | A lease row per run on wall-clock time, renewed every lease / 3 | A lease row on the database's clock; a release `NOTIFY`s waiters |
| Crashed lock holder | Its lease runs out (10 s by default) | The same |
| Limiter | Slots and starts tables, counted in one write transaction | The same, under `pg_advisory_xact_lock` per scope and type |

Why lease rows rather than advisory locks for the run lock: an advisory lock belongs to a session, so it can't be held
by a pooled query, and PGlite (one session) would let everyone in. A lease row works through any pool, and a crashed
holder's lease runs out.

## Not checked

- A real Postgres server: Docker wasn't running on the build machine. `GE_PG_URL=postgres://… pnpm test` runs the
  whole suite, cross-process lock included, against one.
- So the limiter's advisory lock is untested: PGlite has one session, so removing it changes no test result here.
- The node-postgres Pool target runs on one connection with no `LISTEN`. pglite-socket serves every client from one
  session, so two connections' messages can interleave. The cross-process tests use one-message queries for that reason.
- Power loss: `synchronous=NORMAL` (the default) can lose the last appends on power loss, not on a process crash. Use
  `durability: "full"` where that matters (about 3× slower appends).
