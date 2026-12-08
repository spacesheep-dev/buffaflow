// The benchmark's graphs and the node types they use. Port names follow graph.proto and docs/semantics.md section 4:
// an action's execution input is "run", its outputs "then" and "failed"; flow.for_each takes "run" and "items" and
// goes out through "each" per item (data "item", "index") and "done" at the end. PORTS is the one place naming them.

import type { Graph, GraphNode, GraphWire, NodeTypeInfo } from "../packages/core/src/contract.ts";

export const PORTS = {
  run: "run",
  then: "then",
  failed: "failed",
  forEach: { items: "items", each: "each", item: "item", done: "done" },
};

/** Node types the stand-in host answers. Flow types are the core's, so the host never sees them. */
export const BENCH_TYPES: Record<string, NodeTypeInfo> = {
  "bench.start": {
    name: "bench.start",
    kind: "event",
    inputs: [],
    outputs: [{ name: PORTS.then, execution: true }, { name: "items", type: "list<number>" }],
    version: "1",
  },
  "bench.step": {
    name: "bench.step",
    kind: "action",
    inputs: [{ name: PORTS.run, execution: true }, { name: "n", type: "number" }],
    outputs: [{ name: PORTS.then, execution: true }, { name: PORTS.failed, execution: true }, { name: "n", type: "number" }],
    version: "1",
  },
  "bench.wait": {
    name: "bench.wait",
    kind: "action",
    inputs: [{ name: PORTS.run, execution: true }],
    outputs: [{ name: PORTS.then, execution: true }, { name: PORTS.failed, execution: true }, { name: "timeout", execution: true }],
    version: "1",
  },
};

const exec = (from: string, fromPort: string, to: string, toPort = PORTS.run): GraphWire => ({
  from: { node: from, port: fromPort },
  to: { node: to, port: toPort },
});

const step = (id: string, n: number, doc?: string): GraphNode => ({ id, type: "bench.step", values: doc === undefined ? { n } : { n, doc } });

/**
 * start → s1 → s2 → … → sN, then optionally a step that waits (the run parks there). `payloadBytes`: each step is
 * given a text of that many bytes as `doc`, and gives it back, so its input and its outputs are that big.
 */
export function linearGraph(n: number, opts: { waitAtEnd?: boolean; payloadBytes?: number } = {}): Graph {
  const doc = opts.payloadBytes === undefined ? undefined : "x".repeat(opts.payloadBytes);
  const nodes: GraphNode[] = [{ id: "start", type: "bench.start" }];
  const wires: GraphWire[] = [];
  let prev = "start";
  for (let i = 1; i <= n; i++) {
    const id = `s${i}`;
    nodes.push(step(id, i, doc));
    wires.push(exec(prev, PORTS.then, id));
    prev = id;
  }
  if (opts.waitAtEnd) {
    nodes.push({ id: "park", type: "bench.wait" });
    wires.push(exec(prev, PORTS.then, "park"));
  }
  return { nodes, wires, version: `linear-${n}${opts.waitAtEnd ? "-wait" : ""}${doc === undefined ? "" : `-doc${doc.length}`}` };
}

/**
 * start → for_each(items: 0..n-1) → body(item), one host step per item. The items come in as the run's input (the
 * event node's outputs are the run input). `concurrency` is the For each's: how many iterations are open at once.
 */
export function forEachGraph(n: number, concurrency = 1): Graph {
  const fe = PORTS.forEach;
  return {
    nodes: [
      { id: "start", type: "bench.start" },
      { id: "each", type: "flow.for_each", values: concurrency === 1 ? {} : { concurrency } },
      { id: "body", type: "bench.step" },
    ],
    wires: [
      exec("start", PORTS.then, "each"),
      { from: { node: "start", port: "items" }, to: { node: "each", port: fe.items } },
      exec("each", fe.each, "body"),
      { from: { node: "each", port: fe.item }, to: { node: "body", port: "n" } },
    ],
    version: `for_each-${n}-x${concurrency}`,
  };
}

/** start → park: the smallest run that waits (on a person's answer, for a year). */
export function waitingGraph(): Graph {
  return {
    nodes: [{ id: "start", type: "bench.start" }, { id: "park", type: "bench.wait" }],
    wires: [exec("start", PORTS.then, "park")],
    version: "waiting",
  };
}

export const items = (n: number): number[] => Array.from({ length: n }, (_, i) => i);
