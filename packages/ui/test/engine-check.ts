// The engine's own check of a graph: the Rust core as wasm, the module the Worker runs (its `check` op, the same as
// CheckGraph), for the tests that hold the editor to the engine. Build the module first: `pnpm wasm` (`pnpm test` does).
import { readFileSync } from "node:fs";
import type { Graph, GraphProblem, NodeTypeInfo } from "@buffaflow/core";
import { instantiate } from "../../../crates/buffaflow-wasm/glue.mjs";

const wasm = new URL("../../../crates/target/wasm32-unknown-unknown/wasm/buffaflow_wasm.wasm", import.meta.url);
const glue = instantiate(new WebAssembly.Module(readFileSync(wasm)));

/** Every problem the engine finds, the graph's node types looked up as the editor looks them up (flow types are the engine's). */
export function engineCheck(graph: Graph, lookup: (name: string) => NodeTypeInfo | undefined): GraphProblem[] {
  const types = [...new Set(graph.nodes.map((n) => n.type))].map(lookup).filter((t): t is NodeTypeInfo => t !== undefined && t.kind !== "flow");
  const a = glue.call(undefined, { op: "check", graph, types }) as { result?: { problems: GraphProblem[] }; error?: { code: string; message?: string } };
  if (a.error) throw new Error(`check: ${a.error.code} ${a.error.message ?? ""}`);
  return a.result!.problems;
}

/** The node types the engine makes from a descriptor set (buf's JSON): the `node_types_from` op. */
export function engineNodeTypesFrom(set: unknown): NodeTypeInfo[] {
  const a = glue.call(undefined, { op: "node_types_from", set }) as { result?: NodeTypeInfo[]; error?: { code: string; message?: string } };
  if (a.error) throw new Error(`node_types_from: ${a.error.code} ${a.error.message ?? ""}`);
  return a.result!;
}
