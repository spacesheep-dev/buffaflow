# Engine semantics

What the engine (the Rust core, `crates/buffaflow-core`) does, exactly. The Worker, the CLI and the UI can rely on every rule
here; the golden journals in `testdata/golden` are these rules written out. Where the contract (`contract.ts`) or
`graph.proto` says something, this file only adds to it.

Words: a **step** is one node running in one place (its `StepId`). A step is **open** while it is ready, running,
waiting, waiting to retry or asking a person; otherwise it is **closed** (done, failed, timed out). A **transaction**
is: take the run's lock, bring the state up to the journal, decide, write ONE append, release. One engine also runs
a run's transactions one at a time by itself, whatever the `Lock` does; between engines the `Lock` saves work and the
store's `ConflictError` is what keeps the journal right (the loser reloads and decides again).

## 1. The shape of a run

1. `start` writes one append: `run_started`, a `state_set` for each "every run" state field that has a stored value,
   and the event node's step (`step_started` + `step_done`, outputs = the run input, port `then`, `next` = what it
   starts). An input that isn't an object becomes `{ "value": input }` as the event's outputs.
2. Every later append is one transaction. A step's closing entry (`step_done`, a final `step_failed`,
   `step_timed_out`) carries in `next` **every step it makes ready**, so no step is ever lost between two appends.
   A step is ready if and only if a `next` lists it (or a `step_reset` names it) and it has not started since.
   Three kinds of step are never ready and never in a `next`: they start in the transaction that calls for them,
   with their `step_started` written directly. They are a For each's iterations, Joins, and value nodes (section 3).
3. In the same transaction the engine keeps going: flow nodes that are ready run at once (their `step_started` and
   `step_done` go in the same append), and host steps that are ready get their `step_started` (if the limiter lets
   them). Then the lock is released and the host is called **outside the lock**, all ready steps at once.
4. Host answers are journaled in the order they arrive: the result, its `next`, and everything from rule 3, in one
   append. Answers that arrive while another transaction runs share the next append. Answers that arrive together
   (the test host's always do) are journaled in the order their steps started.
5. When no step is open, the same append ends with `run_ended {status: "done"}`. Its `outputs` are the run's state
   fields (omitted when the graph has none).
6. `start`, `signal`, `cancel`, `wake`, `retryStep` and `resetToNode` return once their own append is durable. They do
   **not** wait for host calls. Two extras on the Worker's engine (`packages/worker/src/engine-wasm.ts`): `engine.settled(run?)` resolves when
   the run (or every run) has nothing in flight in this process, so it is parked or ended, and rejects if a store
   call failed in the background; `engine.busy(run?)` counts what is in flight. A host call whose attempt has timed
   out, or whose run has ended, is no longer waited for.
7. `start` with a start key that is taken returns that run with `existing: true`, and wakes it: if the first start
   died right after its append, the second one carries the run on.

The run's graph must have exactly one event node, no cycle of execution wires, known node types, a Collect only
inside a For each, no node both inside and outside a For each body, no side wire into a Join, and no state set from
inside a For each. Otherwise `start` still creates the run, and its journal is `run_started` + `run_ended {failed,
reason}`: there is always a record.

### Wires

A wire is an **execution** wire when its `from` port is an execution output of the source's node type (for flow
nodes, the tables below); every other wire is a **data** wire. `state` is a reserved node id: `{node: "state", port:
"set <field>"}` and `{node: "state", port: "<field>"}`.

- An execution output with several wires starts all their targets, in the graph's wire order.
- A step runs at most once in its place. A second arrival at a step that is ready, started or closed is dropped: to
  merge two paths, use a Join.
- A **side** wire's target, and everything downstream of it, are side steps. A side step that fails for good never
  fails the run (`then: {port: "failed", next: [...]}`, with `next` empty when its `failed` port isn't wired). Joins,
  For each iterations and Collects don't wait for side steps. The run itself ends only when side steps are closed too.

## 2. Step ids

| Where | Step id | Example |
|---|---|---|
| A node outside any For each | the node id | `notify` |
| The For each node itself | its node id | `send` |
| Iteration `i` (from 0) of For each `send` | `send[i]` | `send[3]` |
| Node `fmt` in that iteration's body | `send[i].fmt` | `send[3].fmt` |
| A nested For each `files` in the body, its iteration `j`, a node in it | `send[i].files`, `send[i].files[j]`, `send[i].files[j].zip` | `send[3].files[0].zip` |
| A Collect `gather` in the body of `send`: one arrival per iteration, then the result | `send[i].gather`, then `gather` | |

A node's body membership is fixed by the graph: the body of For each `F` is every node reachable over execution
wires from `F.each`, stopping at a Collect's `then` (its targets are back in `F`'s own place) and going into a nested
For each only through its `each` (its `done` targets stay in the outer body). A value node lives in the deepest body
any of its (transitive) data sources lives in. Ids depend only on the graph and the journal: a replay gives the same.

The idempotency key is `<run>/<step>`: the same on every attempt, every retry, every replay and after `retryStep`.
Only `resetToNode` changes it, to `<run>/<step>#<n>` (n = how many times that step was reset), because a reset means
"do it again".

## 3. Data inputs

Resolved once, when the step first starts, and written in `step_started.input`. Later attempts reuse them.
A step's `input` holds every port in the node's `values` and every port a data wire ends at:

1. **Wired.** For each data wire into the port, in the graph's wire order, the first that has a value wins. A wire has
   a value when its source's step **in the reader's place** (the reader's own iteration, or any enclosing one) is done
   and its outputs have that port. `F.item` and `F.index` read iteration step `F[i]`; `F.count` reads `F`. `state.<f>`
   reads the field as it is now. A failed step's outputs are `{ "error": "<message>" }`.
2. No wire has a value: the first wire's `default` that is set; else the typed value (rule 3); else the port is left out.
3. **Typed** (`values[port]`), when no wire ends at the port. In a text value, `{{ port }}` is replaced by that input's
   resolved value (text as is, anything else as JSON, missing as nothing). A text that is exactly one `{{ port }}`
   becomes the value itself, type kept. A `{{ node.port }}` reads another node's output: the node has a ref input
   called `node.port` (`refInputs`) and a data wire from `node.port` into it, which fills it by rule 1. A ref input
   whose source isn't in the graph, isn't wired in, or doesn't run before the node is an error (`compile` and check).
   A value node is worked out where the steps that read it run, so its refs are judged against those steps (through
   value readers too): its source must run before every one of them.
   A ref may go on with a path, `{{ node.port.a.b }}`: the first dot after the node ends the port, and the rest is dug
   out of that input's value as `where` paths are (missing: nothing). Refs to one port share its ref input and wire.
   An object or list value is filled the same way: every text at any depth of it is a template, `{{ port }}` and
   `{{ node.port }}` alike, and one that is exactly one `{{ port }}` becomes the value itself there too
   (`{"count": "{{ a.n }}"}` gives `{"count": 7}`). Keys are never filled. A `{{ port }}` naming the port the value
   is typed on stays as written, at any depth. A wire into the port wins over the whole value (rule 1): nothing of
   the typed value is used. `compile` and check read nested refs as they read a text's.
4. A `required` input of the node type that is missing or null: the step fails without a host call
   (`step_failed {attempt: 0, message: "missing input <port>"}`), not retried.

**Value nodes** are pulled: when a ready step reads one that has no step yet in its place, the value node's step
starts first (`step_started` written directly, the host runs it, `step_done` with port `""` and `next: []`), and the reader starts in
the transaction that finishes its last value. A value runs once per place: every reader there uses the saved result,
also after a resume a year later. A value node that fails for good fails its readers
(`step_failed {attempt: 0, message: "input <port>: <step> failed: …"}`).

**State.** A data wire into `state."set f"` writes `state_set {field, value}` right after its source's `step_done`, in
the same append. "Every run" fields are also written to the store's shared state after the append, and again when the
run ends. A field with no value reads its `default`, else null.

**Big values.** A run input, a step's `input`, its `outputs` or a state value over `STORE_INLINE_LIMIT` bytes of JSON
is stored with `putBlob` (UTF-8 JSON) and the entry keeps the `BlobRef`. A small value that itself looks like a
BlobRef (exactly `blob` starting `sha256:` and `bytes`) is stored as a blob too, so a reader can't mistake it.

**The journal's cap.** A run's journal holds at most `MAX_JOURNAL_ENTRIES` (200,000; `EngineOptions.maxJournalEntries`
changes it). The transaction that brings the journal to the cap ends the run: `run_ended` with status `failed`, code
`journal_full` and reason `journal_full: the run's journal has N entries; the most is M. Split the work over more runs.` Waiting steps'
jobs get their cancel, and the host calls that transaction had decided on are not made. So a journal ends at most one
transaction and the run's ending past the cap. A `retryStep` or `resetToNode` on such a run reopens it and it ends
the same way at once.

**Why a run failed: `run_ended.code`.** Every failed `run_ended` the engine writes has a `code` beside its readable
`reason`; a done or cancelled run has none, and journals from before the field have none either.

| code | the run failed because |
|---|---|
| `step_failed` | a step failed for good (no retries left, not retryable, a bad wait, an ask answered "fail" or never answered) and its `failed` port isn't wired |
| `timed_out` | a step's last attempt timed out, or a wait with no `timeout` port ran out |
| `too_many_items` | a For each got more than 10,000 items |
| `items_too_big` | a For each's items are over 8 MB as JSON |
| `journal_full` | the journal reached its cap |
| `graph_invalid` | the graph can't run (at start, or after a node type changed under a resumed run) |

The step codes are what the failing step would have sent to its `failed` port: with that port wired the run carries on.

## 4. Flow nodes

The engine runs these itself: `step_started` (with their resolved input) and their closing entry, in one append.
They never go to the host or the limiter and have no timeout. A flow node whose input is wrong fails like any step
(section 6), never retried.

| Type | Execution in → out | Data in / `values` | Data out |
|---|---|---|---|
| `flow.router` | `run` → one of the `routes` ports, else `else` | `value`; `values.routes` | `value`, `route` |
| `flow.parallel` | `run` → every wire leaving it (any port names) | | |
| `flow.for_each` | `run` → `each` per item, then `done` | `items`; `values.concurrency` (default 1) | `item`, `index`, `count` |
| `flow.collect` | `run` (in a body) → `then` (after the For each) | `value` | `list`, `count` |
| `flow.join` | any port names → `then` | `values.mode`: `all` (default) or `any` | `arrived` |
| `flow.wait` | `run` → `then`, `timeout` | `duration` or `until`; or `event`, `where`, `timeout` | `payload`, `signal` |

**Router.** `routes` is a list of `{port, when?}`, tried in order; the first that matches is taken, else `else`.
`when` may hold `path` (dotted, into `value`) and any of `equals`, `notEquals`, `in`, `gt`, `gte`, `lt`, `lte`,
`contains`, `exists`, `truthy`; all given tests must hold; no `when` always matches. `equals` is deep JSON equality.
The four comparisons hold only for two numbers or two texts. `contains`: a text in a text, or a member of a list.
Falsy: false, null, 0, `""`, missing. `step_done.port` is the route taken; a route with no wire just ends that path.

**Parallel.** `step_done {port: "*"}`; `next` is every target, in wire order. They run at the same time.

**For each.** `items` must be a list of at most 10,000 (missing or null counts as an empty list: zero iterations, then `done`), and at most 8 MB as JSON (`MAX_ITEMS_BYTES`;
`CoreOptions.maxItemsBytes` changes it): the list is held whole while `F` runs. Over either, `F` fails before any
iteration starts (`too_many_items`, `items_too_big`); big items go as references (ids, keys, URLs) that the body's
steps load. `F` gets its `step_started` and stays open (running) while
its iterations run. Each iteration `F[i]` is written directly: `step_started {input: {index}}` and `step_done {port:
"each", outputs: {item, index}, next: the body's first steps}`. The first `concurrency` iterations start with `F`. An
iteration is **finished** when no non-side step in it (nested ones too) is open; the transaction that finishes one
starts the next unstarted iteration. The transaction that finishes the last one closes `F`: `step_done {port:
"done", outputs: {count}, next}`, where `next` is the result step of each Collect in the body, then `F.done`'s
targets. An empty list closes `F` at once the same way. A step failing for good in a body fails the run, unless its
`failed` port is wired.

**Collect.** In iteration `i`, `F[i].gather` records `{value}` (`step_done {port: "", next: []}`). After the For
each, `gather` runs once in `F`'s place: outputs `list` (the values of the iterations that reached it, in index
order) and `count`, then `then`.

**Join.** An arrival is a wire into the Join from a step that closed through that port. Mode `all`: the Join runs
once, when it has at least one arrival and no non-side open step in its place (or nested in it) is upstream of it over
execution wires. So a Router path that wasn't taken never blocks it, and a For each upstream is waited for (it is open
until its last iteration finishes). Mode `any`: it runs at its first arrival. Later arrivals are dropped. `arrived`
lists the input ports that arrived, in order. A Join's `step_started` is written directly, in the transaction that
made it ready.

**Wait.** `until` (ms, or an RFC 3339 text) or `duration`: `step_waiting {wait: {on: "time", until}, deadline: until}`,
and at the first wake at or after it, `step_done {port: "then"}`. With `event`: `step_waiting {wait: {on: "event",
match: {name: event, where}, timeout}}`; a matching signal or the deadline closes it (section 5). `timeout` is required with `event`.

## 5. Host steps, waits and signals

`runStep` gets the node, its input, the key, `attempt` and `deadline` = the attempt's start + its timeout
(`node.timeout`, else the type's, else 60 s). Durations are a number and `ms`, `s`, `m`, `h` or `d`.

- `done`: `step_done`, port `port ?? "then"`.
- `wait`: `step_waiting` with `deadline` = now + `timeout` (`on: "time"`: `until`), never more than 366 days out. A
  wait other than `time` with no `timeout` fails the step (not retried). No `match`: `answer` waits on
  `{name: "answer", where: {step}}`, `job` on `{name: "job.done", where: {job}}`; `event` needs a `match`.
- A signal **matches** when its `name` is equal and its payload (an object) has every key of `where` with a deeply
  equal value. The append is `signal_received`, `signal_taken`; the step is running again, and the host is called with
  `resume: {signal}`: same key, same attempt, same input, a new `deadline` (the take's time + the timeout). Its answer
  is handled like any answer: `done`, `wait` again, or `failed`.
- **Deadline passed** (seen at any wake or transaction at or after it): `step_timed_out {port: null, next: []}`, and
  the host is called with `resume: {timedOut: true}` in the same way; its answer closes the step (a `done` with the
  port it picks, usually `timeout`). A retry of a resumed step carries the same `resume`.
- The engine's own `flow.wait` never goes back to the host. A matching signal: `signal_taken`, `step_done {outputs:
  {payload, signal: id}}`. Its deadline: `step_timed_out {port: "timeout", next}` when a wire leaves its `timeout`
  port; else `step_timed_out {port: null, next: []}` followed by a final `step_failed {message: "timed out waiting on
  event"}` (section 6, no retry).

**Signals.** `signal` writes `signal_received` unless that `id` is already in the journal (then nothing is written).
It goes to the first waiting step that it matches, in the order they began to wait. If none does it stays in the journal, and each
step that starts waiting later first looks through the untaken signals, oldest first. A signal is taken by one step
only. A signal to an ended run is dropped; to an unknown run, `signal` throws.

**Limiter.** A host step asks `limiter.acquire(scope, node.type)` before each attempt's `step_started`. Refused:
nothing is written, the step stays ready (or waiting to retry), and the run wakes at `retryAt`. The slot is released
when the host call returns. A resumed call and a call made again after a restart don't ask: they continue a start
that was already let through. The limiter is not in the journal, so it is the one thing a replay can't reproduce.

## 6. Failure: retries, timeout, the error port, unknown outcome

An attempt fails when the host answers `failed`, `runStep` throws (retryable), or its `deadline` passes with no answer
(`"timed out after <timeout>"`, retryable; a late answer is dropped). One case is not a failure of the step: the
deadline passes and this engine has no call out for the attempt (the engine that made it died, or lost a race).
That attempt is **interrupted**: `step_failed {message: "interrupted", then: {retryAt: now}}` and the host is called
again at once, up to 3 times beyond the node's own tries; after that it is an ordinary timeout. Then, in order:

1. `unknownOutcome`: never retried. `step_failed {then: {ask: true}}` and `step_waiting {wait: {on: "answer", match:
   {name: "answer", where: {step}}, timeout: "7d"}}`. The engine acts on the answer itself (no host call): its
   payload is `{step, decision}`, and `decision` decides:
   `retry` (a new attempt, same key), `skip` (`step_done`, outputs = the answer's `outputs` or `{}`, port `then`), or
   `fail` (rule 3). Any other decision doesn't match. No answer in 7 days is `fail`.
2. Retryable and `attempt < retry.maxAttempts`: `step_failed {then: {retryAt}}`, with `retryAt` = now +
   min(`initialInterval` × `backoff`^(attempt − 1), `maxInterval`), no jitter. The next attempt starts at the first
   wake at or after it, with the same key and input.
3. For good. A wire leaves the node's `failed` port: `step_failed {then: {port: "failed", next}}`; the step's outputs
   become `{error: message}`. Else a side step: `{port: "failed", next: []}`. Else `{runFails: true}`, and the same
   append ends the run: a `job_cancel_requested` for every step parked on a job, then `run_ended {failed, reason:
   "<step>: <message>"}`.

**Cancel** writes, in one append, `job_cancel_requested` for every step parked on a job, then `run_ended {cancelled,
reason}`; then it calls `host.cancelJob` for each (best effort). Answers that arrive after a run ended are dropped; one
that is a wait on a job gets `job_cancel_requested` (the only entry written after `run_ended` without reopening) and a
`cancelJob` call. Cancelling an ended run does nothing.

## 7. Replay, wake and the change calls

**Replay** is a pure function from the journal to the run's state (`replay(entries)`): which steps are ready, running,
waiting or closed, their outputs, untaken signals, state fields, For each progress, Join arrivals. Nothing else is
read. The engine keeps that state in memory per run and only reads the entries it hasn't seen (`read(run, lastSeq)`).
A journal whose `format` is newer than `JOURNAL_FORMAT` is refused.

**What the state keeps of a payload.** A step's `input` or `outputs` of more than about 256 characters of JSON is
not kept in the state: the state keeps the entry's seq (`InJournal`) and the engine reads that one entry when the
value is needed (a data wire to a later step, a retry, a resumed wait, a For each's items or collected values). The
last 256 such values written or read stay at hand, so a step reading what the step before it wrote reads nothing
from the store. So a run's memory grows with its number of entries (about 230 bytes each), not with its payloads.

**`wake(run)`**, after a timer or a restart, in one transaction: passes every deadline that is due (waits, attempts),
starts retries that are due, starts ready steps, and calls the host again for each step that is running in the
journal but not in flight in this process (same key, same attempt, no new entry). It **never calls the host for a
closed step**. Waking an ended or unknown run does nothing. After every transaction the engine sets the run's one
timer to the earliest of: a wait's deadline, a running attempt's deadline, a `retryAt`, the limiter's `retryAt`; or
clears it. Two processes waking the same run may both call the host for the same attempt: the key makes that safe,
and only the first answer is journaled.

**After a restart** the first transaction on a run also repairs what a crash can leave behind: the index row is
written again if it doesn't match the journal, the timer is set again, and for an ended run `host.cancelJob` is
called again for every `job_cancel_requested`. The row's `workflow` comes from `run_started.workflow` (left out when
the start had none), so the whole row is rebuilt from the journal alone. Not repaired: an "every run" state write
lost between an append and the write is not redone (a later run may have written since).

**`retryStep(run, step)`**: for a step that failed for good, timed out, or is asking. `step_reset {by: "retry"}`; the
step is ready again, its input is resolved again, attempts keep counting, and it gets a fresh retry budget.
**`resetToNode(run, node)`** (a node outside any For each): `step_reset {by: "reset"}`; that step and every step of
every node downstream of it (bodies, Collect results and value nodes included) is
forgotten and its key gets a new `#n`; state fields and taken signals are not undone. Downstream here means over
any wire, execution or data (not through state), so a replay needs only the graph to know what a reset forgot. Both calls reopen an ended run:
a journal can hold more than one `run_ended`, and the last one counts. Steps that were open when the run ended are
open again as they were.

Node type versions seen at start are in `run_started.nodeTypes`. The engine records them and does not act on a
change; the host can refuse a step.

## 8. Views

- `RunIndexRow.status`: `waiting` when no step is ready, running or waiting to retry and at least one is waiting;
  `running` otherwise, until the run ends. `summary`: `"<step>: <message>"` for a failed run, `"<step>: waiting on
  <on>"` for a waiting one, naming the first step that waited. `deadline`: while it waits, the soonest deadline among
  the steps it waits on; unset when none has one, and when it isn't waiting. The row is written after every append.
- `StepView.status`: steps open when the run ended show `cancelled`; a step closed by the `skip` answer shows
  `skipped`; nodes with no step show once as `not_run`.
- `getPayload(run, seq)`: `step_started` → input, `step_done` → outputs, `run_started` → input, `state_set` → value,
  `signal_received` → payload, `run_ended` → outputs, anything else null. Blobs are read back, and the value under any
  key whose name has the word `secret`, `token`, `password`, `passwd`, `key`, `apikey`, `authorization` or
  `credential` (words split at `_`, `-`, `.` and camelCase; plurals too) is replaced by `"[removed]"`, at any depth.
- `listRunEvents(run, afterSeq, limit)`: one page, at most `EVENTS_PAGE_MAX` (5,000) entries whatever `limit` says.
  A store may give fewer than asked (the Worker stops a page at about 4 MB): page on from the last seq until a page
  comes back empty.
- `exportJournal`: JSONL. Line 1 is `{"format":1,"run":"…"}`, then one entry per line, keys in the contract's order.
  Goldens are compared byte for byte: the same keys in the same order, numbers and escapes as `JSON.stringify`
  writes them, one `\n` after every line. `exportJournalPages` gives the same text a page of lines at a time
  (the header line first); the `/journal` routes stream it.

## 9. Test graphs and goldens

`testdata/graphs/<name>.json` is a `Graph`; `<name>.host.json` beside it is the canned host:

```jsonc
{
  "scope": "space_test", "workflow": "<name>", "input": {}, "startKey": null,
  "nodeTypes": { "test.send": { "kind": "action", "inputs": [], "outputs": [] } },   // added to the built-in test types
  "steps": { "<step id | node id | node type>": [ /* one answer per call; the last repeats */ ] },
  "script": [ { "signal": {} }, { "advance": "10s" }, { "cancel": "why" }, { "retryStep": "s" }, { "resetToNode": "n" }, { "restart": true } ]
}
```

An answer is a `StepResult`, or `{"echo": true}` (done, outputs = input), `{"throw": "message"}`, or `{"hang": true}`
(never answers: the attempt has to time out). No answer: done with `{}`; for a resumed call past the end of its list,
done with the signal's payload as outputs and its `port` (or port `timeout` for a deadline). The same key, attempt
and resume always get the same answer, as a real host must. The clock starts at 1767225600000 and moves only on `advance`, which also fires due wakes. `restart` drops
the engine's memory and wakes the run from its journal. After the script, timers are run until the run ends or nothing
is scheduled. Run ids count up: `run_00000000000000000000000001`. `testdata/golden/<name>.jsonl` is `exportJournal`'s
output.

## 10. HTTP: limits, shapes and errors

The Worker's `/v1` and the dev server (`buffaflow dev`) check a request the same way, with `packages/core/src/requests.ts`,
before the engine sees it.

- **Body limits.** `POST /runs` and a graph (`PUT /workflows/:name`, `POST /graphs/check`): 10 MB. `POST .../signal`:
  1 MB. `cancel`, `retry`, `reset`: 64 KB. Over it: 413 `too_large`, by the declared length when there is one, else
  as soon as the bytes read pass it. JSON nested deeper than 100 levels is refused (400).
- **Shapes.** A body must be a JSON object (an empty body is `{}`). A wrong field answers 400 `invalid` with the field
  first: `graph.nodes[0].id: must be a string`, `id: is required`, `limit: must be a whole number`. A graph's shape
  is checked here (`graphShape`); what it means is still `compile`'s to check, which also answers 400. Names (`scope`,
  `workflow`, `startKey`, a signal's `id` and `name`, `step`, `node`) are non-empty strings of at most 256
  characters; a `reason` at most 2,000. A malformed `traceparent` header is ignored; a malformed `trace` in the body
  is refused. The Worker's RPC `start` and `signal` make the same checks.
- **Errors.** Every error is `{"error": {"code", "message"}}` and nothing else:

  | status | code | when |
  | --- | --- | --- |
  | 400 | `invalid` | the body, a field, a number or the path is wrong |
  | 403 | `forbidden` | dev server only: the page or the Host isn't this machine |
  | 404 | `not_found` | no such run, step, node, entry or route |
  | 409 | `conflict` | the call doesn't fit the run's state |
  | 413 | `too_large` | the body is over its limit |
  | 429 | `too_many_watchers` | the run has 32 live views open |
  | 500 | `internal` | a bug. The message is `internal error`; the real one goes to the log |

- **Live views** (`GET /runs/:run/watch`, SSE). At most 32 open a run (`WATCHERS_PER_RUN_MAX`). A view never slows a
  run: the dev server reads the journal a page at a time only when the socket has room; the Worker sends each new
  entry without waiting, and closes a view with over 1 MB unread (`WATCH_BUFFER_MAX`). A closed view reconnects with
  `Last-Event-ID` or `?after=<seq>` and loses nothing. A run that doesn't exist answers 404.
  A quiet view gets a keep-alive: the SSE comment `: ping` (the Worker's every 15 s, `WATCH_PING_MS`). On the Worker
  it is also how a reader that left is found, since workerd reports that only when a write fails: its place is
  freed at the next ping, and a reader that takes nothing for two pings is closed. Over RPC, `watchRun`'s stream of
  JSON lines carries the keep-alive as a blank line, to skip.
- **The dev server answers this machine only.** It binds 127.0.0.1, refuses a request whose `Origin` or `Host` is
  not localhost (403), and sends `access-control-allow-origin` for a local origin only: a web page elsewhere can't
  start or read runs through the developer's browser. `serve({localOnly: false})` turns the check off.
