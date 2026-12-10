// What a run object leaves behind when it dies (a deploy, a crash, an eviction): the engine state it kept in the
// isolate's shared wasm module, and the limiter slots its steps held. Whole runs, killed with abortAllDurableObjects.
import { env } from "cloudflare:workers";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Graph, RunId } from "@buffaflow/core";
import { asking, chain, engine, ledger, runObject, start, until, untilStatus } from "./helpers.ts";

type Limiter = { testSetLimits(json: string | null): Promise<void>; held(nodeType: string): Promise<number> };
const limiter = (scope: string) => env.LIMITER.getByName(scope) as unknown as Limiter;

/** The engine state this object keeps in the wasm module: its handle, if it holds one. */
async function handleOf(run: RunId): Promise<number | undefined> {
  let handle: number | undefined;
  await runInDurableObject(env.RUN.getByName(run), (o) => {
    handle = (o as unknown as { engine: { handle?: number } }).engine.handle;
  });
  return handle;
}

describe("engine state in the isolate's wasm module", () => {
  it("is freed when a run ends and after each read, so objects that die leave none behind", async () => {
    const runs: RunId[] = [];
    for (let i = 0; i < 5; i++) {
      const { run } = await start(chain, { x: i }, "space_restart_free");
      await untilStatus(run, ["done"]);
      runs.push(run);
    }
    for (const run of runs) expect(await handleOf(run)).toBeUndefined();

    // The objects die, as on eviction; the isolate and its module live on. Each run is read again, every way.
    await abortAllDurableObjects();
    const before = await runObject(runs[0]!).testLiveHandles();
    for (const run of runs) {
      const view = await engine.getRun(run);
      expect(view?.index.status).toBe("done");
      const b = view!.steps.find((s) => s.step === "b")!;
      expect(await engine.getPayload(run, b.lastSeq!)).toEqual({ sum: Number(runs.indexOf(run)) + 2 });
      expect(await engine.exportJournal(run)).toContain('"run_ended"');
      expect(await handleOf(run)).toBeUndefined();
    }
    await abortAllDurableObjects();
    // Five reads of five runs whose objects then died: the module holds no more state than before them.
    expect(await runObject(runs[0]!).testLiveHandles()).toBeLessThanOrEqual(before);
  });

  it("is freed when a run parks, and a signal picks the run up again from its journal", async () => {
    const { run } = await start(asking, {}, "space_restart_park");
    await untilStatus(run, ["waiting"]);
    await until(async () => (await handleOf(run)) === undefined, 5000, "the parked run's state to be freed");
    await engine.signal(run, { id: "sig-1", name: "answer", payload: { step: "ask", text: "yes" } });
    const view = await untilStatus(run, ["done"]);
    expect(await engine.getPayload(run, view.steps.find((s) => s.step === "reply")!.firstSeq!)).toEqual({ value: "yes" });
  });
});

describe("limiter slots a dead object held", () => {
  const ex = (from: string, to: string) => ({ from: { node: from, port: "then" }, to: { node: to, port: "run" } });
  /** ev -> s1 -> s2, both of one limited type, each blocking on its gate. */
  const twoSlow: Graph = {
    version: "v1",
    nodes: [
      { id: "ev", type: "test.start" },
      { id: "s1", type: "test.slow", values: { value: 1 }, timeout: "10s" },
      { id: "s2", type: "test.slow", values: { value: 2 }, timeout: "10s" },
    ],
    wires: [ex("ev", "s1"), ex("s1", "s2")],
  } as Graph;

  it("are taken over by the new object: the re-run step keeps its slot, then gives it back to the next step", async () => {
    const scope = "space_restart_slots";
    await limiter(scope).testSetLimits(JSON.stringify({ "*": { concurrent: 1 } }));
    const { run } = await start(twoSlow, {}, scope);
    const s1 = await until(async () => (await ledger().calls(run)).find((c) => c.step === "s1"), 10_000, "s1 at the host");

    await abortAllDurableObjects(); // the run's object dies while s1 is at the host, holding the type's one slot
    const killedAt = Date.now();
    // Resumed: s1 is called again (same key), and still counts against the limit while it runs.
    await until(async () => (await ledger().calls(run)).filter((c) => c.step === "s1").length >= 2, 10_000, "s1 called again");
    expect(await limiter(scope).held("test.slow")).toBe(1);

    await ledger().open(s1.key);
    const s2 = await until(async () => (await ledger().calls(run)).find((c) => c.step === "s2"), 60_000, "s2 at the host");
    const waited = Date.now() - killedAt;
    // Without the take-over, s2 waits out s1's dead lease: its 10 s timeout plus the limiter's 30 s grace.
    expect(waited).toBeLessThan(10_000);
    await ledger().open(s2.key);
    expect((await untilStatus(run, ["done", "failed"], 20_000)).index.status).toBe("done");
    await until(async () => (await limiter(scope).held("test.slow")) === 0, 5000, "every slot given back");
    console.log(`killed mid-step: the next step of the type ran ${waited} ms later (RESUME_AFTER_MS = ${env.RESUME_AFTER_MS})`);
    await limiter(scope).testSetLimits(null);
  }, 90_000);
});
