# @buffaflow/ui

The runs inspector: design B, the Timeline. One `<graph-runs>` custom element (Preact inside a shadow root) that
talks to the engine's HTTP API (`packages/core/src/contract.ts`, "HTTP for the runs UI").

```html
<script type="module" src="graph-runs.js"></script>
<graph-runs base-url="https://engine.example" theme="auto"></graph-runs>
```

| Attribute | |
|---|---|
| `base-url` | The engine: `/v1/...` is under it. Default: the page's origin. |
| `theme` | `light`, `dark` or `auto` (follows the system). |
| `run` | Open this run first. |
| `routing="hash"` | Keep the open run in `#/runs/<id>` (the standalone app does; leave it off when embedded). |

It fires `graph-runs:open` (`detail.run`) when a run opens. Below 720 px wide it uses the phone layout.

The whole library (Runs, Workflows, Waiting on you, Node types, Settings, each in `#/...`) is `<buffaflow-app>`:

```html
<script type="module" src="buffaflow-app.js"></script>
<buffaflow-app base-url="https://engine.example" theme="auto"></buffaflow-app>
```

**Serve `buffaflow-app.js` and `graph-runs.js` together, side by side.** The build puts the code both elements
share in `graph-runs.js`, and `buffaflow-app.js` imports it from `./graph-runs.js`: served alone, the app doesn't
load. (`graph-runs.js` works on its own.)

| Command | |
|---|---|
| `pnpm build` | `dist/index.html` (the library app), `dist/runs.html` (runs only), `dist/buffaflow-app.js` and `dist/graph-runs.js` |
| `pnpm mock` | The mock engine on :8787, serving `dist/` too: fixture runs, one live run, the change calls |
| `pnpm dev` | Vite on :5173, `/v1` proxied to :8787 |
| `pnpm stills [dir]` | Stills of every screen and state, 1440 and 390 wide, light and dark |
| `node scripts/smoke.ts [--base url]` | Drives the runs keys and actions against an engine and checks the result |
| `node scripts/smoke-app.ts [--base url --workflow id]` | The same for the library: workflows, start, the graph tab, answering an ask, node types, settings |
| `sh scripts/real/seed.sh [dir] [port] [host port]` | Seeds the Rust engine (`crates/target/debug/buffaflow`, built if missing) with the runs both smoke tests expect, behind `crates/host.ts`, and serves it with `buffaflow dev` |

The mock forces states with a path prefix: `base-url=http://localhost:8787/x/empty` (or `fail`, `fail-run`,
`fail-list`, `fail-payload`, `slow-3000`, comma-separated). Golden journals in `testdata/golden/*.jsonl` show up as
runs too.

Keys: `↑` `↓` runs (list) or steps (run), `⏎` open, `/` search, `Esc` back, `J` `K` runs, `←` `→` zoom,
`R` retry step, `⇧R` reset to node, `E` send event, `C` cancel run.
