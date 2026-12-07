// The engine, wired for a laptop: a SQLite file (or memory), the CLI's hosts, a real clock.
import { existsSync } from "node:fs";
import type { Clock, EngineApi, EngineOptions, Ids, JournalEntry, Lock, RunId, RunStore, Timer } from "@graph-engine/core";
import { memoryRunHosts, RoutingHost, sqliteRunHosts, type RunHosts } from "./hosts.ts";
import { LocalTimer } from "./timer.ts";
import { newRunId } from "./util.ts";

export interface EnvOptions {
  /** The runs file. Undefined: memory only (replay, tests). */
  db?: string;
  /** Host spec for runs with none on record. */
  host?: string;
  /** Log every host call here (JSONL). */
  callLog?: string;
  clock?: Clock;
  /** Ids for new runs; default "run_" + ULID. */
  nextRunId?: () => RunId;
}

export interface Env {
  engine: EngineApi;
  /** The runs file, or undefined in memory. */
  db: string | undefined;
  /** Resolves once the run has nothing in flight in this process: parked or ended (the engine's `settled`). */
  settled(run: RunId): Promise<void>;
  hosts: RoutingHost;
  ids: QueuedIds;
  clock: Clock;
  /** The stored timer, for `dev`: start(onWake) drives wakes. Undefined in memory. */
  storedTimer?: StoredTimer;
  /** Wakes kept in this process (memory, or alongside the stored timer). */
  localTimer: LocalTimer;
  /** Called with every append, for printing as it goes. */
  onAppend(fn: (run: RunId, entries: JournalEntry[]) => void): () => void;
  close(): Promise<void>;
}

export interface StoredTimer extends Timer {
  start(onWake: (run: RunId) => Promise<void>, everyMs?: number): () => void;
}

/** Ids handed out in order: a command that must know a run's id before it starts queues it first. */
export class QueuedIds implements Ids {
  private queue: RunId[] = [];
  next: () => RunId;
  constructor(next: () => RunId = () => newRunId()) {
    this.next = next;
  }
  push(id: RunId): void {
    this.queue.push(id);
  }
  run(): RunId {
    return this.queue.shift() ?? this.next();
  }
}

/** Something the engine or the store hasn't shipped yet: said plainly, exit code 3. */
export class NotReadyError extends Error {}

type CreateEngine = (opts: EngineOptions) => EngineApi & { settled?: (run: RunId) => Promise<void> };
interface SqliteParts {
  store: RunStore;
  timer: StoredTimer;
  lock: Lock;
  limiter?: EngineOptions["limiter"];
  close(): Promise<void> | void;
}

// Specifiers in variables, so this compiles before those packages land.
const CORE = "@graph-engine/core";
const SQLITE = "@graph-engine/store-sqlite";

async function loadEngine(): Promise<{ createEngine: CreateEngine; memory: () => { store: RunStore; lock?: Lock } }> {
  const core = (await import(CORE)) as Record<string, unknown>;
  const createEngine = core.createEngine as CreateEngine | undefined;
  if (typeof createEngine !== "function") throw new NotReadyError("the engine isn't built yet: @graph-engine/core has no createEngine");
  const makeMemory = (core.createMemoryStore ?? core.memoryStore ?? core.MemoryStore) as unknown;
  const memory = () => {
    if (typeof makeMemory !== "function") throw new NotReadyError("@graph-engine/core has no memory store yet");
    try {
      return (makeMemory as () => RunStore)() as unknown as { store: RunStore; lock?: Lock };
    } catch {
      return new (makeMemory as new () => RunStore)() as unknown as { store: RunStore; lock?: Lock };
    }
  };
  return { createEngine, memory };
}

async function loadSqlite(path: string, clock: Clock): Promise<SqliteParts> {
  let mod: Record<string, unknown>;
  try {
    mod = (await import(SQLITE)) as Record<string, unknown>;
  } catch {
    throw new NotReadyError("the SQLite store isn't built yet: use --memory meanwhile");
  }
  const open = mod.openSqlite as ((path: string, opts: { clock: Clock }) => SqliteParts) | undefined;
  if (typeof open !== "function") throw new NotReadyError("@graph-engine/store-sqlite has no openSqlite");
  return open(path, { clock });
}

/** One writer per run inside this process. */
export function memoryLock(): Lock {
  const tails = new Map<RunId, Promise<unknown>>();
  return {
    async withRun<T>(run: RunId, fn: () => Promise<T>): Promise<T> {
      const before = tails.get(run) ?? Promise.resolve();
      const result = before.then(fn, fn);
      const tail = result.catch(() => {});
      tails.set(run, tail);
      try {
        return await result;
      } finally {
        if (tails.get(run) === tail) tails.delete(run);
      }
    },
  };
}

export async function openEnv(opts: EnvOptions): Promise<Env> {
  const clock: Clock = opts.clock ?? { now: () => Date.now() };
  const { createEngine, memory } = await loadEngine();
  const listeners = new Set<(run: RunId, entries: JournalEntry[]) => void>();
  const ids = new QueuedIds(opts.nextRunId);

  let store: RunStore;
  let lock: Lock;
  let storedTimer: StoredTimer | undefined;
  let limiter: EngineOptions["limiter"];
  let runHosts: RunHosts;
  let closeStore: () => Promise<void> | void = () => {};
  if (opts.db) {
    const parts = await loadSqlite(opts.db, clock);
    ({ store, lock, limiter } = parts);
    storedTimer = parts.timer;
    closeStore = () => parts.close();
    runHosts = sqliteRunHosts(opts.db);
  } else {
    const mem = memory();
    store = (mem as { store?: RunStore }).store ?? (mem as unknown as RunStore);
    lock = mem.lock ?? memoryLock();
    runHosts = memoryRunHosts();
  }

  const localTimer = new LocalTimer(storedTimer ? { stored: storedTimer, now: clock.now } : { now: clock.now });
  const hosts = new RoutingHost(runHosts, opts.host ?? "", opts.callLog);
  const engineOpts: EngineOptions = {
    store,
    timer: localTimer,
    lock,
    clock,
    host: hosts,
    ids,
    onAppend: (run, entries) => {
      for (const fn of listeners) fn(run, entries);
    },
  };
  if (limiter) engineOpts.limiter = limiter;
  const engine = createEngine(engineOpts);

  const env: Env = {
    engine,
    db: opts.db,
    settled: (run) => (engine.settled ? engine.settled(run) : Promise.resolve()),
    hosts,
    ids,
    clock,
    localTimer,
    onAppend(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async close() {
      localTimer.stop();
      runHosts.close();
      await closeStore();
    },
  };
  if (storedTimer) env.storedTimer = storedTimer;
  return env;
}

/** The runs file: --db, else $GRAPH_ENGINE_DB, else runs.sqlite here. */
export function dbPath(flag: string | undefined): string {
  return flag ?? process.env.GRAPH_ENGINE_DB ?? "runs.sqlite";
}

export const fileExists = (p: string) => existsSync(p);
