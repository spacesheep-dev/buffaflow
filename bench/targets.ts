// What the bench runs against: the core's createEngine over each store. Both are loaded at run time, so the bench
// runs (and says what's missing) before the core and the stores land. Paths can point at another worktree:
//   GE_CORE=../graph-engine-wt/gecore/packages/core/src/index.ts
//   GE_SQLITE=../graph-engine-wt/gestores/packages/store-sqlite/src/index.ts

import { mkdtempSync, rmSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import type { EngineApi, EngineOptions, Lock, RunStore } from "../packages/core/src/contract.ts";
import { ProcessLock } from "./doubles.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
export const CORE_PATH = resolve(process.env.GE_CORE ?? join(here, "../packages/core/src/index.ts"));
export const SQLITE_PATH = resolve(process.env.GE_SQLITE ?? join(here, "../packages/store-sqlite/src/index.ts"));

export type CreateEngine = (opts: EngineOptions) => EngineApi;

/** One store, opened fresh: what a benchmark's iteration gets. */
export interface StoreEnv {
  store: RunStore;
  lock: Lock;
  /** Bytes the store holds on disk, undefined in memory. SQLite: the db file after a WAL checkpoint (TRUNCATE). */
  diskBytes(): number | undefined;
  /** Open the same data again, as a new process would (SQLite only; memory gives the same store). */
  reopen(): Promise<StoreEnv>;
  close(): Promise<void>;
}

export interface Target {
  name: "memory" | "sqlite";
  open(): Promise<StoreEnv>;
}

export interface Loaded {
  createEngine?: CreateEngine;
  targets: Target[];
  /** Why each part isn't there yet. */
  missing: string[];
  core: string;
}

async function tryImport(path: string): Promise<Record<string, unknown> | string> {
  if (!existsSync(path)) return `${path} not found`;
  try {
    return (await import(pathToFileURL(path).href)) as Record<string, unknown>;
  } catch (e) {
    return `${path}: ${(e as Error).message.split("\n")[0]}`;
  }
}

/** The core's memory store and lock (packages/core/src/memory.ts). */
function memoryFactory(core: Record<string, unknown>): (() => { store: RunStore; lock: Lock }) | undefined {
  const Store = core.MemoryStore;
  if (typeof Store !== "function") return undefined;
  const LockC = core.MemoryLock;
  return () => ({
    store: new (Store as new () => RunStore)(),
    lock: typeof LockC === "function" ? new (LockC as new () => Lock)() : new ProcessLock(),
  });
}

export async function load(): Promise<Loaded> {
  const missing: string[] = [];
  const targets: Target[] = [];
  const core = await tryImport(CORE_PATH);
  let createEngine: CreateEngine | undefined;
  if (typeof core === "string") missing.push(`core: ${core}`);
  else {
    if (typeof core.createEngine === "function") createEngine = core.createEngine as CreateEngine;
    else missing.push(`core: no createEngine exported from ${CORE_PATH}`);
    const mem = memoryFactory(core);
    if (mem) {
      targets.push({
        name: "memory",
        async open() {
          const env: StoreEnv = {
            ...mem(),
            diskBytes: () => undefined,
            reopen: async () => env,
            close: async () => {},
          };
          return env;
        },
      });
    } else missing.push(`memory store: no MemoryStore exported from ${CORE_PATH}`);
  }

  const sqlite = await tryImport(SQLITE_PATH);
  if (typeof sqlite === "string") missing.push(`sqlite: ${sqlite}`);
  else if (typeof sqlite.openSqlite !== "function") missing.push(`sqlite: no openSqlite exported from ${SQLITE_PATH}`);
  else {
    type Backend = { store: RunStore; lock: Lock; db?: { exec(sql: string): void }; close(): Promise<void> };
    const openSqlite = sqlite.openSqlite as (path: string, opts?: unknown) => Backend | Promise<Backend>;
    targets.push({
      name: "sqlite",
      async open() {
        const dir = mkdtempSync(join(tmpdir(), "ge-bench-"));
        const file = join(dir, "runs.sqlite");
        const wrap = async (owner: boolean): Promise<StoreEnv> => {
          const b = await openSqlite(file);
          return {
            store: b.store,
            lock: b.lock,
            diskBytes: () => {
              b.db?.exec("PRAGMA wal_checkpoint(TRUNCATE)");
              return ["", "-wal"].reduce((sum, s) => sum + (existsSync(file + s) ? statSync(file + s).size : 0), 0);
            },
            reopen: () => wrap(false),
            close: async () => {
              await b.close();
              if (owner) rmSync(dir, { recursive: true, force: true });
            },
          };
        };
        return wrap(true);
      },
    });
  }
  return { createEngine, targets, missing, core: CORE_PATH };
}
