// The engine, wired for a laptop: a SQLite file (or memory), the CLI's hosts, a real clock.
import { existsSync } from "node:fs";
import type { Clock, EngineApi, EngineOptions, Ids, JournalEntry, RunId, Timer } from "@graph-engine/core";
import { openSqlite } from "@graph-engine/store-sqlite";
import { RoutingHost, sqliteRunHosts, type RunHosts } from "./hosts.ts";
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
  /** The runs file's timer, for `dev`: start(onWake) drives wakes. */
  storedTimer: StoredTimer;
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

// A specifier in a variable, so this compiles before createEngine lands.
const CORE = "@graph-engine/core";

async function loadEngine(): Promise<CreateEngine> {
  const core = (await import(CORE)) as Record<string, unknown>;
  const createEngine = core.createEngine as CreateEngine | undefined;
  if (typeof createEngine !== "function") throw new NotReadyError("the engine isn't built yet: @graph-engine/core has no createEngine");
  return createEngine;
}

export async function openEnv(opts: EnvOptions): Promise<Env> {
  const clock: Clock = opts.clock ?? { now: () => Date.now() };
  const createEngine = await loadEngine();
  const listeners = new Set<(run: RunId, entries: JournalEntry[]) => void>();
  const ids = new QueuedIds(opts.nextRunId);

  // In memory (replay, --memory) it's the same store on SQLite's ":memory:".
  const parts = openSqlite(opts.db ?? ":memory:", { clock });
  const { store, lock, limiter, timer: storedTimer } = parts;
  const runHosts: RunHosts = sqliteRunHosts(parts.db);

  const localTimer = new LocalTimer({ stored: storedTimer, now: clock.now });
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
  engineOpts.limiter = limiter;
  const engine = createEngine(engineOpts);

  const env: Env = {
    engine,
    db: opts.db,
    settled: (run) => (engine.settled ? engine.settled(run) : Promise.resolve()),
    hosts,
    ids,
    clock,
    localTimer,
    storedTimer,
    onAppend(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async close() {
      localTimer.stop();
      await parts.close();
    },
  };
  return env;
}

/** The runs file: --db, else $GRAPH_ENGINE_DB, else runs.sqlite here. */
export function dbPath(flag: string | undefined): string {
  return flag ?? process.env.GRAPH_ENGINE_DB ?? "runs.sqlite";
}

export const fileExists = (p: string) => existsSync(p);
