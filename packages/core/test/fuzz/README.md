# Property tests (fast-check)

Generated graphs of router / for_each / join / wait blocks run on `createEngine` with deterministic doubles; each run
is held to an oracle (what must run, how it ends), the journal's rules, the host's log and the read calls.

| Property | Holds when |
|---|---|
| `runs-match-oracle` | every valid graph ends as the oracle says; journal rules hold; each attempt reaches the host once |
| `noise-keeps-outcome` | duplicate/decoy/early signals, duplicate/spurious/late wakes and restarts change nothing |
| `restarts-are-invisible` | a new engine before every call writes the same journal, entry for entry |
| `racing-engines` | two unlocked engines on one store (fast-check's scheduler interleaves every store and host call) only ever lose with `ConflictError`, keep the journal valid, and the run then ends as the oracle says |

`engine.test.ts` runs them on core (skipped until `packages/core/src/index.ts` exports `createEngine`);
`model.test.ts` runs them on `model.ts`, a small reference reading of `docs/semantics.md`, so the harness itself is
known to work. `harness.test.ts` checks the generator, the journal checker (each rule has a mutant it must catch) and
the store double.

- `FUZZ_RUNS=1000 pnpm test packages/core/test/fuzz` for a longer search; `FUZZ_SEED=<n>` to repeat one.
- A failure's shrunk case is saved as `testdata/fuzz/<property>-<seed>.json` (seed, shrink path, counterexample,
  the broken rules and the journal) and `regress.test.ts` replays it on every run. Keep the fixture after the fix so
  the same graph and event schedule remain covered.
- Everything core's flow nodes are assumed to take is in `dialect.ts`. Typecheck: `tsc -p packages/core/test/fuzz`.
