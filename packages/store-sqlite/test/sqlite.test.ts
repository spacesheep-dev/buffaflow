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
});
