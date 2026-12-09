# buffaflow-wasm: the core for a Worker

**Status: built.** `src/api.rs` is the ops, `src/io.rs` the imports, `glue.mjs` the JS side of the raw ABI (a Worker
imports it next to the `.wasm`), and `crates/wasm.mjs` runs every golden through it in Node ("Tests", below).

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

Strings cross as `(ptr, len)` into the module's memory; an import that returns text or bytes calls the module's
`alloc`, writes them there and returns `ptr << 32 | len` as an i64 (0: none; the module frees it). `glue.mjs` does
this: a Worker hands it an object with `now`, `random`, `nodeType`, `append`, `readLines`, `lastSeq`, `putIndex`,
`getIndex`, `putBlob`, `getBlob` for the run object whose call is running (a call never awaits, so one is running at
a time in an isolate), and gets `call(io, request) -> answer`.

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
and the test cuts in its own transaction. An import that throws in JS fails the call: the glue catches it and hands
the module a failure (NaN, all ones, or 1 from the two `put`s), the answer is `{"error": {"code": "internal"}}` with
the thrown value as `error.cause`, and nothing of that transaction is kept (the core drops the run's state and
replays). The same call made again carries on.

Not imports: `list_runs` (the Engine entrypoint asks the IndexObject), the timer, the limiter, shared state, job
cancels (all below).

## Ops

| `op` | Request | `result` |
|---|---|---|
| `new` | `{run, options?: {maxJournalEntries?, maxItemsBytes?, limited?: [type or "*"], trace?: bool}}` | `{handle}` |
| `drop` | `{handle}` | |
| `start` | `{handle, req: StartRequest, trace?: {traceparent, tracestate?}}` | `{run, existing}` |
| `signal` | `{handle, signal}` | |
| `cancel` | `{handle, reason}` | |
| `wake` | `{handle}` | |
| `retry` | `{handle, step, actor?}` | |
| `reset` | `{handle, node, actor?}` | |
| `answer` | `{handle, answers: [{id, result}]}` | the result of the op it finishes, when it finishes one that was open |
| `get_run` | `{handle}` | a `RunView`, or null |
| `payload` | `{handle, seq}` | the value, blobs resolved, secrets removed |
| `export` | `{handle, after?, limit?}` | `{text, last, done}`: the JSONL a page at a time (header line on the first; `limit` lines, 2,000 unless said) |
| `index_row` | `{handle}` | the `RunIndexRow` rebuilt from the journal (after a crash), or null |
| `check` | `{graph, types}` | `{problems: GraphProblem[]}`. No handle. `types`: a list of `NodeTypeInfo`, or an object by name; the flow types are added, and win |
| `timeouts` | `{graph, types}` | `{nodes: {id: {type, timeoutMs}}, sharedFields: [name]}`. No handle. The limiter's holds are the longest `timeoutMs` per `type` |
| `flow_node_types` | `{}` | `NodeTypeInfo[]`. No handle |
| `node_types_from` | `{set}` | `NodeTypeInfo[]`: a type for each RPC tagged `(buffaflow.v1.node)` in `set`, buf's JSON descriptor set (`buf build -o set.json`). No handle |

There is no `events` op: a watch reads the stored lines from the Worker's own store. `withoutChoices` (EngineCore)
is three lines of JS over a `NodeTypeInfo` and has no op.

`start`: the Engine entrypoint has claimed the start key and picked the object, as today, so `req.run` is the handle's
run and the core does not claim again (see "Where the core stops").

## The answer

```json
{
  "result": …,
  "error": {"code": "not_found|invalid|conflict|internal|busy", "message": "…"},
  "needs": [
    {"id": "n8", "kind": "limiter", "scope": "s", "type": "http.fetch", "count": 3},
    {"id": "n9", "kind": "shared_state", "scope": "s", "workflow": "w"},
    {"id": "n7", "kind": "step", "request": { …StepRequest, "trace": {"traceparent": "00-…-…-01"} }, "runSeq": 12}
  ],
  "open": false,
  "pending": {"needs": ["n7"], "held": [{"step": "a", "type": "http.fetch"}]},
  "effects": {
    "timer": {"at": 1765190000000},
    "cancelJobs": [{"run": "…", "step": "…", "job": "…", "key": "…"}],
    "releases": [{"scope": "s", "type": "http.fetch"}],
    "sharedState": [{"scope": "s", "workflow": "w", "field": "f", "value": …}]
  },
  "appended": {"from": 13, "to": 15}
}
```

`open` is always there; `needs`, `effects` and `appended` only when they have something, and `pending` only when
the caller can't work it out (below).

- `result` or `error`, never both, and neither while the op is `open`. Codes are the core's `Error::code()`; a run
  that fills its journal ends `failed` with code `journal_full` in its `run_ended`, which is not a call's error.
- `needs`: what JS must answer with `answer`. Every need is listed once, when it is made.
- `open: true`: the op stopped before anything of it was written, for a `limiter` or a `shared_state` need. The
  `answer` that brings **all** of those needs' results finishes it: its answer has the op's own `result` (a start's
  `{run, existing}`) or `error`, or is `open` again with new needs (a slot was refused and the op, worked out again,
  asks for others). Until then every other change op on the handle, a step's `answer` too, gets `busy`; reads still
  work and show the journal as stored.
  In TS a cancel or signal waits for the run's lock instead: RunObject queues change ops while a call is `open` and
  sends them in order after the answer (the queue is the Worker's).
- The isolate dies while a call is `open` (`ctx.abort`, eviction): nothing was written, so the next `wake` on a new
  handle replays the journal and asks again. Slots granted to the dead call run out with their leases.
- `pending`: all needs not yet answered (`needs`, their ids), and the limiter slots held by steps at the host
  (`held`). Empty: the run is settled as far as this handle knows (`settled()`, `testBusy()`, the lease). The rule:
  - **It is left out when the caller can work it out.** Then the waiting needs are the ones waiting after the
    handle's answer before, less those this call's `answers` named, plus this answer's own `needs`. A caller keeps
    that set and changes it so on every answer without `pending`; on an answer with `pending` it replaces the set.
  - **It is there on a handle's first answer, whatever the op**, so a caller that made a new handle (the isolate
    died and the run was reloaded) starts from the module's view and never from one it kept.
  - **It is there whenever that sum would be wrong:** a need went without its answer (its step timed out, was
    cancelled or reset, or an open op was worked out again and asks for other needs), or an answered need still
    waits.
  - A step need answered by an `answer` that is left `open` counts as answered: it is not listed again.
  - **`held` comes only with `pending`**, and is as of that answer. An answer without `pending` says nothing of the
    slots held: a caller that needs them asks.
  - `{"op": "pending", "handle": h}` is a read whose answer always has it (result `null`).
- `effects`: for JS to do after the call and **before it answers the call's needs**, in this order (a slot given
  back here is one the limiter can give to the `limiter` need beside it). `timer`: `{at}` to set, `{clear: true}` to
  clear, absent: no change. `sharedState` writes and `releases` are best effort, as the TS engine's. A release names
  the scope and type, not a lease: the engine holds slots by type, and any lease of that type will do.
- `appended`: the seqs this call wrote (the import has already stored them).
- `answer`: all answers that came together go in one call and are journaled in one append, in the order their steps
  started. An answer for a need that is gone (timed out, cancelled, reset) is dropped, with no error.
- A `step` need's `result` is a `StepResult`. A `limiter` need's is `{granted: n, retryAt?}` (`acquireMany`'s
  answer; `leases` and anything else in it are not read): the first `n` of `count` were given, in order, and
  `retryAt` is when to ask again for the one after them. A `shared_state` need's is the fields object.

## Where the core stops, and journal order

The core stops in one place inside the module: a host step. `Host::run_step` returns `None`, the transaction is
already written, and `Engine::answer_all` carries on with the answers that came together.

The two things the TS engine awaits **inside** a transaction, under the run's lock, are not stops in the core. A
call path can't be left half way and come back to (`acquire` is called from the walk, from a retry, from a For
each's next item, from a result's handling), so the transaction is worked out whole and written, or not, after:

| Awaited in TS | Here |
|---|---|
| a limiter slot | `Limiter::asks` is true for the handle's `limited` types. The engine takes each such slot as given, works the transaction out, writes nothing and ends the call with `Error::Parked`: the op is `open`, with one `limiter` need per type (`count`: how many, in the order asked). `Engine::grant` takes the answers. All given: the transaction is written as it was worked out. Fewer: it is dropped and the op is made again inside the same `answer` call, at the same `at`, with the answers standing in for the limiter slot by slot: given, given, refused at `retryAt` |
| the run's shared state (`begin`, a graph with an every-run field) | the store's read notes the need and fails; nothing is written yet. The op is `open` with a `shared_state` need, and the start is made again with the fields, at the same `at` |

So a slot that is given costs one more call and no more work. A slot that is refused, when the transaction was
worked out as if it were given, costs working it out again, from the journal (the state the first try changed is
dropped): a replay. A run at its limit would pay that on every pass, so the engine **guesses**: once a type has been
refused, a transaction is worked out with only as many of its slots as the run has given back since (a limit on how
many run at once), or with none until the refusal's `retryAt` (a limit on time), and takes the refusal of the next
one as given too. The need then asks for one slot more than the transaction took, and "that many, then refused" is
the answer that writes it as it stands, with the refusal's time. Any other answer (more room than guessed, or less)
is the replay above, and the guess is corrected. A guess decides how often a transaction is worked out twice, never
what is written: `tests/limiter_asks.rs` and `crates/wasm.mjs` hold every answer to the limiter asked slot by slot.
`bench/RESULTS-rust.md` has the cost: a For each of 1,000 with 20 asked and 4 allowed went from 601 ms to 18.5.

Journal order: a transaction is written in one append when it is done, and its entries are in the order the core
emitted them. The limiter is asked for `count` slots of a type at once where TS asks one at a time and stops at the
first refusal; the answer's "first `n`, then refused" is the same sequence, so the same steps start in the same order
with the same `retryAt`. `at` is the call's first `now()`, kept while the op is open, as TS reads its clock before
it awaits. **Native, napi and py run the same engine**: their limiters never ask, so nothing parks there.

The start-key claim is not a stop: the entrypoint claims before it picks the object, and the module's
`claim_start_key` answers the handle's own run.

## Tests

`cargo build --profile wasm --target wasm32-unknown-unknown -p buffaflow-wasm --features probe`, then
`node crates/wasm.mjs`: a store, a clock, a canned host and a limiter in JS, every need answered as a Worker would.

- every golden through `call`, byte for byte, and its stored index row against `index_row` and `get_run`;
- every fixture under six limits (one at a time, two, per minute, both, two limited types, never refusing): the
  API's journal against the journal of the limiter at hand inside the module (the `probe` feature's `job`, which asks
  slot by slot), `retryAt` and all;
- the same with the handle dropped each time a call is left open (the isolate died) and the op made again on a new
  one: the same journal;
- shared state asked once, read into the run and written back, with and without a limit; a start's trace; a store
  that throws; the ops with no handle; bad input.

The core's own gate is `buffaflow-core/tests/limiter_asks.rs` (no wasm): the same three cases against `Engine`.

## Trace context

The module makes no spans and no metrics: the Worker's telemetry is the Worker's. It carries W3C trace context only.
A `start` with a `trace` gives the run a span in that trace (`run_started.trace`: the same trace id and flags, a new
span id from `random`, `tracestate` kept); a start with none gives it a new sampled trace when the handle was made
with `trace: true`, and no trace otherwise (the goldens have none). Every `step` need's `request.trace` is a new
span in the run's trace. A `traceparent` that isn't `00-<32 hex>-<16 hex>-<2 hex>` counts as none.

## The first run

V8 compiles a wasm function on its first call, so a new isolate's first run pays about 10 ms that later runs don't.
A warm-up run at the Worker's top level moves that into the isolate's startup; it was tried and not kept, as on
Cloudflare it added about 9 ms to every startup for a gain inside the noise (bench/RESULTS-rust.md, "Tried and not
kept: warming the module at the Worker's top level").

## Size

A Worker's module is built without features (`cargo build --profile wasm --target wasm32-unknown-unknown -p
buffaflow-wasm`): no fixture runner, no memory store, no canned host. `probe` adds `job` for the tests, `bench` the
bench jobs.
