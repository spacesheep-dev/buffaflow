// watchRun and readers that leave: a reader gone from a quiet run must not keep its place among the run's watchers.
import { describe, expect, it } from "vitest";
import { createEngine, createMemoryBackend, testNodeTypes, type FakeClock, type Graph, type JournalEntry, type StepRequest, type StepResult } from "../src/index.ts";

const graph = {
  version: "1",
  nodes: [{ id: "ev", type: "test.event" }, { id: "a", type: "test.action" }],
  wires: [{ from: { node: "ev", port: "then" }, to: { node: "a", port: "run" } }],
} as Graph;

function setup(maxCachedRuns?: number) {
  const b = createMemoryBackend({});
  // Each step parks on "go" the first time it's called, and is done when called again with the signal.
  const called = new Set<string>();
  const runStep = async (req: StepRequest): Promise<StepResult> => {
    if (called.has(req.key)) return { done: {} };
    called.add(req.key);
    return { wait: { on: "event", match: { name: "go" }, timeout: "1h" } };
  };
  const host = { nodeType: testNodeTypes(), cancelJob: async () => {}, runStep };
  const engine = createEngine({ store: b.store, timer: b.timer, lock: b.lock, clock: b.clock as FakeClock, host, ids: b.ids, ...(maxCachedRuns ? { maxCachedRuns } : {}) });
  return { b, engine };
}
const soon = <T>(p: Promise<T>, ms = 1000): Promise<T | "never"> => Promise.race([p, new Promise<"never">((r) => setTimeout(() => r("never"), ms))]);

describe("watchRun", () => {
  it("a reader that leaves while the run is quiet is let go at once", async () => {
    const { engine } = setup();
    const { run } = await engine.start({ scope: "s", graph });
    await engine.settled();
    const it = engine.watchRun(run)[Symbol.asyncIterator]();
    const seen: JournalEntry[] = [];
    for (;;) {
      const next = await soon(it.next(), 50);
      if (next === "never") break; // parked: the run waits on its event, nothing more to read
      if (next.done) throw new Error("ended early");
      seen.push(next.value);
    }
    expect(seen.at(-1)!.type).toBe("step_waiting");
    // Leaving used to hang here for good, holding the reader's place.
    expect(await soon(it.return!())).toEqual({ done: true, value: undefined });
    expect(await soon(it.next())).toEqual({ done: true, value: undefined });
  });

  it("a for-await that breaks out leaves too, and the run carries on for other readers", async () => {
    const { engine } = setup();
    const { run } = await engine.start({ scope: "s", graph });
    await engine.settled();
    for await (const e of engine.watchRun(run)) if (e.type === "step_waiting") break;
    const rest: string[] = [];
    const reading = (async () => {
      for await (const e of engine.watchRun(run, 3)) rest.push(e.type);
    })();
    await engine.signal(run, { id: "s1", name: "go" });
    expect(await soon(reading)).toBeUndefined(); // ends after run_ended
    expect(rest.at(-1)).toBe("run_ended");
  });

  it("runs whose readers have all left can leave the engine's cache: 300 abandoned views, a cache of 8", async () => {
    const { engine, b } = setup(8);
    const runs: string[] = [];
    for (let i = 0; i < 300; i++) runs.push((await engine.start({ scope: "s", graph })).run);
    await engine.settled();
    for (const run of runs) {
      const it = engine.watchRun(run, (await b.store.lastSeq(run)))[Symbol.asyncIterator]();
      void it.next(); // parks
      await new Promise((r) => setImmediate(r));
      expect(await soon(it.return!())).toEqual({ done: true, value: undefined });
    }
    // Every run still answers: evicted ones are replayed when touched.
    await engine.signal(runs[0]!, { id: "s1", name: "go" });
    await engine.settled();
    expect((await engine.getRun(runs[0]!))!.index.status).toBe("done");
  });
});
