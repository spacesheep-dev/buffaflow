# @graph-engine/ui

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

| Command | |
|---|---|
| `pnpm build` | `dist/index.html` (the app) and `dist/graph-runs.js` (the element alone) |
| `pnpm mock` | The mock engine on :8787, serving `dist/` too: fixture runs, one live run, the change calls |
| `pnpm dev` | Vite on :5173, `/v1` proxied to :8787 |
| `pnpm stills [dir]` | Stills of every screen and state, 1440 and 390 wide, light and dark |
| `node scripts/smoke.ts [--base url]` | Drives the keys and actions against an engine and checks the result |

The mock forces states with a path prefix: `base-url=http://localhost:8787/x/empty` (or `fail`, `fail-run`,
`fail-list`, `fail-payload`, `slow-3000`, comma-separated). Golden journals in `testdata/golden/*.jsonl` show up as
runs too.

Keys: `↑` `↓` runs (list) or steps (run), `⏎` open, `/` search, `Esc` back, `J` `K` runs, `←` `→` zoom,
`R` retry step, `⇧R` reset to node, `E` send event, `C` cancel run.
