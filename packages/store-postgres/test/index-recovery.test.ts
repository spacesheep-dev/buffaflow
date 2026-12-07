// A process that dies between an append and its index write: the row is rebuilt from the journal, on open and by
// the sweep of a process that stays up. Runs on PGlite; "dies" here means the store stops answering after the append.
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  FakeClock, cannedHost, countingIds, createEngine, indexRowOf, replay, type Graph, type HostFile, type RunStore,
} from "@graph-engine/core";
import { runId, sampleEntries, waitFor } from "@graph-engine/conformance";
import { openPostgres } from "../src/index.ts";

let db: PGlite;
beforeAll(async () => void (db = await PGlite.create()));
afterAll(async () => void (await db?.close()));
let n = 0;
const schema = () => `r${++n}`;

const g = {
  version: "1",
  nodes: [
    { id: "ev", type: "test.event" }, { id: "a", type: "test.action" }, { id: "w", type: "test.action" },
    { id: "b", type: "test.action" },
  ],
  wires: [
    { from: { node: "ev", port: "then" }, to: { node: "a", port: "run" } },
    { from: { node: "a", port: "then" }, to: { node: "w", port: "run" } },
    { from: { node: "w", port: "then" }, to: { node: "b", port: "run" } },
  ],
} as Graph;
const hostFile: HostFile = { steps: { w: [{ wait: { on: "event", match: { name: "go" }, timeout: "1h" } }] } };
const DEAD = new Error("the process died");

/** Run the graph in schema `s`; the store stops answering right after its `cut`th append. */
async function runTo(s: string, cut: number) {
  const b = await openPostgres(db, { schema: s, sweepMs: 0, listen: false });
  let appends = 0;
  let dead = false;
  const store = new Proxy(b.store, {
    get(target, key) {
      const v = (target as unknown as Record<string | symbol, unknown>)[key];
      if (typeof v !== "function") return v;
      return async (...args: unknown[]) => {
        if (dead) throw DEAD;
        const out = await (v as (...a: unknown[]) => unknown).apply(target, args);
        if (key === "append" && ++appends === cut) {
          dead = true;
          throw DEAD;
        }
        return out;
      };
    },
  }) as RunStore;
  const engine = createEngine({ ...b, store, host: cannedHost(hostFile), clock: new FakeClock(), ids: countingIds() });
  let run = "";
  try {
    ({ run } = await engine.start({ scope: "s", workflow: "wf", graph: g, input: {} }));
    await engine.settled(run);
    await engine.signal(run, { id: "s1", name: "go", payload: {} });
    await engine.settled(run);
  } catch (e) {
    if (e !== DEAD) throw e;
  }
  await b.close();
  return { run, appends, dead };
}

/** Runs whose index row doesn't stand for their whole journal. */
const behind = async (s: string) =>
  (await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ${s}.heads h LEFT JOIN ${s}.runs r ON r.run = h.run WHERE r.seq IS NULL OR r.seq < h.last_seq`,
  )).rows[0]!.n;
const dirty = async (s: string) => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${s}.heads WHERE dirty = 1`)).rows[0]!.n;

describe("postgres: an index row left behind by a crash", () => {
  it("is rebuilt on open, at every append", async () => {
    const whole = await runTo(schema(), Infinity);
    expect(whole.appends).toBeGreaterThan(4);
    const seen = new Set<string>();
    for (let cut = 1; cut <= whole.appends; cut++) {
      const s = schema();
      expect((await runTo(s, cut)).dead).toBe(true);
      const again = await openPostgres(db, { schema: s, sweepMs: 0, listen: false }); // reconciles
      const rows = (await again.store.listRuns({ scope: "s" })).runs;
      expect(rows, `cut ${cut}`).toHaveLength(1);
      const want = indexRowOf(replay(await again.store.read(rows[0]!.run))!);
      expect(rows[0], `cut ${cut}`).toEqual(want);
      expect(await behind(s), `cut ${cut}`).toBe(0);
      expect(await dirty(s), `cut ${cut}`).toBe(0);
      seen.add(want.status);
      await again.close();
    }
    expect([...seen].sort()).toEqual(["done", "running", "waiting"]);
  });

  it("is rebuilt by the sweep of a process that stays up", async () => {
    const s = schema();
    const up = await openPostgres(db, { schema: s, sweepMs: 20, listen: false });
    const { run } = await runTo(s, 3);
    const want = indexRowOf(replay(await up.store.read(run))!);
    let left = -1;
    await waitFor(() => (void behind(s).then((v) => (left = v)), left === 0), 3000, "the sweep");
    expect(await up.store.getIndex(run)).toEqual(want);
    await up.close();
  });

  it("an older row never replaces a newer one, and a sweep cleans a run whose row has caught up", async () => {
    const s = schema();
    const [a, c] = [await openPostgres(db, { schema: s, sweepMs: 0, listen: false }), await openPostgres(db, { schema: s, sweepMs: 0, listen: false })];
    const run = runId();
    const row = (steps: number, status: "running" | "done" = "running") => ({
      run, scope: "s", workflow: "w", graphVersion: "1", status, startedAt: 1, updatedAt: 1 + steps, steps,
    });
    await a.store.append(run, sampleEntries(run, 2), 0);
    expect(await behind(s)).toBe(1);
    await c.store.append(run, sampleEntries(run, 4).slice(2), 2);
    await c.store.putIndex(row(7, "done")); // stands for seq 4
    expect(await behind(s)).toBe(0);
    await a.store.putIndex(row(2)); // a still thinks the journal ends at 2: dropped
    expect(await c.store.getIndex(run)).toMatchObject({ steps: 7, status: "done" });
    expect(await behind(s)).toBe(0);
    expect(await dirty(s)).toBe(1); // dirty until someone looks
    const up = await openPostgres(db, { schema: s, sweepMs: 0, listen: false });
    expect(await dirty(s)).toBe(0);
    expect(await up.store.getIndex(run)).toMatchObject({ steps: 7, status: "done" }); // looked at, not rebuilt
    await up.close();
    await a.close();
    await c.close();
  });
});
