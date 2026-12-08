import type { EngineApi, EngineOptions, Graph, GraphProblem, JournalEntry, NodeTypeInfo, RunId, RunIndexRow } from "@buffaflow/core";

/**
 * The engine this Worker runs, chosen when it is built: `index.ts` sets the TypeScript core, `index-wasm.ts` the Rust
 * core as wasm. Everything else in the Worker reaches the engine only through here, so a build carries one core,
 * never both (`ENGINE` in the README).
 */
export interface EngineCore {
  readonly name: "ts" | "wasm";
  /** One engine for one run object. `settled` and `busy` are what the lease and the tests read. */
  createEngine(opts: EngineOptions): EngineApi & { settled?(run: RunId): Promise<void>; busy?(run?: RunId): number };
  /** The Engine entrypoint's check of a graph against the host's types (the flow types added, and winning). */
  checkGraph(graph: Graph, types: NodeTypeInfo[]): GraphProblem[];
  /** The flow node types (if, for each, wait...), for a host's catalog. */
  flowNodeTypes(): NodeTypeInfo[];
  /** A run's index row from its journal alone, read a page at a time after a seq (empty: the end). */
  indexRow(page: (afterSeq: number) => JournalEntry[]): RunIndexRow | undefined;
  /** Per node type: the longest timeout a step of that type has in `graph`, for the limiter's holds. */
  holds(graph: Graph, types: (name: string) => NodeTypeInfo | undefined): Map<string, number>;
  /** A port's picker choices are the editor's: a run doesn't keep them. */
  withoutChoices(t: NodeTypeInfo): NodeTypeInfo;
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
