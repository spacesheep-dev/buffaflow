# @graph-engine/worker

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

## Not done here

- Blobs live in the run's SQLite, in 1 MB parts; a single journal entry (a run's pinned graph) must stay under 2 MB.
- `listRuns` across scopes (an admin view of every space) needs a second index; today it needs a scope.
- `watchRun` closes at `run_ended`; a later `retryStep` or `resetToNode` needs a new watch.
