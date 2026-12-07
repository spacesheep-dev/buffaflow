// A second process for the cross-process lock tests, talking to the parent's PGlite through pglite-socket:
// node lock-holder.ts <socket dir> <schema> <run> <holdMs> <leaseMs>
import pg from "pg";
import { holdLock } from "@graph-engine/conformance";
import { openPostgres } from "../src/index.ts";
import { inlineDriver } from "./inline-driver.ts";

const [host, schema, run, holdMs, leaseMs] = process.argv.slice(2);
const pool = new pg.Pool({ host, port: 5432, user: "postgres", database: "postgres", max: 1 });
const b = await openPostgres(inlineDriver(pool), { schema, leaseMs: Number(leaseMs) });
await holdLock(b.lock, run!, Number(holdMs));
await b.close();
await pool.end();
