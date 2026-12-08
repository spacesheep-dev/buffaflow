import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { RunIndexRow, RunStatus } from "@buffaflow/core";
import type { Remote } from "../src/env.ts";
import type { IndexObject } from "../src/index-object.ts";
import type { LimiterObject } from "../src/limiter-object.ts";
import { runObject, until } from "./helpers.ts";

const index = (scope: string) => env.INDEX.getByName(scope) as unknown as Remote<IndexObject>;
const limiter = (scope: string) => env.LIMITER.getByName(scope) as unknown as Remote<LimiterObject>;

function row(run: string, startedAt: number, status: RunStatus, workflow = "wf"): RunIndexRow {
  return { run, scope: "s", workflow, graphVersion: "v1", status, startedAt, updatedAt: startedAt, steps: 0 };
}

describe("IndexObject", () => {
  it("keeps the newest rev of each row and drops late ones", async () => {
    const ix = index("rev");
    expect(await ix.putRow(row("run_a", 1, "running"), 2)).toBe(true);
    expect(await ix.putRow(row("run_a", 1, "waiting"), 1)).toBe(false);
    expect((await ix.getRow("run_a"))?.status).toBe("running");
    expect(await ix.putRow(row("run_a", 1, "done"), 3)).toBe(true);
    expect((await ix.getRow("run_a"))?.status).toBe("done");
  });

  it("lists newest first, failed first when asked, and pages with a cursor", async () => {
    const ix = index("list");
    const statuses: RunStatus[] = ["done", "failed", "running", "waiting", "failed", "cancelled", "done"];
    for (let i = 0; i < statuses.length; i++) await ix.putRow(row(`run_${i}`, 100 + i, statuses[i]!, i % 2 ? "a" : "b"), 1);

    const all = await ix.listRuns({});
    expect(all.runs.map((r) => r.run)).toEqual(["run_6", "run_5", "run_4", "run_3", "run_2", "run_1", "run_0"]);

    const ff = await ix.listRuns({ failedFirst: true });
    expect(ff.runs.map((r) => r.run)).toEqual(["run_4", "run_1", "run_6", "run_5", "run_3", "run_2", "run_0"]);

    const pages: string[] = [];
    let cursor: string | undefined;
    do {
      const p = await ix.listRuns({ failedFirst: true, limit: 3, ...(cursor ? { cursor } : {}) });
      pages.push(...p.runs.map((r) => r.run));
      cursor = p.cursor;
    } while (cursor);
    expect(pages).toEqual(ff.runs.map((r) => r.run));

    expect((await ix.listRuns({ status: ["failed", "waiting"] })).runs.map((r) => r.run)).toEqual(["run_4", "run_3", "run_1"]);
    expect((await ix.listRuns({ workflow: "a" })).runs.map((r) => r.run)).toEqual(["run_5", "run_3", "run_1"]);
    expect((await ix.listRuns({ before: 103 })).runs.map((r) => r.run)).toEqual(["run_2", "run_1", "run_0"]);
  });

  it("pages waiting rows written before the waiting columns once each, in order", async () => {
    const stub = env.INDEX.getByName("legacy-waiting");
    const ix = stub as unknown as Remote<IndexObject>;
    // Four waiting rows from before the columns (two with a deadline) and one written since, waiting on a question.
    for (let i = 0; i < 4; i++) await ix.putRow({ ...row(`run_old${i}`, 100 + i, "waiting"), ...(i % 2 ? { deadline: 900 + i } : {}) }, 1);
    await runInDurableObject(stub, (_o, state) => {
      state.storage.sql.exec("UPDATE runs SET waiting_on = NULL, deadline = NULL, updated_at = NULL");
    });
    await ix.putRow({ ...row("run_new", 200, "waiting"), waitingOn: "answer" }, 1);
    // The object opens again on a deploy: as the constructor does then.
    await runInDurableObject(stub, (o, state) => {
      new (o.constructor as new (s: DurableObjectState, e: unknown) => unknown)(state, env);
    });
    const pages: string[] = [];
    let cursor: string | undefined;
    for (let n = 0; n < 10; n++) {
      const p = await ix.listRuns({ order: "waiting", limit: 2, ...(cursor ? { cursor } : {}) });
      pages.push(...p.runs.map((r) => r.run));
      cursor = p.cursor;
      if (!cursor) break;
    }
    // A row that doesn't say what it waits on comes last; among those, the soonest deadline, then the longest wait.
    expect(pages).toEqual(["run_new", "run_old1", "run_old3", "run_old0", "run_old2"]);
  });

  it("gives a start key to the first run that claims it", async () => {
    const ix = index("keys");
    expect(await ix.claimStartKey("pr-1", "run_x")).toBe("run_x");
    expect(await ix.claimStartKey("pr-1", "run_y")).toBe("run_x");
    expect(await ix.claimStartKey("pr-2", "run_y")).toBe("run_y");
  });

  it("keeps shared state per workflow", async () => {
    const ix = index("state");
    await ix.setSharedState("wf", "count", 1);
    await ix.setSharedState("wf", "count", 2);
    await ix.setSharedState("other", "count", 9);
    expect(await ix.getSharedState("wf")).toEqual({ count: 2 });
  });
});

describe("LimiterObject", () => {
  it("holds a type to its concurrent limit until a slot is released", async () => {
    const l = limiter("lim");
    const a = await l.acquire("test.limited");
    expect(a.ok).toBe(true);
    const b = await l.acquire("test.limited");
    expect(b.ok).toBe(false);
    if (!b.ok) expect(b.retryAt).toBeGreaterThan(Date.now() - 1);
    if (a.ok) await l.release(a.lease);
    expect((await l.acquire("test.limited")).ok).toBe(true);
  });

  it("a per-minute slot carries starts for the run's next steps, counted at once; the give-back says which were used", async () => {
    const stub = env.LIMITER.getByName("lim_minute_kept");
    const l = stub as unknown as Remote<LimiterObject>;
    await l.testSetLimits(JSON.stringify({ t: { perMinute: 9 }, graceMs: 300 }));
    /** The window's starts, oldest first, reserved ones as "r@<at>". */
    const window = () => runInDurableObject(stub, (_o, state) =>
      state.storage.sql.exec<{ at: number; lease: string | null }>("SELECT at, lease FROM starts WHERE type = 't' ORDER BY at, lease").toArray().map((r) => (r.lease ? `r@${r.at}` : r.at)),
    );
    const t0 = 1_000_000;
    // 9 a minute: a's own start, and half the 8 left reserved for its next steps, each from keepUntil
    const a = await l.acquire("t", t0);
    expect(a).toMatchObject({ ok: true, keepUntil: t0 + 300, starts: 4 });
    if (!a.ok) throw new Error("refused");
    expect(await window()).toEqual([t0, ...Array(4).fill(`r@${t0 + 300}`)]);
    // the run used 2: they count from when they began, the other 2 are free again
    await l.release({ lease: a.lease, startedAt: [t0 + 10, t0 + 20] });
    expect(await window()).toEqual([t0, t0 + 10, t0 + 20]);
    // a bare lease (a run object from before) leaves its reserved starts counted, from keepUntil
    const c = await l.acquire("t", t0 + 30);
    expect(c).toMatchObject({ ok: true, starts: 2 });
    if (!c.ok) throw new Error("refused");
    await l.release(c.lease);
    expect(await window()).toEqual([t0, t0 + 10, t0 + 20, t0 + 30, `r@${t0 + 330}`, `r@${t0 + 330}`]);
    // never more than 9 in the window: 1 reserved, then none, then refused, retrying in a second while starts are reserved
    expect(await l.acquire("t", t0 + 40)).toMatchObject({ ok: true, starts: 1 });
    expect(await l.acquire("t", t0 + 50)).toMatchObject({ ok: true, starts: 0 });
    expect(await l.acquire("t", t0 + 60)).toEqual({ ok: false, retryAt: t0 + 1060 });
    expect(await window()).toHaveLength(9);
    // acquireMany gives each slot its own
    await l.testSetLimits(JSON.stringify({ t: { perMinute: 9 }, graceMs: 300 }));
    expect(await l.acquireMany("t", t0, undefined, undefined, 3)).toMatchObject({ granted: 3, starts: [4, 1, 0] });
    await l.testSetLimits(null);
  });

  it("the default limits: 10 starts a run holds and doesn't use keep 10 from another run until its give-back, and no longer", async () => {
    const stub = env.LIMITER.getByName("lim_minute_cost");
    const l = stub as unknown as Remote<LimiterObject>;
    const defaults = JSON.stringify({ "*": { concurrent: 20, perMinute: 300 } }); // wrangler.toml's LIMITS
    /** Run B: one-step slots, each given back as soon as its step has begun, until the limiter says no. */
    const takeAll = async (from: number) => {
      let got = 0;
      for (;;) {
        const b = await l.acquire("t", from + got, undefined, undefined, "run_b");
        if (!b.ok) return { got, retryAt: b.retryAt, at: from + got };
        await l.release({ lease: b.lease, startedAt: [] });
        got++;
      }
    };
    const t0 = 1_000_000;
    await l.testSetLimits(defaults);
    // A's grant: its own start and 10 reserved for its next steps, counted from keepUntil (t0 + 30 s)
    const a = await l.acquire("t", t0, undefined, undefined, "run_a");
    expect(a).toMatchObject({ ok: true, keepUntil: t0 + 30_000, starts: 10 });
    if (!a.ok) throw new Error("refused");
    // while A's step runs, B gets 289 of the minute's 300, then is told to look again in a second
    const before = await takeAll(t0 + 1);
    expect(before).toEqual({ got: 289, retryAt: before.at + 1000, at: t0 + 290 });
    // A's step ends at t0 + 20 s and it gives the slot back, none of the 10 used: B's next look gets all 10
    await l.release({ lease: a.lease, startedAt: [] });
    const after = await takeAll(t0 + 20_000);
    expect(after.got).toBe(10);
    // then the minute is full: no starts reserved, so the next room is when A's own start leaves the window
    expect(after.retryAt).toBe(t0 + 60_000);

    // A give-back that's lost: the 10 stay counted from keepUntil (t0 + 30 s) until a minute after it, t0 + 90 s
    await l.testSetLimits(defaults);
    expect(await l.acquire("t", t0, undefined, undefined, "run_c")).toMatchObject({ ok: true, starts: 10 });
    const lost = await takeAll(t0 + 60_001); // C's own start has left the window, its 10 haven't
    expect(lost).toEqual({ got: 290, retryAt: lost.at + 1000, at: t0 + 60_291 });
    expect((await takeAll(t0 + 89_999)).got).toBe(0);
    expect((await takeAll(t0 + 90_000)).got).toBe(10);
    await l.testSetLimits(null);
  });

  it("extend gives a slot taken without a hold time (the Engine's grant) its hold time; one that ran out stays gone", async () => {
    const l = limiter("lim_extend");
    await l.testSetLimits(JSON.stringify({ t: { concurrent: 1 }, graceMs: 300 }));
    const t0 = 1_000_000;
    // holdMs 0: the slot lasts the grace alone, so at t0 + 1 s it has run out and the next ask gets in
    const a = await l.acquire("t", t0, undefined, 0, "run_a");
    expect((await l.acquire("t", t0 + 1000)).ok).toBe(true);
    // extended at once to a 10 s hold: still held at t0 + 1 s, gone at t0 + 10.3 s
    await l.testSetLimits(JSON.stringify({ t: { concurrent: 1 }, graceMs: 300 }));
    const b = await l.acquire("t", t0, undefined, 0, "run_b");
    if (!b.ok) throw new Error("refused");
    expect(await l.extend(b.lease, t0, 10_000)).toBe(true);
    expect((await l.acquire("t", t0 + 1000)).ok).toBe(false);
    expect((await l.acquire("t", t0 + 10_300)).ok).toBe(true);
    // too late: the lease ran out before the extend came, and isn't brought back
    await l.testSetLimits(JSON.stringify({ t: { concurrent: 1 }, graceMs: 300 }));
    const c = await l.acquire("t", t0, undefined, 0, "run_c");
    if (!c.ok) throw new Error("refused");
    expect(await l.extend(c.lease, t0 + 500, 10_000)).toBe(false);
    expect(a.ok).toBe(true);
    await l.testSetLimits(null);
  });

  it("keeps scopes apart", async () => {
    expect((await limiter("one").acquire("test.limited")).ok).toBe(true);
    expect((await limiter("two").acquire("test.limited")).ok).toBe(true);
  });

  it("looks a type up by own key: a type called constructor has the \"*\" limit, and one called __proto__ its own", async () => {
    const l = limiter("own");
    await l.testSetLimits('{"*": {"concurrent": 1}, "__proto__": {"concurrent": 2}}');
    expect((await l.acquire("constructor")).ok).toBe(true);
    expect((await l.acquire("constructor")).ok).toBe(false);
    for (const ok of [true, true, false]) expect((await l.acquire("__proto__")).ok).toBe(ok);
    await l.testSetLimits(null);
  });

  it("acquireMany is acquires in a row that stop at the first refusal: 2 of 5 given, the same retryAt", async () => {
    const limits = '{"*": {"concurrent": 2, "perMinute": 100}, "t.minute": {"perMinute": 3}}';
    const now = 1_765_190_000_000;
    const one = limiter("many-one");
    const many = limiter("many-batch");
    for (const l of [one, many]) await l.testSetLimits(limits);
    const seq: Awaited<ReturnType<typeof one.acquire>>[] = [];
    for (let i = 0; i < 5; i++) seq.push(await one.acquire("t.slots", now, undefined, 5000));
    const firstNo = seq.findIndex((a) => !a.ok);
    const got = await many.acquireMany("t.slots", now, undefined, 5000, 5);
    expect(firstNo).toBe(2);
    expect(got.granted).toBe(2);
    expect(got.leases).toHaveLength(2);
    expect(got.retryAt).toBe((seq[firstNo] as { retryAt: number }).retryAt);
    // Given back first, once: both slots free again, so all 2 asked are given.
    const again = await many.acquireMany("t.slots", now, got.leases, 5000, 2);
    expect([again.granted, again.retryAt]).toEqual([2, undefined]);
    // The per-minute window: 3 a minute, the first slot's reserved start (for its next step) the 2nd's place, so the
    // 3rd is refused, retrying in a second while a start is reserved, as one at a time.
    const m = await many.acquireMany("t.minute", now, undefined, undefined, 4);
    expect(m.granted).toBe(2);
    const ones: Awaited<ReturnType<typeof one.acquire>>[] = [];
    for (let i = 0; i < 4; i++) ones.push(await one.acquire("t.minute", now));
    expect(ones.map((a) => a.ok)).toEqual([true, true, false, false]);
    expect(m.retryAt).toBe(now + 1000);
    expect((ones[2] as { retryAt: number }).retryAt).toBe(now + 1000);
    for (const l of [one, many]) await l.testSetLimits(null);
  });

  it("writes a start only for a type with a per-minute limit", async () => {
    const stub = env.LIMITER.getByName("starts");
    const l = stub as unknown as Remote<LimiterObject>;
    await l.testSetLimits('{"*": {"concurrent": 100}, "t.minute": {"concurrent": 100, "perMinute": 50}}');
    const now = 1_765_190_000_000;
    expect((await l.acquireMany("t.slots", now, undefined, 5000, 5)).granted).toBe(5);
    expect((await l.acquireMany("t.minute", now, undefined, 5000, 3)).granted).toBe(3);
    const starts = await runInDurableObject(stub, (_o, state) =>
      state.storage.sql.exec<{ type: string; n: number }>("SELECT type, count(*) AS n FROM starts WHERE lease IS NULL GROUP BY type").toArray(),
    );
    expect(starts).toEqual([{ type: "t.minute", n: 3 }]);
    await l.testSetLimits(null);
  });

  it("asks the run holding a type's slot for it back when another run waits, at most once every 2 s however many wait", async () => {
    const l = limiter("poke");
    await l.testSetLimits('{"t.poke": {"concurrent": 1}}');
    const now = 1_765_190_000_000;
    const holder = `run_poke_${Date.now()}`;
    const pokes = async () => (await runObject(holder).status()).spent.pokes;
    expect((await l.acquire("t.poke", now, undefined, 5000, holder)).ok).toBe(true);
    expect((await l.acquire("t.poke", now, undefined, 5000, "run_waiter")).ok).toBe(false);
    await until(async () => (await pokes()) === 1, 5000, "the poke");
    // within the 2 s: the same waiter again, and another one, poke no more; nor does the holder asking for a second slot
    for (const who of ["run_waiter", "run_other", holder]) expect((await l.acquire("t.poke", now + 1000, undefined, 5000, who)).ok).toBe(false);
    // 2 s on: the next refusal pokes again
    expect((await l.acquire("t.poke", now + 2000, undefined, 5000, "run_waiter")).ok).toBe(false);
    await until(async () => (await pokes()) === 2, 5000, "the second poke");
    await new Promise((r) => setTimeout(r, 200));
    expect(await pokes()).toBe(2);
    await l.testSetLimits(null);
  });
});
