# buffaflow for Python (skeleton)

The Rust core as a Python extension module, through pyo3 0.29. Two calls, JSON text in and out:

- `run_fixture_journal(name, graph, host_file)`: a test graph on the memory backend; its journal is the golden's bytes.
- `run_graph(graph, input, node_types, step)`: one run; every host step is `step(request_json) -> result_json`, a
  Python function called outside the engine's transaction (`buffaflow_core::embed::run_once`). Returns
  `(run, status, journal)`.

    cd crates && cargo build -p buffaflow-py && python3 buffaflow-py/test.py

Built against the Python 3 on the PATH (not abi3). Not here yet: a store (runs live in memory for one call), async
steps, signals, typed objects instead of JSON text, wheels (maturin) and the package around them.
