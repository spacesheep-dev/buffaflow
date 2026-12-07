// How the property tests spell core's flow nodes and the test host's node types, as gecore's docs/semantics.md
// section 4 has them. contract.ts names the flow types but not their ports or values: everything the fuzz tests
// assume about them is here, in one place, so a change in core is a change in this file only.

import type { Graph, GraphNode, NodeTypeInfo, StepId } from "../../src/index.ts";

export const FLOW = {
  router: "flow.router",
  forEach: "flow.for_each",
  join: "flow.join",
  wait: "flow.wait",
} as const;

/** Execution input every action and flow node is wired into. */
export const RUN = "run";

export const ROUTER = {
  /** Data input read to pick the path (typed in as values[valueInput]). */
  valueInput: "value",
  /** values.routes: [{port, when?}], first match wins. */
  routes: (ports: string[]) => ports.map((port) => ({ port, when: { equals: port } })),
  /** The port taken when no route matches. */
  elsePort: "else",
  casePort: (i: number) => `c${i}`,
};

export const FOR_EACH = {
  /** The list, typed in as values[listKey]. */
  listKey: "items",
  concurrencyKey: "concurrency",
  /** Execution output fired once per item; the iteration ends where its path ends. */
  bodyPort: "each",
  /** Execution output fired once every iteration has ended. */
  donePort: "done",
};

export const JOIN = { thenPort: "then" };

export const WAIT = {
  thenPort: "then",
  timeoutPort: "timeout",
  /** values for a timed wait */
  time: (d: string) => ({ duration: d }),
  /** values for an event wait */
  event: (name: string, timeout: string) => ({ event: name, timeout }),
};

/** The test host's own node types. */
export const T = {
  start: "test.start",
  act: "test.act",
};

const exec = (name: string) => ({ name, execution: true });

export const NODE_TYPES: Record<string, NodeTypeInfo> = {
  [T.start]: { name: T.start, kind: "event", inputs: [], outputs: [exec("then"), { name: "out", type: "text" }], version: "1" },
  [T.act]: {
    name: T.act,
    kind: "action",
    inputs: [exec(RUN), { name: "in", type: "text" }],
    outputs: [exec("then"), exec("failed"), exec("timeout"), { name: "out", type: "text" }],
    timeout: "60s",
    version: "1",
  },
  // Core runs these itself; the host answers for them only in case core asks.
  [FLOW.router]: {
    name: FLOW.router,
    kind: "flow",
    inputs: [exec(RUN), { name: ROUTER.valueInput }],
    outputs: [exec(ROUTER.elsePort), { name: "value" }, { name: "route", type: "text" }],
  },
  [FLOW.forEach]: {
    name: FLOW.forEach,
    kind: "flow",
    inputs: [exec(RUN), { name: FOR_EACH.listKey }],
    outputs: [exec(FOR_EACH.bodyPort), exec(FOR_EACH.donePort), { name: "item" }, { name: "index", type: "number" }, { name: "count", type: "number" }],
  },
  [FLOW.join]: { name: FLOW.join, kind: "flow", inputs: [exec(RUN)], outputs: [exec(JOIN.thenPort), { name: "arrived" }] },
  [FLOW.wait]: { name: FLOW.wait, kind: "flow", inputs: [exec(RUN)], outputs: [exec(WAIT.thenPort), exec(WAIT.timeoutPort), { name: "payload" }, { name: "signal" }] },
};

export const isFlow = (type: string) => type.startsWith("flow.");

/**
 * The node a step id belongs to: "notify" -> notify, "send[3]" -> send, "send[3].fmt" -> fmt,
 * "send[3].files[0].zip" -> zip (semantics.md section 2).
 */
export function nodeOfStep(step: StepId): string {
  const last = step.split(".").pop() ?? step;
  return last.replace(/\[\d+\]$/, "");
}

export function nodeById(graph: Graph): Map<string, GraphNode> {
  return new Map(graph.nodes.map((n) => [n.id, n]));
}
