# Running graphs on your laptop

`buffaflow` runs a graph on your machine: the same engine as in production (the Rust core), a SQLite file instead of
Durable Objects, and a stand-in host instead of Spacesheep. No accounts, no keys. Five minutes, start to finish.

## Quick start

You need Rust (cargo), Node 22.5 or newer and pnpm.

```sh
git clone https://github.com/spacesheep-dev/buffaflow && cd buffaflow
pnpm install
(cd crates && cargo build -p buffaflow)
alias buffaflow="$PWD/crates/target/debug/buffaflow"
```

**1. Start a stand-in host.** The engine runs flow nodes (router, for each, join, wait) itself and sends every other
node to a host at a URL. `crates/host.ts` is a stand-in: it answers each workflow's steps from its fixtures file.
The UI's seed workflows make a good start: a tag is pushed, a build runs, a person approves, and it ships.

```sh
mkdir -p try/workflows && cp packages/ui/scripts/real/approval*.json try/workflows/ && cd try
node ../crates/host.ts --port 7450 --workflows workflows &
export BUFFAFLOW_HOST=http://127.0.0.1:7450
```

**2. Run it.** Each step prints a line as it happens, with its time. The run stops at the approval: it waits for a
person.

```sh
buffaflow run workflows/approval.json --workflow approval --input '{"tag":"v2.4.0"}'
```

```
02:56:48.611  run run_01M9CBPVZ31M37YR1T1D7JMJSF started: 5 nodes, graph 1
02:56:48.611  ▶ tagged         started
02:56:48.611  ✓ tagged         done  0ms  {"tag":"v2.4.0"}
02:56:48.611  ▶ build          started
02:56:49.016  ✓ build          done  405ms  {"artifact":"app-v2.4.0.tgz"}
02:56:49.016  ▶ ask            started
02:56:49.019  ⏸ ask            waits on answer "answer" {"ask":"deploy-run_01M9CBPVZ31M37YR1T1D…, gives up 2026-12-12 02:56:49.019

run_01M9CBPVZ31M37YR1T1D7JMJSF is waiting: ask: waiting on answer
  send it:   buffaflow signal run_01M9CBPVZ31M37YR1T1D7JMJSF answer '{"ask":"deploy-run_01M9CBPVZ31M37YR1T1D7JMJSF"}'
  carry on:  buffaflow resume run_01M9CBPVZ31M37YR1T1D7JMJSF   (or keep buffaflow dev running)
```

**3. Answer it.** Copy the `signal` line it printed and add your answer. The run carries on down the `approve` path
and ends.

```sh
buffaflow signal <run> answer '{"ask":"deploy-<run>","choice":"approve"}'
```

```
02:57:01.166  ↘ signal         answer {"ask":"deploy-run_01M9CBQ7SHKK113GHNA2Y55NCN","c…
02:57:01.166  ↪ ask            takes the signal
02:57:01.168  ✓ ask            done → approve  {"choice":"approve"}
02:57:01.168  ▶ ship           started
02:57:01.470  ✓ ship           done  302ms  {"url":"https://example.com/app/app-v2.4.0.tgz"}
02:57:01.470  ■ run done
```

**4. Look back.** Every run is a journal in `runs.sqlite`, here in this folder.

```sh
buffaflow ls                 # every run, failed first
buffaflow show <run>         # each step: status, attempts, how long
buffaflow history <run>      # the journal, one line per entry
```

**5. Open the runs UI.** Build it once, then serve it:

```sh
pnpm --filter @buffaflow/ui build
buffaflow dev --ui ../packages/ui/dist   # open http://127.0.0.1:7420
```

It serves the runs UI and the Connect API (the same calls the Worker answers) over `runs.sqlite`, lists the
workflows in `workflows/`, and wakes runs when a retry or a timer is due. Leave it running while you work.

That's it. The rest of this page is what to reach for next.

## Commands

| Command | What it does |
|---|---|
| `run <graph.json> [--input x.json]` | Starts a run and follows it until it ends or waits. `--input` takes a file or inline JSON. |
| `resume <run>` | Carries a run on: after a crash, or when a wait is due. Steps that were with the host are sent again, same key. |
| `signal <run> <name> [payload]` | Sends an event or an answer, then follows the run. The payload is JSON, a file, or a word. |
| `cancel <run> [--reason …]` | Ends a run as cancelled. |
| `ls [--status failed,waiting] [--workflow w]` | Lists runs, failed first. |
| `show <run>` | The run and one row per step. |
| `history <run>` | The journal. `--json` gives the entries as they're stored. |
| `export <run> > run.jsonl` | The journal as a file: from here, from the Worker's `/journal`, or from Spacesheep. |
| `replay run.jsonl` | Rebuilds the run in memory from the journal and checks the engine writes the same one. `--db` reads big values (blobs) from the runs file the journal came from. |
| `check <graph.json>` | Every problem in a graph (`--host` for its node types). |
| `dev [--port 7420]` | The Connect API, the runs UI, and a timer loop. `--workflows <folder>` (default `workflows`), `--ui <folder>`. |

Every command takes `--db <file>` (default `runs.sqlite`, or `$BUFFAFLOW_DB`) and `--json`; `--host` (or
`$BUFFAFLOW_HOST`) is the host's URL. `run` also takes `--workflow`, `--scope` and `--start-key`. `run`, `resume` and
`signal` stay up to `--wait 60s` for a retry or a timer that's nearly due; past that they leave the run for `resume`
or `dev`. Exit codes: 0 done or waiting, 1 failed, 2 a usage mistake.

## Stand-in nodes: fixtures

The engine runs flow nodes (router, for each, join, wait) itself; every other node goes to a host. Locally the host is
`crates/host.ts`, answering from a fixtures file of canned answers: `--workflows <folder>` serves every `<id>.json`
with its `<id>.fixtures.json`, `--graph g.json --fixtures f.json` serves one.

```jsonc
{
  "input": { "text": "Ada" },               // the input the UI's seed script starts it with
  "steps": {
    "greet": { "done": { "outputs": { "greeting": "{{input.text}}" } }, "delay": "300ms" },
    "approve": { "wait": { "on": "answer", "timeout": "1d" } },
    "send": [                                // a list: one answer per call, the last repeats
      { "failed": { "message": "rate limited", "retryable": true } },
      { "done": { "outputs": { "sent": true } } }
    ],
    "slack.post": { "echo": true }           // by node type: done, outputs = its input
  },
  "nodeTypes": { "slack.post": { "version": "2" } }
}
```

- **Keys** are a step id (`send[2].fmt`), a node id, or a node type, tried in that order. A node with no answer is
  done with `{}`.
- **Answers** are what a real host returns (`done`, `wait`, `failed`), or `{"echo": true}`, or `{"throw": "…"}`.
  `delay` makes it take that long.
- **Text** in an answer can use `{{input.<port>}}`, `{{signal.payload.<key>}}`, `{{step}}`, `{{attempt}}` and
  `{{run}}`.
- **A wait that's woken** is called again. With a list, the next answer is used; with a single `wait`, a signal
  finishes it with the signal's payload as outputs, and a timeout takes the `timeout` port.
- **Node types** come from the graph: a node's ports are the ones its wires and values use, and a port wired into
  `run` (or named `then`, `failed`, `timeout`, or a port an answer takes) is an execution port. `nodeTypes` adds what
  the graph can't show. So locally any type name runs: a misspelt type is caught by the real host, not here.

## A real host

`--host <url>` is any HostService (`proto/buffaflow/v1/host.proto`) over Connect: `RunStep` with a `StepRequest`,
answered with a `StepResult` (`packages/core/src/contract.ts`), plus `CancelJob` and `ListNodeTypes`. A host that
takes the request and never answers before the step's deadline gets `unknownOutcome` (the engine asks a person rather
than send twice); a refused connection or a 5xx is retried.

## Crashes

The engine writes a step's result and what comes next in one append, so a crash loses nothing. To see it, give
`build` a `"delay": "10s"` in `workflows/approval.fixtures.json` (and restart the host), kill the run while build
is with the host, and resume it:

```sh
buffaflow run workflows/approval.json --input '{"tag":"v2.4.0"}' &
kill -9 %1                       # while build is running
buffaflow ls                  # the run is still "running"
buffaflow resume <run>
```

The step that was with the host is sent again with the same key, and every step is done once. `crates/host.ts` counts
the steps it was sent at `GET /calls`.

## Where things are

| | |
|---|---|
| Runs | `runs.sqlite` (the journal, the run index, timers) |
| The CLI | `crates/buffaflow` (`cargo build -p buffaflow`) |
| The stand-in host | `crates/host.ts`: Node runs the TypeScript, no build step |
| The runs UI | `packages/ui/dist`, served by `dev --ui`; a placeholder page until it's built |
| The rules the engine follows | `docs/semantics.md` |
