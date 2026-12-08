# @buffaflow/worker

The engine as a Cloudflare Worker. One Durable Object per run holds its journal; Spacesheep reaches it only
through a service binding. No D1, no R2, no secrets, no public route.

| Piece | What it is |
|---|---|
| `RunObject` | One per run (`RUN.getByName(runId)`). The run's `RunStore` on its own SQLite, its `Timer` on its alarm, and itself as the `Lock`. |
| `IndexObject` | One per scope. The runs list (a row per run), start keys, and "every run" state. |
| `LimiterObject` | One per scope. At most `concurrent` steps of a node type at once, `perMinute` starts a minute (`LIMITS`). |
| `Engine` | The `WorkerEntrypoint` Spacesheep binds: every `EngineApi` call over RPC, and the HTTP routes of `contract.ts` through `fetch()`. |

## The two Workers

Spacesheep → engine, over a service binding to the `Engine` entrypoint:

- `start`, `signal`, `cancel`, `wake`, `retryStep`, `resetToNode`
- `listRuns` (needs `scope`: the index is per scope), `getRun`, `listRunEvents`, `getPayload`, `exportJournal`
- `watchRun(run, afterSeq)`: a `ReadableStream` of JSON lines, one journal entry each; it ends after `run_ended`
- `fetch(request)`: the runs UI's HTTP routes (`/v1/...`), which Spacesheep proxies after its access check.
  `GET /v1/runs/:run/watch` is server-sent events, `id:` = seq, so a reconnect sends `Last-Event-ID`.

Engine → Spacesheep, over the `HOST` service binding to Spacesheep's `GraphSteps` entrypoint (service `spacesheep-app`):

```ts
interface Steps {
  run(req: StepRequest): Promise<StepResult>;               // one non-flow step
  nodeTypes(names: string[]): Promise<NodeTypeInfo[]>;      // the registry, for the types a graph uses
  cancelJob?(req: { run; step; job; key }): Promise<void>;  // stop a hand-off on cancel
}
```

The engine needs a node type synchronously, so a run fetches the types its graph uses before each engine call and
keeps them in its SQLite. It fetches again when one is missing, five minutes old, or not the version the run started on.

## The engine: ENGINE = "ts" | "wasm"

The Worker runs one core, chosen when it is built, never both:

| Build | Entry | Core |
|---|---|---|
| `pnpm run deploy` (default: builds the module, then `wrangler deploy`) | `src/index-wasm.ts` | the Rust core as wasm (`crates/buffaflow-wasm`) |
| `pnpm run deploy:ts` (`wrangler deploy --env ts`) | `src/index.ts` | the TypeScript core (`@buffaflow/core`) |

Everything else (`src/worker.ts`, the run, index and limiter objects) reaches the engine only through
`EngineCore` in `src/engine-core.ts`, which the entry sets. From `@buffaflow/core` the rest of the Worker takes only
types, request parsing (`requests.ts`), the proto converters (`wire.ts`) and small helpers (`util.ts`):
`node bench/bundle.ts` builds both, prints their upload size, and fails if any TS engine module (engine, plan,
check, state, refs, telemetry, memory, testing) reaches the wasm build. `@buffaflow/core` is `"sideEffects": false`
for this. The test Worker hands core's `cannedHost` to the run objects (`useTestHosts`), so no deployed build
carries it.

The wasm build imports the module from `crates/target` (build it first: `pnpm wasm` at the top). `src/engine-wasm.ts`
drives its API (`crates/buffaflow-wasm/README.md`): the module never waits, so each host step, limiter ask and
shared-state read comes back as a need that the run object answers with another call. One queue in it carries every
change call and every batch of step answers, in order, and holds through a call left `open` (waiting on limiter slots
or shared state) until the answer that closes it. If such an ask fails, the handle is dropped and the next wake
replays on a new one. The run object hands the core its store synchronously (`RunSide`): lines are kept byte for byte as
the core wrote them. The limiter is asked for a type's slots by count (`LimiterObject.acquireMany`). Slots come back
by type, so the run object keeps its leases per scope and type and gives back the oldest.

The Worker suite runs on both: `vitest.config.ts` (TS) and `vitest.wasm.config.ts` (wasm, `test/wrangler.wasm.toml`),
both in the top-level `pnpm test`. A test checks each runs the core it means to (`status().engine`).
`node bench/dev.ts --engine wasm` benches the wasm build.

## The alarm

A run has one alarm, set to the earliest of:

- the engine's timer (`Timer.wakeAt`): a wait's deadline, an attempt's deadline, a retry, the limiter's `retryAt`;
- a **lease** while the engine is working (from a call until `settled`): `RESUME_AFTER_MS` ahead. If the object
  dies mid-step (a crash, a deploy), nothing else would call it again: the alarm does, `wake` calls the host again
  for the step that was running (same key), and the run carries on;
- an index row that hasn't reached the scope's `IndexObject` yet (retried with backoff, up to a minute).

## Index rows

The engine calls `putIndex` after each append. The run keeps the row in its SQLite, marked unpushed with a
growing `rev`, and pushes it to `IndexObject(scope)` in the background. The alarm retries until it lands; the index
keeps the highest `rev`, so a late retry never overwrites a newer row.

## Tests

`pnpm test` (in this folder, or the repo root) runs `test/` inside workerd with `@cloudflare/vitest-plugin`
(the renamed `@cloudflare/vitest-pool-workers`). `test/test-worker.ts` is the real Worker plus `FakeSteps`, a host
bound to itself as `HOST`, and `Ledger`, which records every call and side effect by key.

`test/golden.test.ts` runs every graph in `testdata/graphs` in a run object (its SQLite, alarm and lock, and a real
abort for each `restart`) on a test clock, and compares the journal with `testdata/golden`. Its host is core's
`cannedHost` inside the run's isolate, as in `runFixture`: over the HOST binding, answers to steps that run at once
arrive one by one and are journaled in arrival order, which is right but not the golden's order.
`ALLOW_TEST_CLOCK = "1"` (test config only) turns on these hooks; without it they refuse.

## How big a run can get

A run object keeps the run's state in memory (rebuilt from the journal when it wakes) and has 128 MB. Three rules
keep it inside that:

- **A journal is at most 200,000 entries** (`MAX_JOURNAL_ENTRIES`). The run that reaches it fails with
  `journal_full: ...`. State is about 230 bytes an entry, so about 44 MB at the cap, and `getRun` about 14 MB.
- **The state holds no big payloads.** A step's input or outputs over about 256 characters stays in the journal and
  is read back when needed, so 15 KB payloads cost the same memory as empty ones.
- **Every read is a page.** `listRunEvents` gives at most 5,000 entries and about 4 MB a call; page on from the last
  seq until a page is empty. `GET /v1/runs/:run/journal` streams the export; `exportJournal` (one string) is for
  small runs, since an answer between Workers is at most 32 MiB. `exportJournalPages` works inside this Worker only.

Measured with `bench/big.long.ts` in workerd (a For each, concurrency 20) and, for the state, `bench/state-size.ts`
and `bench/state-payloads.ts` at the repo root (Node, same V8: workerd has no heap reading for one object, and local
workerd doesn't enforce the 128 MB):

| run | entries | SQLite | state in memory | resume after abort | `getRun` | every event, paged | `/journal` streamed |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 10,000 items x 4 steps | 100,007 | 17 MB | ~22 MB | 185 ms | 94 ms, 7 MB | 349 ms, 21 pages | 267 ms, 14 MB |
| 10,000 items x 8 steps | 180,007 | 31 MB | ~40 MB | 373 ms | 184 ms, 13 MB | 659 ms, 37 pages | 460 ms, 25 MB |
| 10,000 items x 10 steps | stopped at 200,025, `journal_full` | 35 MB | ~44 MB | 365 ms | 193 ms, 14 MB | 697 ms, 41 pages | 433 ms, 28 MB |
| 2,000 items x 4 steps, 15 KB out of and into each | 20,007 | 220 MB | ~4 MB | 135 ms | 17 ms, 1.4 MB | 358 ms, 51 pages | 1,196 ms, 203 MB |

One For each takes at most 10,000 items and 8 MB of items (over it the run fails with code `items_too_big`: pass
references), so a loop of 9 steps an item is the longest that fits one run; split longer
work over more runs. Not measured: a deployed Worker, where the 128 MB is enforced.

## Not done here

- Blobs live in the run's SQLite, in 1 MB parts; a single journal entry (a run's pinned graph) must stay under 2 MB.
- `listRuns` across scopes (an admin view of every space) needs a second index; today it needs a scope.
- A run object stores nothing until its run starts: `start` makes its tables. Any other call for an id nobody
  started answers 404 (`getRun`: nothing; `wake`: does nothing) and leaves the object without tables, lease or alarm.
  A `start` the engine refuses (a graph that doesn't compile) still leaves the five empty tables.
- Limits and errors of `/v1` (body sizes, 400 with the field, 413, 429, live views): `docs/semantics.md` section 10.
  `test/harden.test.ts` holds the tests, with 800 random requests over every route.
- `watchRun` closes at `run_ended`; a later `retryStep` or `resetToNode` needs a new watch.
