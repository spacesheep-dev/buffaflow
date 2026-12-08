# buffaflow, one binary

The Rust core with a SQLite runs file, the CLI and the HTTP and Connect API in one program. No Spacesheep code: `flow.*`
nodes run in the engine, every other step is sent to a host by URL (HostService over Connect JSON: RunStep, CancelJob,
ListNodeTypes; the contract of `GraphSteps`).

    cd crates && cargo build --release -p buffaflow        # target/release/buffaflow
    buffaflow check graph.json --host http://127.0.0.1:7450
    buffaflow run graph.json --input in.json --host http://127.0.0.1:7450
    buffaflow ls; buffaflow show <run>; buffaflow history <run>
    buffaflow signal <run> <name> '{"choice":"approve"}'; buffaflow resume <run>; buffaflow cancel <run>
    buffaflow export <run> > run.jsonl && buffaflow replay run.jsonl
    buffaflow dev --port 7420 --host http://127.0.0.1:7450 --workflows workflows --ui ../packages/ui/dist

The runs file (`--db`, default `runs.sqlite`) has the schema of `packages/store-sqlite`: either CLI opens the other's.
`dev` serves `/v1/...`, `buffaflow.v1.EngineService` and `LibraryService` (Connect, JSON only), and the UI's build.

Checks, beside the core's:

    cargo test --release -p buffaflow                      # the 37 goldens on SQLite, in memory and in files; the lease
    cargo build --release --examples && node crates/diff.ts --cases 2000 --store sqlite
    node crates/host.ts --port 7450 --workflows <dir>      # a stand-in host: <id>.json + <id>.fixtures.json
    node packages/ui/scripts/smoke-app.ts --base http://127.0.0.1:7420 --workflow release

One process drives a run at a time: a row `drive:<run>` in the file's `leases` table, taken before any call that
changes the run, renewed while a host call is out, and free 10 s after its holder dies. `dev` gives a quiet run's
lease back at once, so `buffaflow signal` answers a waiting run while `dev` is up; a command on a run another
process has work out on is refused (exit 1; 409 over HTTP).

Known limit: the lease is only between processes of this binary. A TS process (`packages/cli`, or anything on
`packages/store-sqlite`) takes `run:<run>` for one transaction and never looks at `drive:<run>`, so a TS process and
this binary can both drive one run in a shared runs file. Until the two share a lease name, drive a run from one of
them at a time.

SQLite is compiled in (rusqlite 0.43.0, bundled): the binary links only the system's C library.

Not in it yet: TLS to the host (http only), limits (Settings shows none), trace context, the TS CLI's `new`, and
Connect's binary encoding. A run whose driver died is carried on at its next wake or by `resume`, not sooner.
