# graph-engine

A durable engine for graph workflows: it is handed a graph and an input, runs it to the end, and remembers where
every run is. One append-only journal per run; resume from the last finished step after any crash or deploy.
The engine never does a step's real work: a **host** does (Spacesheep in production, stand-ins locally).

Spec: PROJ-51 engine spec page. Contract: `packages/core/src/contract.ts` (only the lead changes it).

| Package | What it is |
|---|---|
| `core` | Graph walker, journal, flow nodes, retries, waits, memory store, golden-journal runner |
| `store-sqlite`, `store-postgres`, `conformance` | Stores, timers and locks off Cloudflare, and the tests every store must pass |
| `worker` | Cloudflare Worker: one Durable Object per run, alarms, run index, limiter, RPC + HTTP |
| `cli` | `graph-engine run/resume/history/export/replay/dev` on a SQLite file, with stand-in nodes |
| `otel` | The engine's telemetry on OpenTelemetry (`@opentelemetry/api` only), and trace context for the Worker |
| `ui` | The runs inspector (timeline), the same locally and inside Spacesheep |
| `bench`, `packages/core/test/fuzz` | Crash-at-every-write fuzzing, property tests, benchmarks |

Formats are proto3 JSON of `proto/graphengine/v1/*.proto`. Test graphs live in `testdata/graphs`, their expected
journals in `testdata/golden`: a port of the core to another language passes when it writes the same journals.

## Telemetry (OpenTelemetry)

The engine reports through `EngineOptions.telemetry` (contract.ts). Unset, nothing is called and nothing costs:
`node bench/telemetry.ts` checks that against main (`bench/TELEMETRY.md`). `@graph-engine/otel` maps the hook onto
`@opentelemetry/api`; the app picks the SDK and the exporter.

```ts
import { otelTelemetry } from "@graph-engine/otel";
const engine = createEngine({ ...opts, telemetry: otelTelemetry() }); // the global tracer and meter
```

- **Locally:** `graph-engine run … --otel` or `graph-engine dev --otel` send OTLP over HTTP to
  `$OTEL_EXPORTER_OTLP_ENDPOINT` (default `http://localhost:4318`), as service `$OTEL_SERVICE_NAME` (default
  `graph-engine`). Try it with `docker run -p 16686:16686 -p 4318:4318 jaegertracing/jaeger` and open
  http://localhost:16686.
- **Trace context:** a run's start joins its caller's trace (`StartRequest.trace`, or a `traceparent` header on
  `POST /v1/runs`), and `run_started.trace` keeps the start's context. Each host call gets its own span's context in
  `StepRequest.trace`; the CLI's HTTP host also sends it as `traceparent`.
- **Long runs:** every later activation (a wake, a signal, an answer days on) is the root of its own trace, with a
  span link to the start, so no trace stays open for the life of the run. Every span carries `graph.run.id`: search
  for it to see the whole run.
- **The Worker** has no SDK: it passes W3C trace context only (`@graph-engine/otel/propagate`). With no spans to
  carry a link, every host call stays in the run's trace, so Spacesheep's spans for a run sit together.
  `TRACE_CONTEXT = "0"` turns it off.

| Span | Kind | Around | Attributes |
|---|---|---|---|
| `graph.run.activation` | internal | one transaction: `start`, `wake`, `signal`, `answer` (host answers), `cancel`, `retry`, `reset` | `graph.activation`, `graph.run.id`, `graph.scope`, `graph.workflow` |
| `graph.step` | client | one host call; a `failed` answer, a throw, a timeout or an answer of no known shape marks it an error (a timed-out span ends at the deadline) | `graph.step.outcome` (done, wait, failed, error, timeout, invalid), `graph.step.id`, `graph.node.type`, `graph.step.attempt`, `graph.step.resume`, and the run's |
| `graph.journal.append` | client | one `RunStore.append` | `graph.run.id`, `graph.journal.entries` |

Metrics (durations in seconds, as the semantic conventions ask): `graph.runs.started`, `graph.runs.ended`
(`graph.run.status`), `graph.steps` (`graph.step.outcome`: done, failed, asked), `graph.step.duration` (done, wait,
failed, error, timeout, invalid), `graph.step.waits` (`graph.wait.on`), `graph.step.retries`, `graph.step.timeouts`
(`graph.timeout.kind`: attempt, wait), `graph.limiter.wait`, `graph.limiter.refused`, `graph.journal.append.duration`,
`graph.journal.entries`. Names and units: `METRICS` in `packages/core/src/telemetry.ts`. No attribute ever holds a
step's input, outputs or a signal's payload.

## Working here (helpers)

- Your own worktree and branch: `git worktree add ../graph-engine-wt/<you> -b <you>`. Commit small and often.
- Node runs the .ts sources directly: relative imports end in `.ts` (`./contract.ts`), and only erasable TypeScript (no enums, no parameter properties, no namespaces). Each package has a `typecheck` script (`tsc --noEmit -p .`).
- `pnpm test` and `pnpm typecheck` green before you report. Never edit a test to make it pass.
- Need a change in `contract.ts`? Ask the lead in the build thread; don't change it yourself.
