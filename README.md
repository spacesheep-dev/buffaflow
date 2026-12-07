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
| `ui` | The runs inspector (timeline), the same locally and inside Spacesheep |
| `bench`, `packages/core/test/fuzz` | Crash-at-every-write fuzzing, property tests, benchmarks |

Formats are proto3 JSON of `proto/graphengine/v1/*.proto`. Test graphs live in `testdata/graphs`, their expected
journals in `testdata/golden`: a port of the core to another language passes when it writes the same journals.

## Working here (helpers)

- Your own worktree and branch: `git worktree add ../graph-engine-wt/<you> -b <you>`. Commit small and often.
- Node runs the .ts sources directly: relative imports end in `.ts` (`./contract.ts`), and only erasable TypeScript (no enums, no parameter properties, no namespaces). Each package has a `typecheck` script (`tsc --noEmit -p .`).
- `pnpm test` and `pnpm typecheck` green before you report. Never edit a test to make it pass.
- Need a change in `contract.ts`? Ask the lead in the build thread; don't change it yourself.
