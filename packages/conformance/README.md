# @graph-engine/conformance

The tests every `RunStore`, `Timer`, `Lock` and `Limiter` must pass, and the store benchmarks.

```ts
// packages/<your store>/test/conformance.test.ts
import { runConformance } from "@graph-engine/conformance";

runConformance({
  name: "memory",
  // A fresh, empty backend per test. Use ctx.clock for timers and the limiter, ctx.limits for the limiter,
  // and deliver every timer wake to ctx.onWake.
  async open(ctx) {
    const b = createMemoryBackend({ clock: ctx.clock, limits: ctx.limits, onWake: ctx.onWake });
    return { store: b.store, timer: b.timer, lock: b.lock, limiter: b.limiter, close: async () => {} };
  },
  skip: [],                // parts you don't have: "store" | "timer" | "lock" | "limiter"
  // spawnLockHolder(ctx, run, holdMs) { … } // only for stores shared between processes
});
```

- `ctx.clock` is real time plus an offset the tests move forward: the timer and the limiter must read it.
- `ctx.limits` is `{ [nodeType | "*"]: { concurrent?, perMinute? } }`, per scope.
- `spawnLockHolder` starts a second process that runs `holdLock(lock, run, holdMs)` on the same database; wrap the
  child with `lockHolderFromChild(child)`. See `packages/store-sqlite/test` for one.
- Benchmarks: `node packages/conformance/bench/run.ts` writes the table in `RESULTS.md`.
