import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ConflictError } from "@graph-engine/core";
import { runId, sampleEntries, sleep, waitFor } from "@graph-engine/conformance";
import { openSqlite } from "../src/index.ts";

const dir = mkdtempSync(join(tmpdir(), "ge-sqlite-x-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const file = () => join(dir, `x${++n}.sqlite`);

describe("sqlite store", () => {
  it("writes nothing when one entry of a batch can't be stored", async () => {
    const b = openSqlite(file());
    const run = runId();
    const es = sampleEntries(run, 3);
    (es[2] as { outputs: unknown }).outputs = { n: 10n };
    await expect(b.store.append(run, es, 0)).rejects.toThrow();
    expect(await b.store.lastSeq(run)).toBe(0);
    await b.close();
  });

  it("keeps two connections on one file in step: one append wins each race", async () => {
    const path = file();
    const [a, c] = [openSqlite(path), openSqlite(path)];
    const run = runId();
    let seq = 0;
    for (let round = 0; round < 50; round++) {
      const es = sampleEntries(run, 3).slice(1);
      const got = await Promise.allSettled([a.store.append(run, es, seq), c.store.append(run, es, seq)]);
      const ok = got.filter((g) => g.status === "fulfilled");
      expect(ok).toHaveLength(1);
      const bad = got.find((g) => g.status === "rejected") as PromiseRejectedResult;
      expect(bad.reason).toBeInstanceOf(ConflictError);
      seq += 2;
    }
    expect(await c.store.lastSeq(run)).toBe(100);
    expect((await a.store.read(run)).map((e) => e.seq)).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
    await a.close();
    await c.close();
  });

  it("keeps everything after close and reopen", async () => {
    const path = file();
    const run = runId();
    let b = openSqlite(path);
    await b.store.append(run, sampleEntries(run, 4), 0);
    await b.timer.wakeAt(run, 123);
    await b.close();
    b = openSqlite(path);
    expect(await b.store.lastSeq(run)).toBe(4);
    const woke: string[] = [];
    b.timer.start((r) => void woke.push(r), 10);
    await waitFor(() => woke.includes(run), 2000, "the wake kept across reopen");
    await b.close();
  });

  it("delivers a wake again when its handler fails", async () => {
    const b = openSqlite(file(), { redeliverMs: 50 });
    const run = runId();
    let calls = 0;
    b.timer.start(async () => {
      calls++;
      if (calls === 1) throw new Error("engine down");
    }, 10);
    await b.timer.wakeAt(run, Date.now());
    await waitFor(() => calls >= 2, 2000, "the second delivery");
    await sleep(150);
    expect(calls).toBe(2);
    await b.close();
  });

  it("delivers a wake once to two processes polling the same file", async () => {
    const path = file();
    const [a, c] = [openSqlite(path), openSqlite(path)];
    const woke: string[] = [];
    a.timer.start((r) => void woke.push(r), 5);
    c.timer.start((r) => void woke.push(r), 5);
    const runs = Array.from({ length: 40 }, () => runId());
    for (const r of runs) await a.timer.wakeAt(r, Date.now() + 20);
    await waitFor(() => runs.every((r) => woke.includes(r)), 3000, "every wake");
    await sleep(100);
    expect(woke).toHaveLength(40);
    await a.close();
    await c.close();
  });

  it("runs in durability full and in :memory:", async () => {
    for (const b of [openSqlite(file(), { durability: "full" }), openSqlite(":memory:")]) {
      const run = runId();
      expect(await b.store.append(run, sampleEntries(run, 3), 0)).toBe(3);
      await b.close();
    }
  });

  const row = (run: string, steps: number, status: "running" | "done" = "running") => ({
    run, scope: "s", workflow: "w", graphVersion: "1", status, startedAt: 1, updatedAt: 1 + steps, steps,
  });
  const tick = () => new Promise<void>((r) => setImmediate(r));

  it("group commit: an index row is read back at once, and written by the next append or the end of the tick", async () => {
    const path = file();
    const [a, c] = [openSqlite(path), openSqlite(path)];
    const run = runId();
    await a.store.putIndex(row(run, 1));
    expect((await a.store.getIndex(run))?.steps).toBe(1);
    expect((await a.store.listRuns({ scope: "s" })).runs.map((r) => r.steps)).toEqual([1]); // a list writes them first
    await a.store.putIndex(row(run, 2));
    expect(await c.store.getIndex(run)).toMatchObject({ steps: 1 }); // the other connection: not yet
    await a.store.append(run, sampleEntries(run, 2), 0);
    expect(await c.store.getIndex(run)).toMatchObject({ steps: 2 }); // rode in the append's transaction
    await a.store.putIndex(row(run, 3));
    await a.store.putIndex(row(run, 4, "done")); // an indexed column changes: the full write
    await tick();
    expect(await c.store.getIndex(run)).toMatchObject({ steps: 4, status: "done" });
    // A losing append still writes the rows that waited.
    await a.store.putIndex(row(run, 5, "done"));
    await expect(a.store.append(run, sampleEntries(run, 3).slice(1), 0)).rejects.toBeInstanceOf(ConflictError);
    expect(await c.store.getIndex(run)).toMatchObject({ steps: 5 });
    expect(await c.store.lastSeq(run)).toBe(2);
    // close writes what is left.
    await a.store.putIndex(row(run, 6, "done"));
    await a.close();
    expect(await c.store.getIndex(run)).toMatchObject({ steps: 6 });
    await c.close();
  });

  it("group commit: a run's lock is kept for the tick, then another connection gets it", async () => {
    const path = file();
    const [a, c] = [openSqlite(path), openSqlite(path)];
    const run = runId();
    const leases = () => (a.db.prepare("SELECT owner FROM leases").all() as { owner: string }[]).map((l) => l.owner);
    const order: string[] = [];
    await a.lock.withRun(run, async () => void order.push("a1"));
    const first = leases();
    expect(first).toHaveLength(1);
    await a.lock.withRun(run, async () => void order.push("a2"));
    expect(leases()).toEqual(first); // the same lease, not taken again
    const other = c.lock.withRun(run, async () => void order.push("c"));
    await a.lock.withRun(run, async () => void order.push("a3"));
    await other; // a gives it back when its tick ends
    expect(order).toEqual(["a1", "a2", "a3", "c"]);
    await tick();
    await tick();
    expect(leases()).toEqual([]);
    // Still one at a time between the two connections.
    let inside = 0;
    let most = 0;
    const work = async () => {
      most = Math.max(most, ++inside);
      await sleep(2);
      inside--;
    };
    await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 ? a : c).lock.withRun(run, work)));
    expect(most).toBe(1);
    await a.close();
    await c.close();
  });

  it("groupCommit false: every index write and lock release is in the file at once", async () => {
    const path = file();
    const [a, c] = [openSqlite(path, { groupCommit: false }), openSqlite(path)];
    const run = runId();
    await a.store.putIndex(row(run, 1));
    expect(await c.store.getIndex(run)).toMatchObject({ steps: 1 });
    await a.lock.withRun(run, async () => {});
    expect(a.db.prepare("SELECT count(*) AS n FROM leases").get()).toEqual({ n: 0 });
    await a.close();
    await c.close();
  });
});
