<p align="center"><img src="packages/ui/public/buffalo-512.png" alt="" width="128"></p>

# Buffaflow

A durable engine for graph workflows. Give it a graph and an input: it runs the graph to the end and remembers where
every run is. If the process crashes or you deploy halfway through, the run carries on from its last finished step.

- **One journal per run.** Each run is an append-only log, so you can read what happened, replay it or export it.
- **The engine decides, a host does the work.** Buffaflow handles branches, loops, joins, waits, retries and
  timeouts. Every other step goes to a **host**, a service you write, over one small API.
- **The same engine locally and in the cloud.** One Rust core runs on your laptop on a SQLite file, and on Cloudflare
  Workers with a Durable Object per run.
- **An editor and a run view.** Draw the graph, then watch each step as it runs.

Buffaflow runs [Spacesheep](https://spacesheep.dev)'s workflows. It's early: there are no published packages or stable
versions yet, and the API can still change.

## Try it

You need Rust, Node 22.5 or newer and [pnpm](https://pnpm.io). No accounts and no keys.

```sh
git clone https://github.com/spacesheep-dev/buffaflow && cd buffaflow
pnpm install
(cd crates && cargo build -p buffaflow)
alias buffaflow="$PWD/crates/target/debug/buffaflow"

# a stand-in host, answering each step from a file
mkdir -p try/workflows && cp packages/ui/scripts/real/approval*.json try/workflows/ && cd try
node ../crates/host.ts --port 7450 --workflows workflows &
export BUFFAFLOW_HOST=http://127.0.0.1:7450

# a tag is pushed, a build runs, then the run waits for a person to approve it
buffaflow run workflows/approval.json --workflow approval --input '{"tag":"v2.4.0"}'
```

The run stops at the approval and prints the line that answers it. [docs/local.md](docs/local.md) carries on from there:
answering, looking back at a run, the runs UI, and what a crash looks like.

## What's here

| Part | What it is |
|---|---|
| `crates/buffaflow-core` | The engine: graph checks, the journal, branches, loops, retries and waits. No I/O |
| `crates/buffaflow` | The `buffaflow` command line, on a SQLite file |
| `crates/buffaflow-wasm` | The core as WebAssembly, for the Worker |
| `crates/buffaflow-desktop` | A desktop app that opens runs, built on GPUI |
| `packages/worker` | The Cloudflare Worker: a Durable Object per run, alarms, the run list and limits |
| `packages/ui` | The workflow editor and the run view |
| `packages/core`, `packages/connect`, `packages/proto` | TypeScript types and test host, the API's clients and routes, its generated code |
| `proto` | The API's definitions. Every format is proto3 JSON of these |
| `testdata` | Test graphs, and the exact journals they must produce |
| `bench` | The Worker's benchmarks and soak test |

## Read more

- [Running graphs on your laptop](docs/local.md): the quick start, every command, and stand-in steps
- [Engine semantics](docs/semantics.md): exactly what the engine does, rule by rule
- [Hosting](docs/hosts.md): what a host serves so the desktop app can open its workflows
- [The Worker](packages/worker/README.md): how it's put together on Cloudflare

## Trace context

- A run's start joins its caller's trace (`StartRequest.trace`, or a `traceparent` header on `POST /v1/runs`), and
  `run_started.trace` keeps the start's context.
- The Worker has no OpenTelemetry SDK. It passes on W3C trace context only, so every host call stays in the run's trace.
  `TRACE_CONTEXT = "0"` turns it off.

## Working on it

```sh
rustup target add wasm32-unknown-unknown   # once, for the wasm core
pnpm test                                  # builds the wasm core, then runs the TypeScript tests
pnpm typecheck
(cd crates && cargo test)
```

Node runs the `.ts` files directly, so relative imports end in `.ts`, and only TypeScript that can be erased is used: no
enums, parameter properties or namespaces.

## Licence

[Apache-2.0](LICENSE)
