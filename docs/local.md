# Running graphs on your laptop

`graph-engine` runs a graph on your machine: the same engine as in production, a SQLite file instead of Durable
Objects, and stand-in nodes instead of Spacesheep. No accounts, no keys. Five minutes, start to finish.

## Quick start

You need Node 22.5 or newer and pnpm.

```sh
git clone <this repo> graph-engine && cd graph-engine
pnpm install
alias graph-engine="node $PWD/packages/cli/bin/graph-engine.ts"   # or: pnpm -s graph-engine …
```

**1. Make a graph.** `new` writes a small one: someone asks for a greeting, the engine writes it, a person approves
it, a router checks the answer, and a notify step sends it (it fails once, then a retry gets through).

```sh
graph-engine new hello
```

```
made hello/: graph.json (5 nodes), fixtures.json (canned answers), input.json
run it:  graph-engine run hello/graph.json --input hello/input.json
```

**2. Run it.** Each step prints a line as it happens, with its time. The run stops at the approval: it waits for a
person.

```sh
graph-engine run hello/graph.json --input hello/input.json
```

```
22:45:26.773  run run_01M98FEZKM841NQ7X6N1K56BQ0 started: 5 nodes, graph 1
22:45:26.773  ▶ start          started
22:45:26.773  ✓ start          done  0ms  {"name":"Ada"}
22:45:26.773  ▶ greet          started
22:45:27.081  ✓ greet          done  308ms  {"greeting":"Hello, Ada!"}
22:45:27.081  ▶ approve        started
22:45:27.081  ⏸ approve        waits on answer "answer" {"step":"approve"}, gives up 2026-12-08 22:45:27.081

run_01M98FEZKM841NQ7X6N1K56BQ0 is waiting: approve: waiting on answer
  send it:   graph-engine signal run_01M98FEZKM841NQ7X6N1K56BQ0 answer '{"step":"approve"}'
  carry on:  graph-engine resume run_01M98FEZKM841NQ7X6N1K56BQ0   (or keep graph-engine dev running)
```

**3. Answer it.** Copy the `signal` line it printed and add your answer. The run carries on: the router takes the
`yes` path, the notify step fails once, the engine retries it a second later, and the run ends.

```sh
graph-engine signal <run> answer '{"step":"approve","ok":true}'
```

```
22:45:31.463  ↘ signal         answer {"step":"approve","ok":true}
22:45:31.463  ↪ approve        takes the signal
22:45:31.466  ✓ approve        done  {"step":"approve","ok":true}
22:45:31.466  ▶ route          started
22:45:31.466  ✓ route          done → yes  0ms  {"value":true,"route":"yes"}
22:45:31.466  ▶ send           started
22:45:31.670  ✗ send           failed (attempt 1): rate limited; retry at 22:45:32.670
22:45:32.673  ▶ send           started (attempt 2)
22:45:32.874  ✓ send           done  201ms  {"sent":true,"text":"Hello, Ada!"}
22:45:32.874  ■ run done
```

**4. Look back.** Every run is a journal in `runs.sqlite`, here in this folder.

```sh
graph-engine ls                 # every run, failed first
graph-engine show <run>         # each step: status, attempts, how long
graph-engine history <run>      # the journal, one line per entry
```

**5. Open the runs UI.** Build it once, then serve it:

```sh
pnpm --filter @graph-engine/ui build
graph-engine dev                # open http://127.0.0.1:7420
```

It serves the runs UI and the HTTP API (`/v1/runs`, the same calls the Worker answers) over `runs.sqlite`, and wakes
runs when a retry or a timer is due. Leave it running while you work.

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
| `replay run.jsonl` | Rebuilds the run in memory from the journal and checks the engine writes the same one. `--db` reads big values (blobs) from the runs file the journal came from; `--host` gives a test graph's node types and limits. |
| `new <name>` | A graph, its fixtures and an input to start from. |
| `dev [--port 7420]` | The HTTP API, the runs UI, and a timer loop. |

Every command takes `--db <file>` (default `runs.sqlite`, or `$GRAPH_ENGINE_DB`) and `--json`. `run`, `resume` and
`signal` stay up to `--wait 60s` for a retry or a timer that's nearly due; past that they leave the run for `resume`
or `dev`. Exit codes: 0 done or waiting, 1 failed, 2 a usage mistake.

## Stand-in nodes: fixtures

The engine runs flow nodes (router, for each, join, wait) itself; every other node goes to a host. Locally the host is
a fixtures file of canned answers. `run` uses `fixtures.json` beside the graph, or `--host <file>`. A run remembers its
fixtures, so `resume`, `signal` and `dev` use the same ones.

```jsonc
{
  "workflow": "hello",                       // optional defaults for `run`: workflow, scope, input, startKey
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

This is the same format as the core's test graphs (`testdata/graphs/<name>.host.json`), so any of them runs as is:
`graph-engine run testdata/graphs/<name>.json --host testdata/graphs/<name>.host.json`.

## A real host

`--host http://localhost:8787` sends each step to a running host instead: `POST /steps/run` with a `StepRequest`,
answered with a `StepResult` (`packages/core/src/contract.ts`). A host that takes the request and never answers before
the step's deadline gets `unknownOutcome` (the engine asks a person rather than send twice); a refused connection
or a 5xx is retried.

## Crashes

The engine writes a step's result and what comes next in one append, so a crash loses nothing. To see it, give
`greet` a `"delay": "10s"` in `hello/fixtures.json`, kill the run while greet is with the host, and resume it:

```sh
graph-engine run hello/graph.json --input hello/input.json &
kill -9 %1                       # while greet is running
graph-engine ls                  # the run is still "running"
graph-engine resume <run>
```

The step that was with the host is sent again with the same key, and every step is done once. The test suite does this
on every run (`packages/cli/test/crash.test.ts`), and `--calls calls.jsonl` logs each host call if you want to look.

## Where things are

| | |
|---|---|
| Runs | `runs.sqlite` (the journal, the run index, timers), plus the CLI's own `cli_runs` and `cli_calls` tables |
| The CLI | `packages/cli`: no build step, Node runs the TypeScript |
| The runs UI | `packages/ui/dist`, served by `dev`; a placeholder page until it's built |
| The rules the engine follows | `docs/semantics.md` |
