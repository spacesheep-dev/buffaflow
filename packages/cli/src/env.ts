// The engine, wired for a laptop: a SQLite file (or memory), the CLI's hosts, a real clock.
import { existsSync } from "node:fs";
import type { Clock, EngineOptions, Ids, JournalEntry, RunId, Telemetry, Timer } from "@graph-engine/core";
import { createEngine, watchAfter, type Engine } from "@graph-engine/core";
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
  /** Limits per node type (the limiter's). */
  limits?: Record<string, { concurrent?: number; perMinute?: number }>;
  /** Ids for new runs; default "run_" + ULID. */
  nextRunId?: () => RunId;
  /** Spans and metrics to OpenTelemetry, OTLP over HTTP (`--otel`; otel.ts). */
  otel?: boolean;
  /** Or a Telemetry of the caller's own (tests). */
  telemetry?: Telemetry;
}

export interface Env {
  engine: Engine;
  /** Teach a run's host its graph (with `spec`: and record that host for it). The engine's calls do it themselves. */
  learn(run: RunId, spec?: string): Promise<void>;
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

/** Something that isn't there yet: said plainly, exit code 3. */
export class NotReadyError extends Error {}

export async function openEnv(opts: EnvOptions): Promise<Env> {
  const clock: Clock = opts.clock ?? { now: () => Date.now() };
  const listeners = new Set<(run: RunId, entries: JournalEntry[]) => void>();
  const ids = new QueuedIds(opts.nextRunId);

  // In memory (replay, --memory) it's the same store on SQLite's ":memory:".
  const parts = openSqlite(opts.db ?? ":memory:", opts.limits ? { clock, limits: opts.limits } : { clock });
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
  const otel = opts.otel ? (await import("./otel.ts")).startOtel() : undefined;
  const telemetry = opts.telemetry ?? otel?.telemetry;
  if (telemetry) engineOpts.telemetry = telemetry;
  const core = createEngine(engineOpts);

  // A run's host must know its graph's node types before the engine first loads the run: the engine checks them
  // then, and a type it doesn't know ends the run. So every call naming a run teaches its host the graph first.
  const learned = new Set<RunId>();
  const learn = async (run: RunId, spec?: string) => {
    if (learned.has(run) && spec === undefined) return;
    const first = (await store.read(run, 0, 1))[0];
    if (first?.type !== "run_started") return;
    hosts.prepare(run, first.graph, spec);
    learned.add(run);
  };
  const engine: Engine = {
    ...core,
    start: (req) => core.start(req),
    listRuns: (q) => core.listRuns(q),
    settled: (run) => core.settled(run),
    busy: (run) => core.busy(run),
    signal: async (run, s) => (await learn(run), core.signal(run, s)),
    cancel: async (run, reason, actor) => (await learn(run), core.cancel(run, reason, actor)),
    wake: async (run) => (await learn(run), core.wake(run)),
    getRun: async (run) => (await learn(run), core.getRun(run)),
    listRunEvents: async (run, after, limit) => (await learn(run), core.listRunEvents(run, after, limit)),
    getPayload: async (run, seq) => (await learn(run), core.getPayload(run, seq)),
    exportJournal: async (run) => (await learn(run), core.exportJournal(run)),
    exportJournalPages: async function* (run) {
      await learn(run);
      yield* core.exportJournalPages(run);
    },
    retryStep: async (run, step, actor) => (await learn(run), core.retryStep(run, step, actor)),
    resetToNode: async (run, node, actor) => (await learn(run), core.resetToNode(run, node, actor)),
    // Not a generator around it: a reader that leaves a quiet run must reach the engine's watch (watchAfter).
    watchRun: (run, after) => watchAfter(() => learn(run), () => core.watchRun(run, after)),
  };

  const env: Env = {
    engine,
    learn,
    db: opts.db,
    settled: (run) => core.settled(run),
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
      await otel?.shutdown();
    },
  };
  return env;
}

/** The runs file: --db, else $GRAPH_ENGINE_DB, else runs.sqlite here. */
export function dbPath(flag: string | undefined): string {
  return flag ?? process.env.GRAPH_ENGINE_DB ?? "runs.sqlite";
}

export const fileExists = (p: string) => existsSync(p);
