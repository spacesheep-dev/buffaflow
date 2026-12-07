// Which host each run uses, so `resume`, `signal` and `dev` carry on with the stand-ins a run started with.
// Kept in the runs file, in the CLI's own table (cli_runs): the journal itself doesn't name a host.
import { DatabaseSync } from "node:sqlite";
import { dirname, isAbsolute, resolve } from "node:path";
import type { Graph, Host, NodeTypeInfo, RunId, StepRequest, StepResult } from "@graph-engine/core";
import { memoryCounter, openHost, type CallCounter, type LocalHost } from "./host.ts";

export interface RunHosts {
  get(run: RunId): string | undefined;
  set(run: RunId, host: string): void;
  /** Stand-in calls per step key, so a list of answers carries on across processes. */
  counter: CallCounter;
  close(): void;
}

/** Host specs per run in the SQLite file. "" means "no fixtures": every step fails with a hint. */
export function sqliteRunHosts(path: string): RunHosts {
  const db = new DatabaseSync(path, { timeout: 5000 });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("CREATE TABLE IF NOT EXISTS cli_runs (run TEXT PRIMARY KEY, host TEXT NOT NULL, at INTEGER NOT NULL)");
  db.exec("CREATE TABLE IF NOT EXISTS cli_calls (key TEXT PRIMARY KEY, n INTEGER NOT NULL)");
  const bump = db.prepare("INSERT INTO cli_calls (key, n) VALUES (?, 1) ON CONFLICT(key) DO UPDATE SET n = n + 1 RETURNING n");
  const get = db.prepare("SELECT host FROM cli_runs WHERE run = ?");
  const set = db.prepare("INSERT INTO cli_runs (run, host, at) VALUES (?, ?, ?) ON CONFLICT(run) DO UPDATE SET host = excluded.host");
  return {
    get: (run) => (get.get(run) as { host: string } | undefined)?.host,
    set: (run, host) => void set.run(run, host, Date.now()),
    counter: { next: (key) => (bump.get(key) as { n: number }).n },
    close: () => db.close(),
  };
}

export function memoryRunHosts(): RunHosts {
  const map = new Map<RunId, string>();
  return { get: (run) => map.get(run), set: (run, host) => void map.set(run, host), counter: memoryCounter(), close: () => {} };
}

/** A fixtures path made absolute, so a run started in one folder resumes from another. URLs stay as they are. */
export function hostSpec(spec: string | undefined, from = process.cwd()): string {
  if (!spec) return "";
  if (/^https?:\/\//.test(spec) || isAbsolute(spec)) return spec;
  return resolve(from, spec);
}

/**
 * One Host for a process that serves many runs: each step goes to the host its run was started with.
 * Node types come from every host this process has opened.
 */
export class RoutingHost implements Host {
  private hosts = new Map<string, LocalHost>();
  runs: RunHosts;
  /** The host for runs that have none on record (started elsewhere, or before the CLI kept them). */
  fallback: string;
  callLog: string | undefined;

  constructor(runs: RunHosts, fallback = "", callLog?: string) {
    this.runs = runs;
    this.fallback = fallback;
    this.callLog = callLog;
  }

  /** The host for a spec, opened once. */
  open(spec: string): LocalHost {
    let host = this.hosts.get(spec);
    if (!host) {
      host = openHost(spec || undefined, this.callLog, this.runs.counter);
      this.hosts.set(spec, host);
    }
    return host;
  }

  /** Put a host of the caller's own under a spec (replay's journal host). */
  use(spec: string, host: LocalHost): void {
    this.hosts.set(spec, host);
  }

  forRun(run: RunId): LocalHost {
    return this.open(this.runs.get(run) ?? this.fallback);
  }

  /** Before a run starts or wakes: record its host (when new) and teach that host the graph's node types. */
  prepare(run: RunId | undefined, graph: Graph, spec?: string): void {
    const chosen = spec ?? (run ? this.runs.get(run) : undefined) ?? this.fallback;
    if (run && spec !== undefined) this.runs.set(run, spec);
    this.open(chosen).learn(graph);
  }

  /** Re-read a fixtures file (it may have changed since this process opened it). */
  reload(spec: string): void {
    this.hosts.delete(spec);
  }

  runStep(req: StepRequest): Promise<StepResult> {
    return this.forRun(req.run).runStep(req);
  }

  async cancelJob(req: { run: RunId; step: string; job: string; key: string }): Promise<void> {
    await this.forRun(req.run).cancelJob(req);
  }

  nodeType(name: string): NodeTypeInfo | undefined {
    for (const host of this.hosts.values()) {
      const info = host.nodeType(name);
      if (info) return info;
    }
    return undefined;
  }
}

/** fixtures.json beside the graph, when --host isn't given and there is one. */
export function defaultFixtures(graphPath: string, exists: (p: string) => boolean): string | undefined {
  const beside = resolve(dirname(graphPath), "fixtures.json");
  return exists(beside) ? beside : undefined;
}
