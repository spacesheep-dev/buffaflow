// The cross-process lock holder for a real Postgres: node lock-holder-url.ts <url> <schema> <run> <holdMs> <leaseMs>
import pg from "pg";
import { holdLock } from "@graph-engine/conformance";
import { fromPool, openPostgres } from "../src/index.ts";

const [url, schema, run, holdMs, leaseMs] = process.argv.slice(2);
const pool = new pg.Pool({ connectionString: url, max: 3 });
const b = await openPostgres(fromPool(pool), { schema, leaseMs: Number(leaseMs) });
await holdLock(b.lock, run!, Number(holdMs));
await b.close();
await pool.end();
