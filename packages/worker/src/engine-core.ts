import type { EngineApi, EngineOptions, Graph, GraphProblem, JournalEntry, NodeTypeInfo, RunId, RunIndexRow } from "@buffaflow/core";

/**
 * The engine this Worker runs, chosen when it is built: `index.ts` sets the TypeScript core, `index-wasm.ts` the Rust
 * core as wasm. Everything else in the Worker reaches the engine only through here, so a build carries one core,
 * never both (`ENGINE` in the README).
 */
export interface EngineCore {
  readonly name: "ts" | "wasm";
  /**
   * One engine for one run object. `settled` and `busy` are what the lease and the tests read. `side` is the run
   * object's own store, synchronous, and its limiter by count: the wasm core's imports and needs (the TS core uses
   * `opts` alone).
   */
  createEngine(opts: EngineOptions, side: RunSide): EngineApi & { settled?(run: RunId): Promise<void>; busy?(run?: RunId): number };
  /** The Engine entrypoint's check of a graph against the host's types (the flow types added, and winning). */
  checkGraph(graph: Graph, types: NodeTypeInfo[]): GraphProblem[];
  /** The flow node types (if, for each, wait...), for a host's catalog. */
  flowNodeTypes(): NodeTypeInfo[];
  /** A run's index row from its journal alone, read a page at a time after a seq (empty: the end). */
  indexRow(run: RunId, page: (afterSeq: number) => JournalEntry[], side: RunSide): RunIndexRow | undefined;
  /** Per node type: the longest timeout a step of that type has in `graph`, for the limiter's holds. */
  holds(graph: Graph, types: (name: string) => NodeTypeInfo | undefined): Map<string, number>;
  /** A port's picker choices are the editor's: a run doesn't keep them. */
  withoutChoices(t: NodeTypeInfo): NodeTypeInfo;
}

/**
 * The run object as the wasm core sees it (crates/buffaflow-wasm/README.md): its store's calls, which never await (a
 * Durable Object's SQLite), and its limiter, asked for `count` slots of a type at once and given them back by type.
 */
export interface RunSide {
  /** The lines as the core wrote them (entries with their seq), kept byte for byte. The last seq, or -(actual + 1) on a conflict. */
  append(run: RunId, lines: string, expectSeq: number): number;
  /** Stored lines after `afterSeq`, joined by "\n"; `limit` 0: to the end. */
  readLines(run: RunId, afterSeq: number, limit: number): string;
  lastSeq(run: RunId): number;
  putIndex(row: string): void;
  getIndex(run: RunId): string | undefined;
  putBlob(ref: string, bytes: Uint8Array): void;
  getBlob(ref: string): Uint8Array | undefined;
  /** `count` slots of `type` (LimiterObject.acquireMany): the first `granted`, then when to ask for the next. */
  acquire(scope: string, type: string, count: number): Promise<{ granted: number; retryAt?: number }>;
  /** One slot of `type` back: any lease of that type will do. */
  release(scope: string, type: string): void;
  /** The node types the limiter is asked about ("*": all). */
  limited: string[];
  /** W3C trace context on (TRACE_CONTEXT isn't "0"). */
  trace: boolean;
}

let current: EngineCore | undefined;

/** Set by the Worker's entry module, before any request. */
export function useCore(core: EngineCore): void {
  current = core;
}

export function core(): EngineCore {
  if (!current) throw new Error("no engine core: the Worker's entry (index.ts or index-wasm.ts) sets one");
  return current;
}
