# @buffaflow/native (skeleton)

The Rust core as a Node addon, through N-API (napi-rs 3). Two calls, JSON text in and out:

- `runFixtureJournal(name, graph, hostFile)`: a test graph on the memory backend; its journal is the golden's bytes.
- `runGraph(graph, input, nodeTypes, step)`: one run; every host step is `step(requestJson) → resultJson`, a JS
  function called outside the engine's transaction (`buffaflow_core::embed::run_once`).

    cd crates && cargo build -p buffaflow-napi && node buffaflow-napi/test.mjs

Not here yet: a store (runs live in memory for one call), async steps (`step` returns at once), signals, typed
objects instead of JSON text, prebuilt binaries per platform and the npm packaging around them.
