// The flow node types and the editor's port rules: which ports a flow node has, which outputs are execution wires, which
// data types fit. Checking a whole graph is the engine's (CheckGraph in proto/buffaflow/v1/library.proto); these are
// what the editor needs to draw one as it is being changed.
import type { GraphNode, GraphWire, NodeKind, NodeTypeInfo, PortSpec } from "./contract.ts";
import { isObject } from "./util.ts";

export type FlowKind = "router" | "parallel" | "for_each" | "collect" | "join" | "wait";

/** The node id a graph's state fields are wired from and to ({{ state.field }}). */
export const STATE_NODE = "state";

interface FlowPorts {
  kind: FlowKind;
  inputs: PortSpec[];
  outputs: PortSpec[];
  /** A Join takes execution wires at ports of any name; a Parallel starts every wire leaving it, whatever its port. */
  anyIn?: boolean;
  anyOut?: boolean;
}

const run: PortSpec = { name: "run", execution: true };
const ex = (name: string): PortSpec => ({ name, execution: true });

/** The flow nodes' ports (docs/semantics.md, 4), as the engine knows them. */
export const FLOW_PORTS: Record<string, FlowPorts> = {
  "flow.router": {
    kind: "router",
    inputs: [run, { name: "value" }],
    outputs: [ex("else"), { name: "value" }, { name: "route", type: "string" }],
  },
  "flow.parallel": { kind: "parallel", inputs: [run], outputs: [], anyOut: true },
  "flow.for_each": {
    kind: "for_each",
    inputs: [run, { name: "items", type: "list" }],
    outputs: [ex("each"), ex("done"), { name: "item" }, { name: "index", type: "number" }, { name: "count", type: "number" }],
  },
  "flow.collect": {
    kind: "collect",
    inputs: [run, { name: "value" }],
    outputs: [ex("then"), { name: "list", type: "list" }, { name: "count", type: "number" }],
  },
  "flow.join": { kind: "join", inputs: [], outputs: [ex("then"), { name: "arrived", type: "list" }], anyIn: true },
  "flow.wait": {
    kind: "wait",
    inputs: [run, { name: "duration", type: "string" }, { name: "until", type: "number" }, { name: "event", type: "string" }, { name: "where", type: "object" }, { name: "timeout", type: "string" }],
    outputs: [ex("then"), ex("timeout"), { name: "payload" }, { name: "signal", type: "object" }],
  },
};

/** A flow type's ports. Own keys only: a node of type "constructor" is an unknown type. */
const flowPorts = (type: string): FlowPorts | undefined => (Object.hasOwn(FLOW_PORTS, type) ? FLOW_PORTS[type] : undefined);

/** The flow node types as a registry would list them, with their data ports. */
export const FLOW_NODE_TYPES: NodeTypeInfo[] = Object.entries(FLOW_PORTS).map(([name, f]) => ({ name, kind: "flow", inputs: f.inputs, outputs: f.outputs, version: "1" }));

/** A router's route ports, as far as its `values.routes` can be read. */
export function routePorts(node: GraphNode): string[] {
  const routes = node.values?.routes;
  if (!Array.isArray(routes)) return [];
  const out: string[] = [];
  for (const r of routes) if (isObject(r) && typeof r.port === "string" && !out.includes(r.port)) out.push(r.port);
  return out;
}

/**
 * Is a wire leaving `node` at `port` an execution wire? The engine's rule: the port is an execution output of the
 * node's type. `type` is the host's (unset for a flow node, or for a type nobody knows: then it is taken as an action).
 */
export function isExecutionOutput(node: GraphNode, type: NodeTypeInfo | undefined, port: string): boolean {
  const flow = flowPorts(node.type);
  const kind: NodeKind = flow ? "flow" : (type?.kind ?? "action");
  if (kind === "value") return false;
  if (port === "failed") return true;
  if (!flow) return port === "then" || (type?.outputs ?? []).some((o) => o.execution && o.name === port);
  if (flow.kind === "parallel") return true;
  if (flow.kind === "router") return port === "else" || routePorts(node).includes(port);
  return flow.outputs.some((o) => o.execution && o.name === port);
}

/** The port type whose `choices` are all it takes: a typed value must be one of them. A wire into it carries a string. */
export const CHOICE = "choice";

/**
 * Two data types fit when they are the same, or either side doesn't say (unset, "any", "json"), or one says only
 * the outer type of the other ("list" and "list<number>"). A "choice" is a string to a wire.
 */
export function typesFit(from: string | undefined, to: string | undefined): boolean {
  // a type the graph gives that isn't a string (a ref input's or a state field's `type: 5`) counts as no type
  const open = (t: string | undefined): t is undefined => typeof t !== "string" || t === "" || t === "any" || t === "json";
  if (open(from) || open(to)) return true;
  if (from === CHOICE) from = "string";
  if (to === CHOICE) to = "string";
  if (from === to) return true;
  const outer = (t: string) => t.split("<")[0]!;
  return (from === outer(from) || to === outer(to)) && outer(from) === outer(to);
}

export const wireName = (w: GraphWire): string => `${w.from.node}.${w.from.port}->${w.to.node}.${w.to.port}`;
