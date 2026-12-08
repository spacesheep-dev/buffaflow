# buffaflow, one binary

The Rust core with a SQLite runs file, the CLI and the HTTP and Connect API in one program. No Spacesheep code: `flow.*`
nodes run in the engine, every other step is sent to a host by URL (HostService over Connect JSON: RunStep, CancelJob,
ListNodeTypes; the contract of `GraphSteps`).

    cd crates && cargo build --release -p buffaflow        # target/release/buffaflow
    buffaflow check graph.json --host http://127.0.0.1:7450
    buffaflow run graph.json --input in.json --host http://127.0.0.1:7450
    buffaflow export <run> > run.jsonl && buffaflow replay run.jsonl
    buffaflow dev --port 7420 --host http://127.0.0.1:7450 --workflows workflows --ui ../packages/ui/dist

The runs file (`--db`, default `runs.sqlite`) has the schema of `packages/store-sqlite`: either CLI opens the other's.
`dev` serves `/v1/...`, `buffaflow.v1.EngineService` and `LibraryService` (Connect, JSON only), and the UI's build.

Checks, beside the core's:

    cargo test --release -p buffaflow                      # the 37 goldens on SQLite, in memory and in files
    cargo build --release --examples && node crates/diff.ts --cases 2000 --store sqlite
    node crates/host.ts --port 7450 --workflows <dir>      # a stand-in host: <id>.json + <id>.fixtures.json
    node packages/ui/scripts/smoke-app.ts --base http://127.0.0.1:7420 --workflow release

Not in it yet: TLS to the host (http only), limits (Settings shows none), trace context, the TS CLI's `ls`, `show`,
`signal`, `resume` and `new`, and Connect's binary encoding. SQLite is the system's `libsqlite3`, linked, not built in.
