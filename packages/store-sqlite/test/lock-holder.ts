// A second process for the cross-process lock tests: node lock-holder.ts <db> <run> <holdMs> <leaseMs>
import { holdLock } from "@graph-engine/conformance";
import { openSqlite } from "../src/index.ts";

const [path, run, holdMs, leaseMs] = process.argv.slice(2);
const b = openSqlite(path!, { leaseMs: Number(leaseMs) });
await holdLock(b.lock, run!, Number(holdMs));
await b.close();
