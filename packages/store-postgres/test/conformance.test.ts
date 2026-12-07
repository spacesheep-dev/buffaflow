import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { afterAll, beforeAll } from "vitest";
import { lockHolderFromChild, runConformance, type OpenContext } from "@graph-engine/conformance";
import pg from "pg";
import { fromPool, openPostgres } from "../src/index.ts";

// One in-process Postgres for the file, a fresh schema per test, and a socket so a child process can reach it.
const dir = mkdtempSync(join(tmpdir(), "ge-pg-"));
let db: PGlite;
let server: PGLiteSocketServer;
let pool: pg.Pool;
beforeAll(async () => {
  db = await PGlite.create();
  server = new PGLiteSocketServer({ db, path: join(dir, ".s.PGSQL.5432"), maxConnections: 50 });
  await server.start();
  pool = new pg.Pool({ host: dir, port: 5432, user: "postgres", database: "postgres", max: 1 });
});
afterAll(async () => {
  await pool?.end();
  await server?.stop();
  await db?.close();
  rmSync(dir, { recursive: true, force: true });
});
const schemas = new WeakMap<OpenContext, string>();
let n = 0;

const spawnLockHolder = (ctx: OpenContext, run: string, holdMs: number) => {
  const script = fileURLToPath(new URL("./lock-holder.ts", import.meta.url));
  const child = spawn(process.execPath, [script, dir, schemas.get(ctx)!, run, String(holdMs), String(ctx.leaseMs)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  return lockHolderFromChild(child);
};

runConformance({
  name: "postgres (pglite)",
  async open(ctx) {
    const schema = `t${++n}`;
    schemas.set(ctx, schema);
    const b = await openPostgres(db, { schema, clock: ctx.clock, limits: ctx.limits, leaseMs: ctx.leaseMs });
    b.timer.start(ctx.onWake, 20);
    return b;
  },
  spawnLockHolder,
});

runConformance({
  name: "postgres (node-postgres Pool)",
  async open(ctx) {
    const schema = `p${++n}`;
    schemas.set(ctx, schema);
    // One connection, no LISTEN (it would hold that connection): see inline-driver.ts for why.
    const b = await openPostgres(fromPool(pool), { schema, clock: ctx.clock, limits: ctx.limits, leaseMs: ctx.leaseMs, listen: false });
    b.timer.start(ctx.onWake, 20);
    return b;
  },
});
