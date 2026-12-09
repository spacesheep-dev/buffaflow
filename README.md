# Buffaflow

A durable engine for graph workflows: it is handed a graph and an input, runs it to the end, and remembers where
every run is. One append-only journal per run; resume from the last finished step after any crash or deploy.
The engine never does a step's real work: a **host** does (Spacesheep in production, stand-ins locally).

Spec: PROJ-51 engine spec page. Contract: `packages/core/src/contract.ts` (only the lead changes it).

| Part | What it is |
|---|---|
| `crates/` | The engine in Rust: the core (graph walker, journal, flow nodes, retries, waits, checks), the `buffaflow` CLI on a SQLite file (`run/resume/signal/ls/show/history/check/replay/export/dev`), and the core as wasm |
| `packages/worker` | Cloudflare Worker: the core as wasm, one Durable Object per run, alarms, run index, limiter, RPC + HTTP |
| `packages/core` | The contract's TypeScript types, the wire and request helpers, flow node types, and the fixture host for tests |
| `packages/connect` | The Connect services' clients and host routes |
| `packages/ui` | The runs inspector (timeline) and the workflow editor, the same locally and inside Spacesheep |
| `bench` | The Worker's benchmark and soak |

Formats are proto3 JSON of `proto/buffaflow/v1/*.proto`. Test graphs live in `testdata/graphs`, their expected
journals in `testdata/golden`: the Rust core, on SQLite and as wasm in the Worker, writes the same journals.

## Trace context

- **Trace context:** a run's start joins its caller's trace (`StartRequest.trace`, or a `traceparent` header on
  `POST /v1/runs`), and `run_started.trace` keeps the start's context.
- **The Worker** has no OpenTelemetry SDK: it passes W3C trace context only, so every host call stays in the run's
  trace and Spacesheep's spans for a run sit together. `TRACE_CONTEXT = "0"` turns it off.

## Working here (helpers)

- Your own worktree and branch: `git worktree add ../graph-engine-wt/<you> -b <you>`. Commit small and often.
- Node runs the .ts sources directly: relative imports end in `.ts` (`./contract.ts`), and only erasable TypeScript (no enums, no parameter properties, no namespaces). Each package has a `typecheck` script (`tsc --noEmit -p .`).
- `pnpm test` and `pnpm typecheck` green before you report. Never edit a test to make it pass.
- Need a change in `contract.ts`? Ask the lead in the build thread; don't change it yourself.
