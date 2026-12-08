// watchRun and readers that leave: a reader gone from a quiet run must not keep its place among the run's watchers.
import { describe, expect, it } from "vitest";
import { createEngine, createMemoryBackend, testNodeTypes, watchAfter, type FakeClock, type Graph, type JournalEntry, type StepRequest, type StepResult } from "../src/index.ts";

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

describe("watchAfter: a watch with something to do first", () => {
  it("a reader that leaves a quiet run reaches the engine's watch, and what `before` took is given back once", async () => {
    const { engine } = setup(8);
    const { run } = await engine.start({ scope: "s", graph });
    await engine.settled();
    let open = 0;
    let released = 0;
    for (let i = 0; i < 50; i++) {
      const it = watchAfter(async () => (open++, () => void released++), () => engine.watchRun(run))[Symbol.asyncIterator]();
      const parked = (async () => {
        for (;;) if ((await it.next()).done) return;
      })();
      await new Promise((r) => setTimeout(r, 2)); // read to the end, and waiting for more
      expect(await soon(it.return!())).toEqual({ done: true, value: undefined });
      expect(await soon(parked)).toBeUndefined();
    }
    expect([open, released]).toEqual([50, 50]);
  });

  it("gives the watch's entries, ends with it, and passes on an error from `before` without opening the watch", async () => {
    const { engine } = setup();
    const { run } = await engine.start({ scope: "s", graph });
    await engine.settled();
    let released = 0;
    const types: string[] = [];
    const reading = (async () => {
      for await (const e of watchAfter(async () => () => void released++, () => engine.watchRun(run))) types.push(e.type);
    })();
    await engine.signal(run, { id: "s1", name: "go" });
    expect(await soon(reading)).toBeUndefined();
    expect([types[0], types.at(-1), released]).toEqual(["run_started", "run_ended", 1]);

    let opened = false;
    const refused = watchAfter<JournalEntry>(async () => {
      throw new Error("no such run");
    }, () => ((opened = true), engine.watchRun(run)))[Symbol.asyncIterator]();
    await expect(refused.next()).rejects.toThrow("no such run");
    expect(await refused.return!()).toEqual({ done: true, value: undefined });
    expect(opened).toBe(false);

    // Left before `before` was done: the watch is never opened, and what it took is given back.
    let late = 0;
    const early = watchAfter<JournalEntry>(async () => (await new Promise((r) => setTimeout(r, 10)), () => void late++), () => ((opened = true), engine.watchRun(run)))[Symbol.asyncIterator]();
    const first = early.next();
    expect(await early.return!()).toEqual({ done: true, value: undefined });
    expect(await first).toEqual({ done: true, value: undefined });
    expect([opened, late]).toEqual([false, 1]);
  });
});
