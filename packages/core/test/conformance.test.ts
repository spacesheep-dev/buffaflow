// The memory backend through the tests every RunStore, Timer, Lock and Limiter must pass.
import { runConformance } from "../../conformance/src/index.ts";
import { createMemoryBackend } from "../src/index.ts";

runConformance({
  name: "memory",
  async open(ctx) {
    const b = createMemoryBackend({ clock: ctx.clock, limits: ctx.limits, onWake: ctx.onWake });
    return { store: b.store, timer: b.timer, lock: b.lock, limiter: b.limiter, close: async () => b.timer.close() };
  },
});
