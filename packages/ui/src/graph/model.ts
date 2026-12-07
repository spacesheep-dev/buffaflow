// What the canvas draws: each node as a box with its ports at known places, each wire between two of them. Sizes are
// fixed numbers, so wires and hit tests come from this model alone and nothing is measured in the DOM.
import { FLOW_PORTS, isExecutionOutput, routePorts, wireName, type Graph, type GraphNode, type NodeKind, type NodeTypeInfo, type PortSpec } from "@graph-engine/core";

export const NODE_W = 188;
export const HEAD_H = 34;
export const ROW_H = 22;
export const FOOT_H = 8;
export const STATE = "state";

export interface Point {
  x: number;
  y: number;
}

export interface VPort {
  name: string;
  side: "in" | "out";
  exec: boolean;
  type: string | undefined;
  required: boolean;
  /** Centre of its pin, from the node's top left. */
  dx: number;
  dy: number;
  /** A "+" that makes a new port when a wire lands on it (a Join's inputs, a Parallel's outputs, free values). */
  add: boolean;
  wired: boolean;
}

export interface VNode {
  id: string;
  /** Unset for the state node. */
  node: GraphNode | undefined;
  type: string;
  kind: NodeKind | "state";
  flow: string | undefined;
  known: boolean;
  title: string;
  x: number;
  y: number;
  w: number;
  h: number;
  ins: VPort[];
  outs: VPort[];
}

export interface VWire {
  /** Its place in graph.wires. */
  index: number;
  name: string;
  from: VNode;
  fromPort: VPort;
  to: VNode;
  toPort: VPort;
  exec: boolean;
  side: boolean;
  type: string | undefined;
}

export interface View {
  nodes: VNode[];
  byId: Map<string, VNode>;
  wires: VWire[];
  bounds: { x: number; y: number; w: number; h: number };
}

export type TypeLookup = (name: string) => NodeTypeInfo | undefined;

export function typeLookup(types: NodeTypeInfo[]): TypeLookup {
  const m = new Map(types.map((t) => [t.name, t]));
  return (name) => m.get(name);
}

/** "spacesheep.record.set" -> "Record set"; "flow.for_each" -> "For each". */
export function typeTitle(type: string): string {
  const parts = String(type).split(".");
  const words = (parts.length > 1 ? parts.slice(1) : parts).join(" ").replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export const nodeHeight = (rows: number): number => HEAD_H + Math.max(rows, 1) * ROW_H + FOOT_H;

/** Does this graph draw a state node: it has fields, or a wire touches state. */
export function hasState(graph: Graph): boolean {
  return (graph.state?.length ?? 0) > 0 || graph.wires.some((w) => w.from?.node === STATE || w.to?.node === STATE);
}

/** The ports a node shows: its type's, the ones its wires and values use, and in edit mode the "+" ones. */
export function nodePorts(node: GraphNode, graph: Graph, lookup: TypeLookup, edit: boolean): { ins: VPort[]; outs: VPort[]; kind: NodeKind; known: boolean } {
  const flow = FLOW_PORTS[node.type];
  const info = flow ? undefined : lookup(node.type);
  const known = !!flow || (!!info && info.kind !== "flow");
  const kind: NodeKind = flow ? "flow" : known ? info!.kind : "action";
  const ins: VPort[] = [];
  const outs: VPort[] = [];
  const port = (list: VPort[], side: "in" | "out", name: string, exec: boolean, spec?: PortSpec, add = false): VPort => {
    let p = list.find((x) => x.name === name && !x.add);
    if (!p || add) {
      p = { name, side, exec, type: spec?.type, required: !!spec?.required, dx: 0, dy: 0, add, wired: false };
      list.push(p);
    }
    return p;
  };
  for (const i of (flow ?? (known ? info : undefined))?.inputs ?? []) port(ins, "in", i.name, !!i.execution, i);
  if (flow?.kind === "router") for (const r of routePorts(node)) port(outs, "out", r, true);
  for (const o of (flow ?? (known ? info : undefined))?.outputs ?? []) port(outs, "out", o.name, !!o.execution, o);
  if (!flow && kind !== "value" && !outs.some((o) => o.name === "then")) port(outs, "out", "then", true);
  for (const name of Object.keys(node.values ?? {})) {
    if (flow && (name === "routes" || name === "mode" || name === "concurrency")) continue; // settings, not inputs
    port(ins, "in", name, false);
  }
  for (const w of graph.wires) {
    if (w?.from?.node === node.id && typeof w.from.port === "string") {
      port(outs, "out", w.from.port, isExecutionOutput(node, known ? info : undefined, w.from.port)).wired = true;
    }
    if (w?.to?.node === node.id && typeof w.to.port === "string") {
      const src = graph.nodes.find((n) => n.id === w.from?.node);
      const exec = !!src && isExecutionOutput(src, FLOW_PORTS[src.type] ? undefined : lookup(src.type), w.from.port);
      port(ins, "in", w.to.port, exec).wired = true;
    }
  }
  if (edit) {
    if (flow?.anyIn) port(ins, "in", "+", true, undefined, true);
    if (flow?.anyOut) port(outs, "out", "+", true, undefined, true);
    // a type that doesn't list its values (the test types) takes and gives values at ports of any name
    const lists = (l: PortSpec[] | undefined) => (l ?? []).some((p) => !p.execution);
    if (!flow && kind !== "event" && !lists(info?.inputs)) port(ins, "in", "+", false, undefined, true);
    if (!flow && !lists(info?.outputs)) port(outs, "out", "+", false, undefined, true);
  }
  return { ins: order(ins), outs: order(outs), kind, known };
}

/** Execution ports first, then values, then the "+" ones: stable otherwise. */
function order(ports: VPort[]): VPort[] {
  const rank = (p: VPort) => (p.add ? 2 : p.exec ? 0 : 1);
  return ports.map((p, i) => [p, i] as const).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([p]) => p);
}

function place(n: VNode): void {
  n.h = nodeHeight(Math.max(n.ins.length, n.outs.length));
  n.ins.forEach((p, i) => ((p.dx = 0), (p.dy = HEAD_H + i * ROW_H + ROW_H / 2)));
  n.outs.forEach((p, i) => ((p.dx = n.w), (p.dy = HEAD_H + i * ROW_H + ROW_H / 2)));
}

/** A node's box and ports, at 0,0: what the layout needs before anything has a place. */
export function nodeBox(node: GraphNode, graph: Graph, lookup: TypeLookup, edit: boolean): VNode {
  const { ins, outs, kind, known } = nodePorts(node, graph, lookup, edit);
  const v: VNode = {
    id: node.id, node, type: node.type, kind, flow: FLOW_PORTS[node.type]?.kind, known,
    title: node.label || typeTitle(node.type), x: 0, y: 0, w: NODE_W, h: 0, ins, outs,
  };
  place(v);
  return v;
}

function stateBox(graph: Graph): VNode {
  const p = (name: string, side: "in" | "out", type: string | undefined): VPort => ({ name, side, exec: false, type, required: false, dx: 0, dy: 0, add: false, wired: false });
  const ins: VPort[] = [];
  const outs: VPort[] = [];
  for (const f of graph.state ?? []) {
    ins.push(p(`set ${f.name}`, "in", f.type));
    outs.push(p(f.name, "out", f.type));
  }
  for (const w of graph.wires) {
    if (w?.to?.node === STATE && !ins.some((x) => x.name === w.to.port)) ins.push(p(w.to.port, "in", undefined));
    if (w?.from?.node === STATE && !outs.some((x) => x.name === w.from.port)) outs.push(p(w.from.port, "out", undefined));
  }
  const v: VNode = { id: STATE, node: undefined, type: "state", kind: "state", flow: undefined, known: true, title: "State", x: 0, y: 0, w: NODE_W, h: 0, ins, outs };
  place(v);
  return v;
}

/** Every box, unplaced: real nodes in graph order, then the state node when the graph has one. */
export function boxes(graph: Graph, lookup: TypeLookup, edit: boolean): VNode[] {
  const out: VNode[] = [];
  const seen = new Set<string>();
  for (const node of graph.nodes) {
    if (typeof node?.id !== "string" || seen.has(node.id) || node.id === STATE) continue;
    seen.add(node.id);
    out.push(nodeBox(node, graph, lookup, edit));
  }
  if (hasState(graph)) out.push(stateBox(graph));
  return out;
}

/** The whole picture. `at` gives each node's place (a node's own `at` wins). */
export function buildView(graph: Graph, lookup: TypeLookup, at: Map<string, Point>, edit: boolean): View {
  const nodes = boxes(graph, lookup, edit);
  const byId = new Map<string, VNode>();
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const n of nodes) {
    const p = n.node?.at ?? at.get(n.id) ?? { x: 0, y: 0 };
    n.x = p.x;
    n.y = p.y;
    byId.set(n.id, n);
    x0 = Math.min(x0, n.x);
    y0 = Math.min(y0, n.y);
    x1 = Math.max(x1, n.x + n.w);
    y1 = Math.max(y1, n.y + n.h);
  }
  const wires: VWire[] = [];
  graph.wires.forEach((w, index) => {
    const from = byId.get(w?.from?.node);
    const to = byId.get(w?.to?.node);
    if (!from || !to) return;
    const fromPort = from.outs.find((p) => p.name === w.from.port && !p.add);
    const toPort = to.ins.find((p) => p.name === w.to.port && !p.add);
    if (!fromPort || !toPort) return;
    fromPort.wired = toPort.wired = true;
    wires.push({ index, name: wireName(w), from, fromPort, to, toPort, exec: fromPort.exec, side: w.side === true, type: fromPort.type ?? toPort.type });
  });
  const bounds = nodes.length ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : { x: 0, y: 0, w: 0, h: 0 };
  return { nodes, byId, wires, bounds };
}

/** A wire's curve between two pins, as an SVG path: leaves to the right, arrives from the left. */
export function wirePath(x1: number, y1: number, x2: number, y2: number): string {
  const d = Math.max(36, Math.min(160, Math.abs(x2 - x1) / 2)) + (x2 < x1 ? Math.min(120, (x1 - x2) / 4) : 0);
  return `M${r(x1)},${r(y1)}C${r(x1 + d)},${r(y1)} ${r(x2 - d)},${r(y2)} ${r(x2)},${r(y2)}`;
}
const r = (n: number) => Math.round(n * 10) / 10;

/** One colour per kind of value, the same everywhere: the class that sets a data wire's and pin's colour. */
export function typeClass(type: string | undefined): string {
  const t = (type ?? "").split("<")[0]!.toLowerCase();
  switch (t) {
    case "":
    case "any":
    case "json":
      return "t-any";
    case "string":
    case "text":
      return "t-text";
    case "number":
    case "int":
    case "integer":
    case "float":
      return "t-num";
    case "boolean":
    case "bool":
      return "t-bool";
    case "list":
    case "array":
      return "t-list";
    case "object":
    case "record":
    case "map":
      return "t-obj";
    default: {
      let h = 0;
      for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) >>> 0;
      return `t-x${h % 3}`;
    }
  }
}
