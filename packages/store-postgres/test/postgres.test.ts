import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConflictError } from "@graph-engine/core";
import { lockHolderFromChild, runConformance, runId, sampleEntries, sleep, waitFor } from "@graph-engine/conformance";
import { fromPool, openPostgres } from "../src/index.ts";

let db: PGlite;
beforeAll(async () => void (db = await PGlite.create()));
afterAll(async () => void (await db?.close()));
let n = 0;
const schema = () => `x${++n}`;

describe("postgres store", () => {
  it("writes nothing when one entry of a batch can't be stored", async () => {
    const b = await openPostgres(db, { schema: schema() });
    const run = runId();
    const es = sampleEntries(run, 3);
    (es[2] as { outputs: unknown }).outputs = { n: 10n };
    await expect(b.store.append(run, es, 0)).rejects.toThrow();
    expect(await b.store.lastSeq(run)).toBe(0);
    expect(await b.store.read(run)).toEqual([]);
    await b.close();
  });

  it("keeps two backends on one schema in step: one append wins each race", async () => {
    const s = schema();
    const [a, c] = [await openPostgres(db, { schema: s }), await openPostgres(db, { schema: s })];
    const run = runId();
    let seq = 0;
    for (let round = 0; round < 30; round++) {
      const es = sampleEntries(run, 3).slice(1);
      const got = await Promise.allSettled([a.store.append(run, es, seq), c.store.append(run, es, seq)]);
      expect(got.filter((g) => g.status === "fulfilled")).toHaveLength(1);
      expect((got.find((g) => g.status === "rejected") as PromiseRejectedResult).reason).toBeInstanceOf(ConflictError);
      seq += 2;
    }
    expect((await a.store.read(run)).map((e) => e.seq)).toEqual(Array.from({ length: 60 }, (_, i) => i + 1));
    await a.close();
    await c.close();
  });

  it("delivers a wake once to two timers on one schema, and again when its handler fails", async () => {
    const s = schema();
    const [a, c] = [await openPostgres(db, { schema: s, redeliverMs: 50 }), await openPostgres(db, { schema: s, redeliverMs: 50 })];
    const woke: string[] = [];
    let failOnce = true;
    const handler = (r: string) => {
      woke.push(r);
      if (failOnce && r === "run_fail") {
        failOnce = false;
        throw new Error("engine down");
      }
    };
    a.timer.start(handler, 5);
    c.timer.start(handler, 5);
    const runs = Array.from({ length: 30 }, () => runId());
    for (const r of runs) await a.timer.wakeAt(r, Date.now() + 20);
    await waitFor(() => runs.every((r) => woke.includes(r)), 3000, "every wake");
    await sleep(100);
    expect(woke).toHaveLength(30);
    woke.length = 0;
    // whichever timer claims it, a failed handler means it comes again
    await c.timer.wakeAt("run_fail", Date.now());
    await waitFor(() => woke.filter((r) => r === "run_fail").length >= 1, 3000, "the first delivery");
    await sleep(300);
    await waitFor(() => woke.filter((r) => r === "run_fail").length >= 2, 3000, "the second delivery");
    await sleep(200);
    expect(woke.filter((r) => r === "run_fail")).toHaveLength(2);
    await a.close();
    await c.close();
  });

  it("hears a wake set by another backend through NOTIFY, before its next poll", async () => {
    const s = schema();
    const [a, c] = [await openPostgres(db, { schema: s }), await openPostgres(db, { schema: s })];
    const woke: string[] = [];
    a.timer.start((r) => void woke.push(r), 60_000); // polls once a minute: only NOTIFY can make it quick
    await sleep(50);
    const run = runId();
    const t0 = Date.now();
    await c.timer.wakeAt(run, Date.now() + 30);
    await waitFor(() => woke.includes(run), 2000, "the notified wake");
    expect(Date.now() - t0).toBeLessThan(1000);
    await a.close();
    await c.close();
  });

  it("refuses a bad schema name", async () => {
    await expect(openPostgres(db, { schema: "x; DROP TABLE y" })).rejects.toThrow("bad schema");
  });
});

// A real Postgres, when one is given: GE_PG_URL=postgres://… pnpm test
const url = process.env.GE_PG_URL;
if (url) {
  const pool = new pg.Pool({ connectionString: url, max: 20 });
  afterAll(() => pool.end());
  let m = 0;
  const schemas = new Map<object, string>();
  runConformance({
    name: "postgres (real server)",
    async open(ctx) {
      const s = `ge_test_${process.pid}_${++m}`;
      schemas.set(ctx, s);
      const b = await openPostgres(fromPool(pool), { schema: s, clock: ctx.clock, limits: ctx.limits, leaseMs: ctx.leaseMs });
      b.timer.start(ctx.onWake, 20);
      return {
        ...b,
        async close() {
          await b.close();
          await pool.query(`DROP SCHEMA ${s} CASCADE`);
        },
      };
    },
    spawnLockHolder(ctx, run, holdMs) {
      const script = fileURLToPath(new URL("./lock-holder-url.ts", import.meta.url));
      const child = spawn(process.execPath, [script, url, schemas.get(ctx)!, run, String(holdMs), String(ctx.leaseMs)], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      return lockHolderFromChild(child);
    },
  });
}
