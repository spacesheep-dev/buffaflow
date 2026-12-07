import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll } from "vitest";
import { lockHolderFromChild, runConformance, type OpenContext } from "@graph-engine/conformance";
import { openSqlite } from "../src/index.ts";

const dir = mkdtempSync(join(tmpdir(), "ge-sqlite-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const paths = new WeakMap<OpenContext, string>();
let n = 0;

runConformance({
  name: "sqlite",
  async open(ctx) {
    const path = join(dir, `t${++n}.sqlite`);
    paths.set(ctx, path);
    const b = openSqlite(path, { clock: ctx.clock, limits: ctx.limits, leaseMs: ctx.leaseMs });
    b.timer.start(ctx.onWake, 20);
    return b;
  },
  spawnLockHolder(ctx, run, holdMs) {
    const script = fileURLToPath(new URL("./lock-holder.ts", import.meta.url));
    const child = spawn(process.execPath, [script, paths.get(ctx)!, run, String(holdMs), String(ctx.leaseMs)], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    return lockHolderFromChild(child);
  },
});
