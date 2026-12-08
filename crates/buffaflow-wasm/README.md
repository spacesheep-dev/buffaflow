# buffaflow-wasm: the core for a Worker

**Status: a proposal. Nothing below is built yet** except the probe (`job`, `alloc`, `free`: one fixture per call,
for size and bench). It is written first so the Worker's owner can say what a Durable Object can't drive.

The module is the Rust core behind raw exports: JSON text in linear memory, no wasm-bindgen. One engine handle per
run; a run's state lives only in its journal, so a handle can be dropped any time and a `wake` on a new one replays.
Nothing inside the module waits: whatever takes an `await` in the Worker comes back as a **need**, and JS answers it
with another call.

## Exports

| Export | |
|---|---|
| `memory` | the linear memory |
| `alloc(len) -> ptr`, `free(ptr, len)` | room for a request; giving an answer's bytes back |
| `call(ptr, len) -> u64` | one request, one answer: `ptr << 32 \| len` of the answer's JSON (UTF-8). JS frees both |

A request is `{"op": …, "handle"?: n, …}`. An answer is always one object (see "The answer"). The module never traps
on bad input: it answers `{"error": {"code": "invalid", …}}`.

## Imports (module `env`, all synchronous)

Strings cross as `(ptr, len)` into the module's memory; an import that returns text calls the module's `alloc` and
returns `ptr << 32 | len` (0: none).

| Import | For | Notes |
|---|---|---|
| `now() -> f64` | the clock, ms | read once per call (the transaction's `at`) |
| `random(ptr, len)` | fills bytes | span ids only. Seeded in tests. Run ids are JS's: every op names its run |
| `node_type(name) -> text` | a `NodeTypeInfo` as JSON, or none | asked once per name per handle, at start and on a replay |
| `append(run, lines, expect_seq) -> f64` | the journal | `lines`: entries joined by `\n`, exactly the bytes to keep (the golden bytes). Returns the last seq, or `-(actual + 1)` on a conflict |
| `read_lines(run, after_seq, limit) -> text` | a replay, the reads | lines joined by `\n`, as stored |
| `last_seq(run) -> f64` | | 0: no journal |
| `put_index(row)`, `get_index(run) -> text` | the run's index row | JSON, camelCase as `RunIndexRow` |
| `put_blob(ref, ptr, len)`, `get_blob(ref) -> bytes` | values too big for an entry | the ref is `sha256:<hex>`, hashed in the module (`crypto.subtle.digest` is async): the core owns its refs, as the TS core does |

These are `RunStore`-level functions, not SQL: RunObject's append also sets `index_behind`, the alarm, the live views
and the test cuts in its own transaction. An import that throws in JS fails the call: the answer is
`{"error": {"code": "internal"}}` and nothing of that transaction is kept (the core drops the run's state and replays).

Not imports: `list_runs` (the Engine entrypoint asks the IndexObject), the timer, the limiter, shared state, job
cancels (all below).

## Ops

| `op` | Request | `result` |
|---|---|---|
| `new` | `{run, options?: {maxJournalEntries?, maxItemsBytes?, limited?: [type or "*"]}}` | `{handle}` |
| `drop` | `{handle}` | |
| `start` | `{handle, req: StartRequest, trace?}` | `{run, existing}` |
| `signal` | `{handle, signal}` | |
| `cancel` | `{handle, reason, actor?}` | |
| `wake` | `{handle}` | |
| `retry` | `{handle, step, actor?}` | |
| `reset` | `{handle, node, actor?}` | |
| `answer` | `{handle, answers: [{id, result}]}` | |
| `get_run` | `{handle}` | a `RunView`, or null |
| `events` | `{handle, after?, limit?}` | `{lines: "…\n…", last}`: one page, the stored lines (watch rows are these) |
| `payload` | `{handle, seq}` | the value, blobs resolved, secrets removed |
| `export` | `{handle, after?, limit?}` | `{text, last, done}`: the JSONL a page at a time (header line on the first) |
| `index_row` | `{handle}` | the `RunIndexRow` rebuilt from the journal (after a crash), or null |
| `check` | `{graph, types}` | `{problems: GraphProblem[]}`. No handle |
| `timeouts` | `{graph, types}` | `{nodes: {id: {type, timeoutMs}}, sharedFields: [name]}`. No handle |

`start`: the Engine entrypoint has claimed the start key and picked the object, as today, so `req.run` is the handle's
run and the core does not claim again (see "Where the core stops").

## The answer

```json
{
  "result": …,
  "error": {"code": "not_found|invalid|conflict|journal_full|internal|busy", "message": "…"},
  "needs": [
    {"id": "n7", "kind": "step", "request": { …StepRequest, "trace": "00-…-…-01" }, "runSeq": 12},
    {"id": "n8", "kind": "limiter", "scope": "s", "type": "http.fetch", "count": 3},
    {"id": "n9", "kind": "shared_state", "scope": "s", "workflow": "w"}
  ],
  "open": false,
  "pending": {"needs": ["n7"], "held": [{"step": "a", "type": "http.fetch"}]},
  "effects": {
    "timer": {"at": 1765190000000},
    "cancelJobs": [{"run": "…", "step": "…", "job": "…", "key": "…"}],
    "releases": [{"scope": "s", "type": "http.fetch", "lease": …}],
    "sharedState": [{"scope": "s", "workflow": "w", "field": "f", "value": …}]
  },
  "appended": {"from": 13, "to": 15},
  "telemetry": {"spans": [ … ], "metrics": [ … ]}
}
```

- `result` or `error`, never both. Codes are the core's `Error::code()`, plus `journal_full` and `busy`.
- `needs`: what JS must answer with `answer`. Every need is listed once, when it is made.
- `open: true`: the call stopped **inside** a transaction (a `limiter` or `shared_state` need). Nothing of it is
  written yet. Until those needs are answered, every other change op on the handle gets `busy`; reads still work and
  show the journal as stored.
  In TS a cancel or signal waits for the run's lock instead: RunObject queues change ops while a call is `open` and
  sends them in order after the answer (the queue is the Worker's).
- The isolate dies while a call is `open` (`ctx.abort`, eviction): nothing was written, so the next `wake` on a new
  handle replays the journal and asks again. Slots granted to the dead call run out with their leases.
- `pending`: all needs not yet answered, and the limiter slots held. Empty: the run is settled as far as this handle
  knows (`settled()`, `testBusy()`, the lease).
- `effects`: for JS to do after the call, in this order. `timer`: `{at}` to set, `{clear: true}` to clear, absent: no
  change. `sharedState` writes and `releases` are best effort, as the TS engine's.
- `appended`: the seqs this call wrote (the import has already stored them).
- `answer`: all answers that came together go in one call and are journaled in one append, in the order their steps
  started. An answer for a need that is gone (timed out, cancelled, reset) is dropped, with no error.
- A `step` need's `result` is a `StepResult`. A `limiter` need's is `{granted: n, leases: […], retryAt?}`: the first
  `n` of `count` were given, in order. A `shared_state` need's is the fields object.

## Where the core stops, and journal order

Today the core stops in one place: a host step. `Host::run_step` returns `None`, the transaction is already written,
and `Engine::answer` carries on. The canned-host goldens and the SDK skeletons (`embed::run_once`) run that way.

The Worker needs two more, both **inside** a transaction, where the TS engine awaits under the run's lock:

| Stop | Where in the core | Before it | Re-entry |
|---|---|---|---|
| shared state read | `begin`, a run with shared fields | only `run_started` is in the transaction's entries | `begin` again, with the fields |
| limiter slot | `start_ready`, `start_attempt`, a For each's next item: before `step_started` | every entry emitted so far stays in the open transaction | the dispatch loop again: steps already started aren't ready any more, the asked one finds its grant |

How: the open transaction (`Ctx`) is parked on the handle instead of being committed or dropped; `answer` puts the
grants in it and re-enters. No abort and no replay, so a stop costs one call, not a journal read. `Limiter::acquire`
gains a third answer, "ask" (today: Ok or Err(retry_at)); the memory and SQLite backends never give it, so **native,
napi and py run the same code and never park**. One engine, one loop.

Journal order: a transaction is written in one append when it finishes, and its entries are in the order the core
emitted them; parking doesn't reorder anything. The limiter is asked for `count` slots of a type at once (all the
ready steps of that type in this pass) where TS asks one at a time and stops at the first refusal; the answer's
"first `n`, then refused" is the same sequence, so the same steps start in the same order with the same `retryAt`.
`at` is the call's first `now()`, kept across the park, as TS reads its clock before it awaits.

Tests that gate it, through this API in Node against the TS engine's journal, byte for byte:
- a limit that refuses part way (2 of 5 granted): the same steps start, in the same order, with the same `retryAt`
  as TS asking one at a time;
- a handle dropped while `open`, then `wake` on a new one: asks again, and ends with the same journal;
- two limited types in one pass.

What I can't promise from reading alone, and those tests settle:
1. that nothing between a transaction's start and each acquire has an effect outside `Ctx` (the payload cache does;
   it is safe to keep);
2. that TS's order across **two** limited types in one pass is the order I ask in (by type, first use first);
3. limiter time in entries: a refusal's `retryAt` reaches the journal only through the timer, not an entry.

The start-key claim is not a stop: the entrypoint claims before it picks the object, and the wasm store's
`claim_start_key` answers the handle's own run. Buffaflow's point 1 asked for a need; say if RunObject needs it.

## Telemetry

The Rust core has none today. To build: the TS engine's spans (activation, append, step) and metrics as rows in
`telemetry`, with ids from `random`, a step's `trace` in its request, and a start's `trace` in `run_started`. It is
the last part I'd build, behind a handle option, so the goldens (which carry no trace) stay as they are.

## Open points

- **`limited`.** RunObject knows which types have a limit; passing them in `new` means an unlimited type never stops.
- **Size.** The API adds parsing for about 16 ops; the fixture runner, the memory store and the canned host (about
  65 KiB raw of today's module) leave the Worker's build. `check` stays in.
- **Tests.** The goldens run through this API in Node (`crates/wasm.mjs`) with a JS store and the canned host
  answering needs, byte for byte, before the Worker sees it.
