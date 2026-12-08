import { env } from "cloudflare:workers";
import { abortAllDurableObjects, createExecutionContext, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { startRequest, type Graph, type JournalEntry, type RunId, type RunView } from "@buffaflow/core";
import type { Remote } from "../src/env.ts";
import { newRunId } from "../src/ids.ts";
import type { IndexObject } from "../src/index-object.ts";
import { firstStepType, parseLimits, type LimiterObject } from "../src/limiter-object.ts";
import { Engine } from "../src/worker.ts";
import { RunSql } from "../src/run-store.ts";
import { engine, asking, chain, fanOut, handOff, ledger, runObject, sleep, sleepy, slowChain, start, until, untilStatus } from "./helpers.ts";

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

  it("an alarm set before the object is evicted fires on the object rebuilt from storage", async () => {
    const { run } = await start(sleepy(0, "1500ms"));
    const before = await until(async () => {
      const s = await runObject(run).status();
      return s.timerAt !== undefined ? s : undefined;
    }, 5000, "the wait's timer");
    expect(before.alarmAt).not.toBeNull();

    await abortAllDurableObjects(); // a new instance reads its meta (timer, lease, alarm) from SQL
    const after = await runObject(run).status();
    expect({ timerAt: after.timerAt, alarmAt: after.alarmAt }).toEqual({ timerAt: before.timerAt, alarmAt: before.alarmAt });

    const view = await untilStatus(run, ["done", "failed"], 15_000);
    expect(view.index.status).toBe("done");
    expect(view.steps.find((s) => s.step === "done")?.status).toBe("done");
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

describe("the index row while a run steps", () => {
  it("goes out a few times a second while the run steps, not once a step, and not only at the end", async () => {
    const n = 4000;
    const graph = {
      version: "v1",
      nodes: [
        { id: "ev", type: "test.start" },
        { id: "each", type: "flow.for_each", values: { items: Array.from({ length: n }, (_, i) => i), concurrency: 20 } },
        { id: "s", type: "test.echo", values: { value: 1 } },
      ],
      wires: [
        { from: { node: "ev", port: "then" }, to: { node: "each", port: "run" } },
        { from: { node: "each", port: "each" }, to: { node: "s", port: "run" } },
      ],
    } as never;
    const scope = "space_index_pace";
    // No per-minute limit (the tests' "*" has 300), so the run goes as fast as it can.
    const limiter = env.LIMITER.getByName(scope) as unknown as { testSetLimits(json: string | null): Promise<void> };
    await limiter.testSetLimits(JSON.stringify({ "*": { concurrent: 20 } }));
    const { run } = await start(graph, {}, scope);
    const view = await untilStatus(run, ["done", "failed"], 50_000);
    expect(view.index.status).toBe("done");
    const took = view.index.endedAt! - view.index.startedAt;
    expect(took).toBeGreaterThan(1000); // long enough to need pushes on the way
    // At most one a pause (250 ms) of rows that only count steps, and a few that change what the list shows.
    const { indexCalls } = (await runObject(run).status()).spent;
    expect(indexCalls).toBeLessThanOrEqual(Math.ceil(took / 250) + 4);
    // and not held back to the end (a busy run's timers wait until it's idle): rows went out on the way, not just its
    // first and its last
    expect(indexCalls).toBeGreaterThan(2);
    await limiter.testSetLimits(null);
  }, 60_000);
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

  it("an object from before the row's seq, marked behind, rebuilds its row once and is then up to date", async () => {
    const { run } = await start(chain, { x: 1 }, "space_cut_old");
    await untilStatus(run, ["done"]);
    await until(async () => !(await runObject(run).status()).indexPending, 5000, "the done row to be pushed");
    const before = (await runObject(run).status()).indexRebuilds;
    await runInDurableObject(env.RUN.getByName(run), async (_o, state) => {
      // as such an object was stored: no `seq` column, and `index_behind` set by an append whose row never came
      state.storage.sql.exec("ALTER TABLE index_row DROP COLUMN seq");
      const last = state.storage.sql.exec<{ n: number }>("SELECT max(seq) AS n FROM journal").one().n;
      state.storage.sql.exec("INSERT INTO meta (k, v) VALUES ('index_behind', ?)", String(last));
    });
    await abortAllDurableObjects(); // it opens on new code, as after a deploy
    expect((await runObject(run).status()).indexBehind).toBeGreaterThan(0);
    await runInDurableObject(env.RUN.getByName(run), async (o, state) => {
      const ro = o as unknown as { alarm(): Promise<void> };
      await ro.alarm();
      const seq = (s: DurableObjectState) => s.storage.sql.exec<{ seq: number | null }>("SELECT seq FROM index_row").one().seq;
      expect(seq(state)).toBe(state.storage.sql.exec<{ n: number }>("SELECT max(seq) AS n FROM journal").one().n);
      await ro.alarm(); // up to date now: nothing to rebuild
    });
    const st = await runObject(run).status();
    expect(st.indexRebuilds).toBe(before + 1);
    expect(st.indexBehind).toBeUndefined();
  });
});

describe("the index row kept in memory, stored as it is pushed", () => {
  it("an object killed in the middle of a For each 1,000 wakes, finishes, rebuilds its row once, and the row matches the journal", async () => {
    const scope = "space_abort_each";
    const limiter = env.LIMITER.getByName(scope) as unknown as { testSetLimits(json: string | null): Promise<void> };
    // no limit: slots the killed instance held would otherwise wait out their leases
    await limiter.testSetLimits("{}");
    const graph = {
      version: "v1",
      nodes: [
        { id: "ev", type: "test.start" },
        { id: "each", type: "flow.for_each", values: { items: Array.from({ length: 1000 }, (_, i) => i), concurrency: 20 } },
        { id: "s", type: "test.limited", values: { value: 1, ms: 10 } },
      ],
      wires: [
        { from: { node: "ev", port: "then" }, to: { node: "each", port: "run" } },
        { from: { node: "each", port: "each" }, to: { node: "s", port: "run" } },
      ],
    } as never;
    const { run } = await start(graph, {}, scope);
    // a few hundred steps in, with a row pushed on the way and steps written since
    const mid = await until(async () => {
      const s = await runObject(run).status();
      return s.lastSeq > 1200 ? s : undefined;
    }, 20_000, "the run part way");
    expect(mid.runStatus).toBe("running");
    await abortAllDurableObjects();
    const view = await untilStatus(run, ["done", "failed"], 60_000);
    expect(view.index.status).toBe("done");
    const row = await until(async () => {
      const r = (await engine.listRuns({ scope })).runs.find((x) => x.run === run);
      return r?.status === "done" ? r : undefined;
    }, 15_000, "the done row in the index");
    const journal = (await engine.listRunEvents(run)) as JournalEntry[];
    expect(row.steps).toBe(journal.filter((e) => e.type === "step_done").length);
    const st = await runObject(run).status();
    expect(st.indexRebuilds).toBeLessThanOrEqual(1);
    expect(st.indexBehind).toBeUndefined();
    expect(st.indexPending).toBe(false);
    // SQL has the row the index has, at the journal's end
    await runInDurableObject(env.RUN.getByName(run), (_o, state) => {
      const r = state.storage.sql.exec<{ row: string; seq: number; pushed: number }>("SELECT row, seq, pushed FROM index_row").one();
      expect(r.seq).toBe(state.storage.sql.exec<{ n: number }>("SELECT max(seq) AS n FROM journal").one().n);
      expect(r.pushed).toBe(1);
      expect((JSON.parse(r.row) as { steps: number }).steps).toBe(row.steps);
    });
    // and waking again rebuilds nothing
    await abortAllDurableObjects();
    expect((await runObject(run).status()).indexBehind).toBeUndefined(); // a new instance, from SQL alone
    await runInDurableObject(env.RUN.getByName(run), async (o) => {
      await (o as unknown as { alarm(): Promise<void> }).alarm();
    });
    const again = await runObject(run).status();
    expect(again.indexRebuilds).toBe(st.indexRebuilds);
    expect(again.indexBehind).toBeUndefined();
    console.log(`For each 1,000 killed at seq ${mid.lastSeq}: index rebuilds ${st.indexRebuilds}`);
    // a stub from before an abort fails: ask again
    await (env.LIMITER.getByName(scope) as unknown as { testSetLimits(json: string | null): Promise<void> }).testSetLimits(null);
  }, 90_000);
});

describe("the journal's one writer", () => {
  const lines = (from: number, n: number) => Array.from({ length: n }, (_, i) => JSON.stringify({ seq: from + i, type: "signal_received", at: from + i, signal: { id: `s${from + i}`, name: "n" } })).join("\n");

  it("an append of several statements that fails part way leaves none of its rows, and the last seq is read again", async () => {
    const stub = env.RUN.getByName("journal-one-writer");
    await runInDurableObject(stub, async (_o, state) => {
      const db = new RunSql(state.storage);
      db.create();
      db.appendLines(lines(1, 3), 0);
      expect(db.lastSeq()).toBe(3);
      // a row at 30, written behind the store's back: the next append's second statement (29 to 33) hits it
      state.storage.sql.exec("INSERT INTO journal (seq, type, at, body) VALUES (30, 'x', 0, '{}')");
      expect(() => db.appendLines(lines(4, 30), 3)).toThrow();
      const count = (sql: string) => state.storage.sql.exec<{ n: number }>(sql).one().n;
      expect(count("SELECT count(*) AS n FROM journal WHERE seq BETWEEN 4 AND 29")).toBe(0); // the first 25 rolled back
      expect(count("SELECT count(*) AS n FROM journal")).toBe(4);
      // read from SQL again: 30, not the 3 it held nor the 33 it was writing
      expect(db.lastSeq()).toBe(30);
      expect(db.appendLines("", 3)).toEqual({ conflict: 30 });
    });
  });
});

describe("limiter slots", () => {
  it("a slot whose give-back was lost comes back when its lease runs out", async () => {
    const scope = "space_lease";
    const limiter = env.LIMITER.getByName(scope) as unknown as { testSetLimits(json: string): Promise<void>; held(type: string): Promise<number> };
    // One at a time; a slot runs out 300 ms after its step's timeout (1 s here), not after the default 15 minutes.
    // A gated step between l0 and l1, so l0's slot is given back, not kept for l1 (a kept slot goes back when the tick
    // ends with no step of its type).
    await limiter.testSetLimits(JSON.stringify({ "test.limited": { concurrent: 1, perMinute: 1000 }, graceMs: 300 }));
    const wire = (from: string, to: string) => ({ from: { node: from, port: "then" }, to: { node: to, port: "run" } });
    const graph = {
      version: "v1",
      nodes: [
        { id: "ev", type: "test.start" },
        { id: "gate", type: "test.slow", values: { value: 0 }, timeout: "30s" },
        { id: "l0", type: "test.limited", values: { value: 1 }, timeout: "1s" },
        { id: "mid", type: "test.slow", values: { value: 0 }, timeout: "30s" },
        { id: "l1", type: "test.limited", values: { value: 2 }, timeout: "1s" },
      ],
      wires: [wire("ev", "gate"), wire("gate", "l0"), wire("l0", "mid"), wire("mid", "l1")],
    } as never;
    const { run } = await start(graph, {}, scope);
    const gate = await until(async () => (await ledger().calls(run)).find((c) => c.step === "gate"), 5000, "the gate step");
    await runObject(run).testDropGiveBacks(1); // l0's slot is never given back
    await ledger().open(gate.key);
    await ledger().open((await until(async () => (await ledger().calls(run)).find((c) => c.step === "mid"), 5000, "the mid step")).key);

    const view = await untilStatus(run, ["done", "failed"], 20_000);
    expect(view.index.status).toBe("done");
    const calls = await ledger().calls(run);
    const at = (step: string) => calls.find((c) => c.step === step)!.at;
    expect(calls.filter((c) => c.step === "l1")).toHaveLength(1);
    // l1 could not start while l0's lost slot was held, and did start once its lease (1 s + 300 ms) ran out.
    expect(at("l1") - at("l0")).toBeGreaterThanOrEqual(1200);
    expect(at("l1") - at("l0")).toBeLessThan(10_000);
  });

  it("two runs waiting for one slot share it: neither keeps it more than 50 steps or 1 s while the other waits", async () => {
    const scope = "space_keep";
    const stub = env.LIMITER.getByName(scope);
    const limiter = stub as unknown as { testSetLimits(json: string | null): Promise<void>; acquire(type: string, now: number, r?: string[], holdMs?: number): Promise<{ ok: boolean; lease?: string }>; release(lease: string): Promise<void> };
    await limiter.testSetLimits(JSON.stringify({ "test.limited": { concurrent: 1 } }));
    // The test holds the one slot until both runs have asked and wait for it, so neither gets a head start.
    const held = await limiter.acquire("test.limited", Date.now(), undefined, 30_000);
    expect(held.ok).toBe(true);
    const n = 200;
    const graph = {
      version: "v1",
      nodes: [
        { id: "ev", type: "test.start" },
        // Both runs wait here until both are started, so their For each steps overlap.
        { id: "gate", type: "test.slow", values: { value: 0 }, timeout: "30s" },
        { id: "each", type: "flow.for_each", values: { items: Array.from({ length: n }, (_, i) => i), concurrency: 1 } },
        { id: "s", type: "test.limited", values: { value: 1 } },
      ],
      wires: [
        { from: { node: "ev", port: "then" }, to: { node: "gate", port: "run" } },
        { from: { node: "gate", port: "then" }, to: { node: "each", port: "run" } },
        { from: { node: "each", port: "each" }, to: { node: "s", port: "run" } },
      ],
    } as never;
    const a = (await start(graph, {}, scope)).run;
    const b = (await start(graph, {}, scope)).run;
    const gates = await Promise.all([a, b].map((run) => until(async () => (await ledger().calls(run)).find((c) => c.step === "gate"), 5000, "the gate step")));
    for (const g of gates) await ledger().open(g.key);
    const waiting = () => runInDurableObject(stub, (_o, state) => state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM waiters WHERE type = 'test.limited'").one().n);
    await until(async () => (await waiting()) === 2, 10_000, "both runs waiting for the slot");
    await limiter.release(held.lease!);
    for (const run of [a, b]) expect((await untilStatus(run, ["done", "failed"], 60_000)).index.status).toBe("done");

    const calls = [...(await ledger().calls(a)), ...(await ledger().calls(b))].filter((c) => c.type === "test.limited").sort((x, y) => x.at - y.at);
    expect(calls.filter((c) => c.run === a)).toHaveLength(n);
    expect(calls.filter((c) => c.run === b)).toHaveLength(n);
    // While both runs had steps left: neither ran more than 50 steps in a row, nor waited more than the cap (1 s) and
    // one retry (1 s) for the other, with a little slack for the steps themselves.
    const last = (run: string) => calls.findLast((c) => c.run === run)!.at;
    const firstB = calls.find((c) => c.run === b)!.at;
    const both = calls.filter((c) => c.at >= firstB && c.at <= Math.min(last(a), last(b)));
    expect(firstB).toBeLessThan(last(a)); // neither waited for the other to finish
    let longest = 0;
    for (let i = 0, k = 0; i < both.length; i++) longest = Math.max(longest, (k = i > 0 && both[i]!.run === both[i - 1]!.run ? k + 1 : 1));
    expect(longest).toBeLessThanOrEqual(50);
    for (const run of [a, b]) {
      const mine = calls.filter((c) => c.run === run && c.at >= firstB && c.at <= Math.min(last(a), last(b)));
      for (let i = 1; i < mine.length; i++) expect(mine[i]!.at - mine[i - 1]!.at).toBeLessThan(2500);
    }
    // Kept slots saved most of the asks: far fewer limiter calls than steps.
    expect((await runObject(a).status()).spent.limiterKept).toBeGreaterThan(n / 2);
    await limiter.testSetLimits(null);
  }, 90_000);

  it("a run keeps its slot past 50 steps while nobody waits, and a run that starts waiting gets in within 2.5 s", async () => {
    const scope = "space_poke";
    const limiter = env.LIMITER.getByName(scope) as unknown as { testSetLimits(json: string | null): Promise<void> };
    await limiter.testSetLimits(JSON.stringify({ "test.limited": { concurrent: 1 } }));
    const each = (n: number) =>
      ({
        version: "v1",
        nodes: [
          { id: "ev", type: "test.start" },
          { id: "each", type: "flow.for_each", values: { items: Array.from({ length: n }, (_, i) => i), concurrency: 1 } },
          // 5 ms a step: slow enough to watch the first run mid-way
          { id: "s", type: "test.limited", values: { value: 1, ms: 5 } },
        ],
        wires: [
          { from: { node: "ev", port: "then" }, to: { node: "each", port: "run" } },
          { from: { node: "each", port: "each" }, to: { node: "s", port: "run" } },
        ],
      }) as never;
    const steps = async (run: string) => (await ledger().calls(run)).filter((c) => c.type === "test.limited");
    const n = 1000;
    const a = (await start(each(n), {}, scope)).run;
    await until(async () => (await steps(a)).length >= 80, 30_000, "80 steps of the first run");
    // alone, past the 50 steps a run keeps a slot while another waits, on the one slot it was given
    expect((await runObject(a).status()).spent.limiterCalls).toBe(1);
    const asked = Date.now();
    const b = (await start(each(1), {}, scope)).run;
    const first = await until(async () => (await steps(b))[0], 10_000, "the second run's step");
    expect(first.at - asked).toBeLessThan(2500);
    expect((await steps(a)).length).toBeLessThan(n); // it got in while the first still ran, not when it ended
    expect((await runObject(a).status()).spent.pokes).toBeGreaterThanOrEqual(1);
    for (const run of [a, b]) expect((await untilStatus(run, ["done", "failed"], 60_000)).index.status).toBe("done");
    await limiter.testSetLimits(null);
  }, 90_000);

  it("a run whose limiter has no limit for the type asks once, then not again (a deploy took the limit away)", async () => {
    // The test Worker counts every type as limited, as a run object from a deploy with LIMITS would; this limiter has none.
    const scope = "space_free";
    // "{}": no limit at all, not even "*" (null would fall back to the test Worker's LIMITS, which has one)
    const limiter = env.LIMITER.getByName(scope) as unknown as { testSetLimits(json: string | null): Promise<void> };
    await limiter.testSetLimits("{}");
    const n = 30;
    const graph = {
      version: "v1",
      nodes: [
        { id: "ev", type: "test.start" },
        { id: "each", type: "flow.for_each", values: { items: Array.from({ length: n }, (_, i) => i), concurrency: 1 } },
        { id: "s", type: "test.limited", values: { value: 1 } },
      ],
      wires: [
        { from: { node: "ev", port: "then" }, to: { node: "each", port: "run" } },
        { from: { node: "each", port: "each" }, to: { node: "s", port: "run" } },
      ],
    } as never;
    const { run } = await start(graph, {}, scope);
    expect((await untilStatus(run, ["done", "failed"], 30_000)).index.status).toBe("done");
    expect((await ledger().calls(run)).filter((c) => c.type === "test.limited")).toHaveLength(n);
    // one ask per type it met (test.start, flow.for_each, test.limited), not one per step
    const spent = (await runObject(run).status()).spent;
    expect(spent.limiterCalls).toBeLessThanOrEqual(3);
    expect(spent.limiterKept).toBe(0); // no slot to keep: it stopped asking, not kept a slot
    await limiter.testSetLimits(null);
  });

  it("a limiter's no-limit answer holds 30 s: after that the run asks again (a limit a newer deploy added takes hold)", async () => {
    const scope = "space_free_30s";
    const limiter = env.LIMITER.getByName(scope) as unknown as { testSetLimits(json: string | null): Promise<void> };
    await limiter.testSetLimits("{}");
    // s1 at 0 s asks; s2 at 10 s doesn't (the answer is 10 s old); s3 at 35 s asks again (35 s old)
    const graph = {
      version: "v1",
      nodes: [
        { id: "ev", type: "test.start" },
        { id: "s1", type: "test.limited", values: { value: 1 } },
        { id: "w1", type: "flow.wait", values: { duration: "10s" } },
        { id: "s2", type: "test.limited", values: { value: 2 } },
        { id: "w2", type: "flow.wait", values: { duration: "25s" } },
        { id: "s3", type: "test.limited", values: { value: 3 } },
      ],
      wires: [["ev", "s1"], ["s1", "w1"], ["w1", "s2"], ["s2", "w2"], ["w2", "s3"]].map(([from, to]) => ({ from: { node: from, port: "then" }, to: { node: to, port: "run" } })),
    } as never;
    const run = `run_${"0".repeat(22)}9901` as RunId;
    const ro = runObject(run);
    const T0 = 1_000_000;
    await ro.testUseClock(T0);
    const calls = async () => (await ro.status()).spent.limiterCalls;
    const parkedAt = async (step: string) => until(async () => ((await engine.getRun(run)) as RunView | undefined)?.steps.find((s) => s.step === step && s.status === "waiting"), 10_000, `${step} waiting`);
    await ro.start(run, { scope, workflow: "wf", graph, input: {} });

    await parkedAt("w1");
    const first = await calls();
    expect(first).toBeGreaterThanOrEqual(1);
    await ro.testSetNow(T0 + 10_000);
    await ro.testAlarm();
    await parkedAt("w2");
    expect(await calls()).toBe(first); // s2, 10 s on: still free

    await ro.testSetNow(T0 + 35_000);
    await ro.testAlarm();
    expect((await untilStatus(run, ["done", "failed"], 10_000)).index.status).toBe("done");
    expect(await calls()).toBe(first + 1); // s3, 35 s on: asked again
    expect((await ledger().calls(run)).filter((c) => c.type === "test.limited")).toHaveLength(3);
    await limiter.testSetLimits(null);
  });
});

describe("the Engine's slot for a run's first step", () => {
  const limiterOf = (scope: string) => env.LIMITER.getByName(scope) as unknown as Remote<LimiterObject>;
  const wire = (from: string, to: string) => ({ from: { node: from, port: "then" }, to: { node: to, port: "run" } });
  /** ev -> a (echo) -> b (echo): two steps of one type */
  const twoEchoes = {
    version: "v1",
    nodes: [
      { id: "ev", type: "test.start" },
      { id: "a", type: "test.echo", values: { value: 1 } },
      { id: "b", type: "test.echo", values: { value: 2 } },
    ],
    wires: [wire("ev", "a"), wire("a", "b")],
  } as Graph;
  /** ev -> gate (blocks until the test opens it) */
  const gated = {
    version: "v1",
    nodes: [
      { id: "ev", type: "test.start" },
      { id: "gate", type: "test.slow", values: { value: 0 }, timeout: "30s" },
    ],
    wires: [wire("ev", "gate")],
  } as Graph;
  const gateOf = (run: string) => until(async () => (await ledger().calls(run)).find((c) => c.step === "gate"), 5000, "the gate step");
  /** A run id the next start with this key gets, so a test can reach its object before the Engine starts it. */
  const claim = async (scope: string, key: string) => {
    const run = newRunId();
    await (env.INDEX.getByName(scope) as unknown as Remote<IndexObject>).claimStartKey(key, run);
    return run;
  };

  it("serves step 1, and step 2 on it too where the type is counted only by concurrent slots", async () => {
    const scope = "space_grant_kept";
    const limiter = limiterOf(scope);
    await limiter.testSetLimits(JSON.stringify({ "*": { concurrent: 20 } }));
    const { run } = await start(twoEchoes, {}, scope);
    expect((await untilStatus(run, ["done", "failed"])).index.status).toBe("done");
    const spent = await until(async () => {
      const s = (await runObject(run).status()).spent;
      return s.limiterCalls >= 3 ? s : undefined;
    }, 5000, "the slot given back");
    expect(spent.limiterGranted).toBe(1);
    expect(spent.limiterKept).toBe(1); // b on a's slot
    // the Engine's ask, the run object's extend, and the give-back at the end: no acquire of the run's own
    expect(spent.limiterCalls).toBe(3);
    await until(async () => (await limiter.held("test.echo")) === 0, 5000, "no slot held");
    await limiter.testSetLimits(null);
  });

  it("where every step is counted per minute, step 2 starts on step 1's slot too, and the window counts both exactly", async () => {
    const scope = "space_grant_minute";
    const limiter = limiterOf(scope);
    await limiter.testSetLimits(JSON.stringify({ "*": { concurrent: 20, perMinute: 3 } }));
    const { run } = await start(twoEchoes, {}, scope);
    expect((await untilStatus(run, ["done", "failed"])).index.status).toBe("done");
    const spent = await until(async () => {
      const s = (await runObject(run).status()).spent;
      return s.limiterCalls >= 3 ? s : undefined;
    }, 5000, "the slot given back");
    expect(spent.limiterGranted).toBe(1);
    expect(spent.limiterKept).toBe(1); // b on a's slot, on one of the 2 starts the grant carried (3 a minute, less a's)
    // the Engine's ask, the extend, and the give-back: no acquire of the run's own
    expect(spent.limiterCalls).toBe(3);
    await until(async () => (await limiter.held("test.echo")) === 0, 5000, "no slot held");
    // a's and b's starts are in the window, the unused one isn't: one more fits this minute, then none
    expect((await limiter.acquire("test.echo", Date.now())).ok).toBe(true);
    expect((await limiter.acquire("test.echo", Date.now())).ok).toBe(false);
    await limiter.testSetLimits(null);
  });

  it("holds the slot for step 1's hold time once extended; with the extend lost it runs out after the grace, under the running step", async () => {
    const graceMs = 300;
    const limits = JSON.stringify({ "test.slow": { concurrent: 1 }, graceMs });
    const kept = "space_grant_extended";
    const lost = "space_grant_lost";
    for (const scope of [kept, lost]) await limiterOf(scope).testSetLimits(limits);
    const a = (await start(gated, {}, kept)).run;
    const b = await claim(lost, "lost-extend");
    await runObject(b).testDropExtends(1);
    expect((await start(gated, {}, lost, { startKey: "lost-extend" })).run).toBe(b);
    const gates = [await gateOf(a), await gateOf(b)];
    for (const run of [a, b]) expect((await runObject(run).status()).spent.limiterGranted).toBe(1);
    await sleep(graceMs + 700);
    // both gates still closed: step 1 runs in each
    expect(await limiterOf(kept).held("test.slow")).toBe(1);
    expect(await limiterOf(lost).held("test.slow")).toBe(0);
    // the cost of a lost extend: one more step of the type gets in beside the limit of 1, once
    const extra = (await start(gated, {}, lost)).run;
    gates.push(await gateOf(extra));
    for (const g of gates) await ledger().open(g.key);
    for (const run of [a, b, extra]) expect((await untilStatus(run, ["done", "failed"])).index.status).toBe("done");
    for (const scope of [kept, lost]) await limiterOf(scope).testSetLimits(null);
  });

  it("a refused ask hands nothing over: the run asks itself, and waits as before", async () => {
    const scope = "space_grant_refused";
    const limiter = limiterOf(scope);
    await limiter.testSetLimits(JSON.stringify({ "test.slow": { concurrent: 1 } }));
    const held = await limiter.acquire("test.slow", Date.now(), undefined, 30_000);
    if (!held.ok) throw new Error("refused");
    const { run } = await start(gated, {}, scope);
    await sleep(300);
    expect(await ledger().calls(run)).toHaveLength(0);
    await limiter.release(held.lease);
    await ledger().open((await until(async () => (await ledger().calls(run)).find((c) => c.step === "gate"), 5000, "the gate step")).key);
    expect((await untilStatus(run, ["done", "failed"])).index.status).toBe("done");
    expect((await runObject(run).status()).spent.limiterGranted).toBe(0);
    await limiter.testSetLimits(null);
  });

  it("a slot the run doesn't use goes back at once: a start key's existing run, or a first step of another type", async () => {
    const scope = "space_grant_unused";
    const limiter = limiterOf(scope);
    await limiter.testSetLimits(JSON.stringify({ "test.slow": { concurrent: 5 }, "test.limited": { concurrent: 5 } }));
    const first = await start(gated, {}, scope, { startKey: "once" });
    const gate = await gateOf(first.run);
    expect(await limiter.held("test.slow")).toBe(1);
    // the same key again: the Engine asks before it knows, and the run that was there gives the slot back
    const again = await start(gated, {}, scope, { startKey: "once" });
    expect(again).toEqual({ run: first.run, existing: true });
    await until(async () => (await limiter.held("test.slow")) === 1, 5000, "the second slot given back"); // its grace is 30 s
    await ledger().open(gate.key);
    expect((await untilStatus(first.run, ["done", "failed"])).index.status).toBe("done");

    // handed a slot for a type its first step isn't (the Engine's guess was wrong): given back, step 1 asks for its own
    const run = newRunId();
    const grant = await limiter.acquire("test.limited", Date.now(), undefined, 0, run);
    if (!grant.ok) throw new Error("refused");
    await runObject(run).start(run, startRequest({ scope, graph: twoEchoes, input: {}, workflow: "wf" }), { type: "test.limited", lease: grant.lease });
    expect((await untilStatus(run, ["done", "failed"])).index.status).toBe("done");
    await until(async () => (await limiter.held("test.limited")) === 0, 5000, "the wrong type's slot given back");
    expect((await runObject(run).status()).spent.limiterGranted).toBe(0);
    await limiter.testSetLimits(null);
  });

  it("no limit for the first step's type: the Engine makes no limiter call", async () => {
    let calls = 0;
    const counting = { getByName: (name: string) => (calls++, env.LIMITER.getByName(name)) };
    const engineWith = (LIMITS: string) => new Engine(createExecutionContext(), { ...env, LIMITS, LIMITER: counting } as never);
    const scope = "space_grant_none";
    const { run } = await engineWith(JSON.stringify({ "test.limited": { concurrent: 1 } })).start({ scope, graph: twoEchoes, input: {}, workflow: "wf" });
    expect(calls).toBe(0);
    expect((await untilStatus(run, ["done", "failed"])).index.status).toBe("done");
    // the same Engine with a limit on it asks once
    const limited = await engineWith(JSON.stringify({ "test.echo": { concurrent: 1 } })).start({ scope, graph: twoEchoes, input: {}, workflow: "wf" });
    expect(calls).toBe(1);
    expect((await untilStatus(limited.run, ["done", "failed"])).index.status).toBe("done");
  });

  it("finds the first step's type only where the graph says it without node types", () => {
    const limits = parseLimits(JSON.stringify({ "*": { concurrent: 20 } }));
    expect(firstStepType(twoEchoes, limits)).toBe("test.echo");
    expect(firstStepType(chain, limits)).toBe("test.echo"); // a data wire from the event to the same node
    const value = { ...gated, nodes: [...gated.nodes, { id: "v", type: "test.value" }], wires: [...gated.wires, { from: { node: "v", port: "out" }, to: { node: "gate", port: "value" } }] } as Graph;
    expect(firstStepType(value, limits)).toBe("test.slow"); // a value node into the first step
    const two = { ...gated, nodes: [...gated.nodes, { id: "c", type: "test.echo" }], wires: [...gated.wires, wire("ev", "c")] } as Graph;
    expect(firstStepType(two, limits)).toBeUndefined(); // two first steps
    const each = { version: "v1", nodes: [{ id: "ev", type: "test.start" }, { id: "each", type: "flow.for_each" }, { id: "s", type: "test.echo" }], wires: [wire("ev", "each"), { from: { node: "each", port: "each" }, to: { node: "s", port: "run" } }] } as Graph;
    expect(firstStepType(each, limits)).toBeUndefined(); // a flow node first
    expect(firstStepType(twoEchoes, parseLimits(JSON.stringify({ "test.slow": { concurrent: 1 } })))).toBeUndefined(); // no limit
  });
});
