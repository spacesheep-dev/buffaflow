import { env } from "cloudflare:workers";
import { abortAllDurableObjects } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { JournalEntry, RunView } from "@graph-engine/core";
import { engine, asking, chain, fanOut, handOff, ledger, runObject, sleepy, slowChain, start, until, untilStatus } from "./helpers.ts";

describe("a run in its Durable Object", () => {
  it("runs a graph to the end, calls each step once, and writes its index row", async () => {
    const { run, existing } = await start(chain, { x: 40 });
    expect(existing).toBe(false);
    const view = await untilStatus(run, ["done", "failed"]);
    expect(view.index.status).toBe("done");
    const b = view.steps.find((s) => s.step === "b");
    expect(b?.status).toBe("done");
    expect(await engine.getPayload(run, b!.lastSeq!)).toEqual({ sum: 42 });

    const calls = await ledger().calls(run);
    expect(calls.map((c) => c.step)).toEqual(["a", "b"]);

    const listed = await until(async () => {
      const page = await engine.listRuns({ scope: "space_test" });
      const row = page.runs.find((r) => r.run === run);
      return row?.status === "done" ? row : undefined;
    }, 5000, "the index row");
    expect(listed.steps).toBe(view.index.steps);
  });

  it("gives the same run for the same start key", async () => {
    const first = await start(chain, { x: 1 }, "space_keys", { startKey: "pr-7" });
    const second = await start(chain, { x: 1 }, "space_keys", { startKey: "pr-7" });
    expect(second).toEqual({ run: first.run, existing: true });
  });

  it("resumes a run whose object was killed mid-step, and runs each step once", async () => {
    const { run } = await start(slowChain);
    const inSlow = await until(async () => (await ledger().calls(run)).find((c) => c.step === "slow"), 5000, "the slow step");

    await abortAllDurableObjects(); // the run's object dies while the host is inside `slow`
    const killedAt = Date.now();
    await ledger().open(inSlow.key);

    const view = await untilStatus(run, ["done", "failed"], 20_000);
    const resumedIn = Date.now() - killedAt;
    expect(view.index.status).toBe("done");

    const calls = await ledger().calls(run);
    const byStep = (s: string) => calls.filter((c) => c.step === s);
    expect(byStep("a")).toHaveLength(1); // closed before the kill: never called again
    expect(byStep("slow").length).toBeGreaterThanOrEqual(1); // called again after the kill, with the same key
    expect(new Set(byStep("slow").map((c) => c.key)).size).toBe(1);
    expect(byStep("c")).toHaveLength(1);
    const effects = await ledger().effects();
    for (const c of calls) expect(effects[c.key]).toBe(1);

    const journal = (await engine.listRunEvents(run)) as JournalEntry[];
    expect(journal.filter((e) => e.type === "step_done").map((e) => (e as { step: string }).step)).toEqual(["ev", "a", "slow", "c"]);
    console.log(`resume after kill: ${resumedIn} ms (RESUME_AFTER_MS = ${env.RESUME_AFTER_MS}); slow called ${byStep("slow").length}x`);
  });

  it("fires alarms for waits: a host wait on time and a flow.wait", async () => {
    const t0 = Date.now();
    const { run } = await start(sleepy(300, "300ms"));
    const view = await untilStatus(run, ["done", "failed"], 10_000);
    expect(view.index.status).toBe("done");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(600);
    const types = ((await engine.listRunEvents(run)) as JournalEntry[]).map((e) => e.type);
    expect(types.filter((t) => t === "step_waiting")).toHaveLength(2);
  });

  it("parks on a wait until a signal comes, then carries on", async () => {
    const { run } = await start(asking);
    const waiting = await untilStatus(run, ["waiting"]);
    expect(waiting.index.summary).toMatch(/ask/);
    await engine.signal(run, { id: "sig-1", name: "answer", payload: { step: "ask", text: "yes" } });
    await engine.signal(run, { id: "sig-1", name: "answer", payload: { step: "ask", text: "yes" } }); // dropped
    const view = await untilStatus(run, ["done", "failed"]);
    expect(view.index.status).toBe("done");
    const journal = (await engine.listRunEvents(run)) as JournalEntry[];
    expect(journal.filter((e) => e.type === "signal_received")).toHaveLength(1);
    const reply = view.steps.find((s) => s.step === "reply")!;
    expect(await engine.getPayload(run, reply.firstSeq!)).toEqual({ value: "yes" });
  });

  it("cancel reaches a hand-off parked on a job", async () => {
    const { run } = await start(handOff);
    await untilStatus(run, ["waiting"]);
    await engine.cancel(run, "not needed");
    const view = await untilStatus(run, ["cancelled"]);
    expect(view.index.status).toBe("cancelled");
    const key = (await ledger().calls(run)).find((c) => c.step === "job")!.key;
    await until(async () => (await ledger().cancels()).includes(key), 5000, "cancelJob");
  });

  it("holds a limited node type to one at a time and still finishes every step", async () => {
    const { run } = await start(fanOut(4), {}, "space_limited");
    const view = await untilStatus(run, ["done", "failed"], 20_000);
    expect(view.index.status).toBe("done");
    expect((await ledger().calls(run)).filter((c) => c.type === "test.limited")).toHaveLength(4);
  });

  it("refuses run ids it never made", async () => {
    expect(await engine.getRun("run_nope")).toBeUndefined();
  });

  it("keeps waiting runs in a few KB", async () => {
    const { run } = await start(asking);
    await untilStatus(run, ["waiting"]);
    const st = await runObject(run).status();
    expect(st.lastSeq).toBeGreaterThan(0);
    expect(st.leaseAt).toBeUndefined(); // parked: no wake ahead, only the wait's own deadline
    expect(st.timerAt).toBeGreaterThan(Date.now());
    expect(st.bytes).toBeLessThan(64 * 1024);
    console.log(`a parked run: ${st.lastSeq} entries, ${st.bytes} bytes of SQLite`);
    await engine.cancel(run, "cleanup");
  });
});

describe("the index row after a cut", () => {
  it("between the append and the index row: the alarm rebuilds the row from the journal", async () => {
    const { run } = await start(asking, {}, "space_cut_a");
    await untilStatus(run, ["waiting"]);
    await until(async () => !(await runObject(run).status()).indexPending, 5000, "the waiting row to be pushed");
    await runObject(run).testCutAfterAppendOf("run_ended");
    // The answer runs the graph to its end; the object dies right after the append that holds run_ended.
    await engine.signal(run, { id: "sig-1", name: "answer", payload: { step: "ask", text: "yes" } }).catch(() => {});
    // Nobody touches the run again. Its alarm does the rest.
    const row = await until(async () => {
      const r = (await engine.listRuns({ scope: "space_cut_a" })).runs.find((x) => x.run === run);
      return r?.status === "done" ? r : undefined;
    }, 15_000, "the done row in the index");
    const st = await runObject(run).status();
    expect(st.indexRebuilds).toBeGreaterThanOrEqual(1);
    expect(st.indexBehind).toBeUndefined();
    expect(st.indexPending).toBe(false);
    const journal = (await engine.listRunEvents(run)) as JournalEntry[];
    expect(journal.filter((e) => e.type === "run_ended")).toHaveLength(1);
    expect(row.steps).toBe(journal.filter((e) => e.type === "step_done").length);
    expect((await ledger().calls(run)).filter((c) => c.step === "reply")).toHaveLength(1);
  });

  it("between the index row and its ack: the alarm pushes again until the index object has it", async () => {
    const { run } = await start(asking, {}, "space_cut_b");
    await untilStatus(run, ["waiting"]);
    await until(async () => !(await runObject(run).status()).indexPending, 5000, "the waiting row to be pushed");
    await runObject(run).testDropIndexPushes(2);
    await engine.signal(run, { id: "sig-1", name: "answer", payload: { step: "ask", text: "yes" } });
    await untilStatus(run, ["done"]);
    await until(async () => (await engine.listRuns({ scope: "space_cut_b" })).runs.find((x) => x.run === run)?.status === "done", 15_000, "the done row in the index");
    expect((await runObject(run).status()).indexPending).toBe(false);
  });
});
