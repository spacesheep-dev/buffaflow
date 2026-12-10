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

/** A port: "!run" for an execution port, "items:list" for a data port with its type, and what it is. */
const port = (spec: string, description: string): PortSpec => {
  const [name, type] = spec.replace(/^!/, "").split(":") as [string, string?];
  return { name, ...(spec.startsWith("!") ? { execution: true } : {}), ...(type ? { type } : {}), description };
};
const run = (description: string) => port("!run", description);

/** The flow nodes' ports (docs/semantics.md, 4), as the engine knows them (crates/buffaflow-core/src/check.rs). */
export const FLOW_PORTS: Record<string, FlowPorts> = {
  "flow.router": {
    kind: "router",
    inputs: [run("Starts it"), port("value", "The value its routes test")],
    outputs: [port("!else", "Runs when no route matches"), port("value", "The value it tested, passed on"), port("route:string", "The port of the route it took")],
  },
  "flow.parallel": { kind: "parallel", inputs: [run("Starts every wire leaving it, at the same time")], outputs: [], anyOut: true },
  "flow.for_each": {
    kind: "for_each",
    inputs: [run("Starts the loop"), port("items:list", "The list to go through, at most 10,000 items")],
    outputs: [
      port("!each", "Runs once for each item"),
      port("!done", "Runs after the last item"),
      port("item", "The item this turn is for"),
      port("index:number", "The item's place in the list, from 0"),
      port("count:number", "The number of items"),
    ],
  },
  "flow.collect": {
    kind: "collect",
    inputs: [run("Runs in each turn of the For each"), port("value", "The value this turn adds to the list")],
    outputs: [port("!then", "Runs once, after the For each"), port("list:list", "The values the turns added, in list order"), port("count:number", "The number of values collected")],
  },
  "flow.join": { kind: "join", inputs: [], outputs: [port("!then", "Runs once the paths into it have arrived"), port("arrived:list", "The inputs that arrived, in order")], anyIn: true },
  "flow.wait": {
    kind: "wait",
    inputs: [
      run("Starts the wait"),
      port("duration:string", "The time to wait, as 10m or 2h"),
      port("until:number", "The time to go on at, in ms or as RFC 3339 text"),
      port("event:string", "The name of the event to wait for"),
      port("where:object", "The keys and values the event's payload must hold"),
      port("timeout:string", "The longest to wait for the event"),
    ],
    outputs: [port("!then", "Runs when the time comes or the event arrives"), port("!timeout", "Runs when the event doesn't come in time"), port("payload", "The event's payload"), port("signal:object", "The event as it was sent")],
  },
};

/** Each flow type's title and one line on what it does, for the add-node list (check.rs's FLOW_SAID). */
const FLOW_SAID: Record<string, [title: string, description: string]> = {
  "flow.router": ["Route by value", "Takes the first route whose test the value passes, else its else path"],
  "flow.parallel": ["Run in parallel", "Starts every path leaving it at the same time"],
  "flow.for_each": ["For each", "Runs its body once for each item in a list, then goes on at done"],
  "flow.collect": ["Collect", "Gathers a value from each turn of a For each into one list"],
  "flow.join": ["Join", "Goes on once the paths into it have arrived: all of them, or the first"],
  "flow.wait": ["Wait", "Pauses the run for a time, or until an event arrives"],
};

/** A flow type's ports. Own keys only: a node of type "constructor" is an unknown type. */
const flowPorts = (type: string): FlowPorts | undefined => (Object.hasOwn(FLOW_PORTS, type) ? FLOW_PORTS[type] : undefined);

/** The flow node types as a registry would list them, with their data ports. */
export const FLOW_NODE_TYPES: NodeTypeInfo[] = Object.entries(FLOW_PORTS).map(([name, f]) => ({ name, kind: "flow", inputs: f.inputs, outputs: f.outputs, version: "1", title: FLOW_SAID[name]![0], description: FLOW_SAID[name]![1] }));

/** A router's route ports, as far as its `values.routes` can be read. */
export function routePorts(node: GraphNode): string[] {
  const routes = node.values?.routes;
  if (!Array.isArray(routes)) return [];
  const out: string[] = [];
  for (const r of routes) if (isObject(r) && typeof r.port === "string" && !out.includes(r.port)) out.push(r.port);
  return out;
}

/** The only execution outputs an action or a trigger may have: it goes on, or it failed. The engine's check refuses a
 *  host type that lists another; the editor draws only these two (check.rs's EXEC_OUTS). */
export const EXEC_OUTS: readonly string[] = ["then", "failed"];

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
const PROTO_NUMBERS = new Set(["double", "float", "int32", "int64", "uint32", "uint64", "sint32", "sint64", "fixed32", "fixed64", "sfixed32", "sfixed64"]);

/**
 * Two data types fit when they are the same, or either side doesn't say (unset, "any", "json"), or one says only
 * the outer type of the other ("list" and "list<number>"). A "choice" is a string to a wire, a proto's numbers
 * ("int64", "double") are a "number" and its "bool" a "boolean".
 */
export function typesFit(from: string | undefined, to: string | undefined): boolean {
  // a type the graph gives that isn't a string (a ref input's or a state field's `type: 5`) counts as no type
  const open = (t: string | undefined): t is undefined => typeof t !== "string" || t === "" || t === "any" || t === "json";
  if (open(from) || open(to)) return true;
  const base = (t: string) => (t === CHOICE ? "string" : t === "bool" ? "boolean" : PROTO_NUMBERS.has(t) ? "number" : t);
  from = base(from);
  to = base(to);
  if (from === to) return true;
  const outer = (t: string) => t.split("<")[0]!;
  return (from === outer(from) || to === outer(to)) && outer(from) === outer(to);
}

export const wireName = (w: GraphWire): string => `${w.from.node}.${w.from.port}->${w.to.node}.${w.to.port}`;
