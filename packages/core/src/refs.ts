// {{ node.port }} refs in a node's text values. A ref reads another node's output: the node gets a ref input named
// "node.port" (GraphNode.refInputs) and a data wire from node.port into it, and the text keeps {{ node.port }}, which
// the engine fills from that input (docs/semantics.md, 4). checkGraph checks them; syncRefInputs keeps them in step
// with the text as it's typed.
import type { Graph, GraphNode, GraphWire, PortSpec } from "./contract.ts";
import { STATE_NODE } from "./plan.ts";

export interface Ref {
  /** "find.record": the ref input's name. A ref in text may go on with a path into its value: {{ find.record.title }}. */
  name: string;
  node: string;
  port: string;
}

/** The engine's own pattern (engine.ts template): what's between {{ and }}, trimmed. */
const TEMPLATE = /\{\{\s*([^{}]+?)\s*\}\}/g;
/** node.port, then a path: the first dot after the node ends the port (a port name has no dot). */
const NODE_PORT_PATH = /^([a-z][a-z0-9_]{0,31})\.([^.\s]+)(?:\.(\S+))?$/;

/** A ref input's name split into node and port; undefined when it isn't node.port (no path: that stays in the text). */
export function parseRef(name: string): Ref | undefined {
  const m = NODE_PORT_PATH.exec(name);
  return m && m[3] === undefined ? { name, node: m[1]!, port: m[2]! } : undefined;
}

/**
 * The node.port refs in a node's text values, each port once, in order. A value's texts are its own, or those at any
 * depth of an object or list (the engine fills them all); keys aren't read.
 */
export function refsIn(node: GraphNode): Ref[] {
  const out: Ref[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === "string") {
      if (!v.includes("{{")) return;
      for (const m of v.matchAll(TEMPLATE)) {
        const p = NODE_PORT_PATH.exec(m[1]!);
        const name = p && `${p[1]}.${p[2]}`;
        if (p && !out.some((o) => o.name === name)) out.push({ name: name!, node: p[1]!, port: p[2]! });
      }
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (typeof v === "object" && v !== null) for (const k of Object.keys(v)) walk((v as Record<string, unknown>)[k]);
  };
  for (const k of Object.keys(node.values ?? {})) walk(node.values![k]);
  return out;
}

/**
 * The graph with every node's ref inputs and their wires matching its text: a ref to a node (or state field) in the
 * graph gets a ref input and a data wire from it; a ref input whose ref is gone loses its wire. Refs to a node that
 * isn't there, or to the node itself, get nothing (checkGraph says why). The same graph back when nothing changes.
 */
export function syncRefInputs(graph: Graph): Graph {
  const ids = new Set(graph.nodes.map((n) => n.id));
  const fields = new Set((graph.state ?? []).map((f) => f.name));
  const want = new Map<string, Ref[]>();
  const had = new Map<string, Set<string>>();
  let changed = false;
  const nodes = graph.nodes.map((n) => {
    const refs = refsIn(n).filter((r) => (r.node === STATE_NODE ? fields.has(r.port) : r.node !== n.id && ids.has(r.node)));
    want.set(n.id, refs);
    const old = n.refInputs ?? [];
    had.set(n.id, new Set(old.map((p) => p.name)));
    if (old.length === refs.length && old.every((p, i) => p.name === refs[i]!.name)) return n;
    changed = true;
    const next: GraphNode = { ...n };
    const kept: PortSpec[] = refs.map((r) => old.find((p) => p.name === r.name) ?? { name: r.name });
    if (kept.length) next.refInputs = kept;
    else delete next.refInputs;
    return next;
  });
  const carries = (w: GraphWire, r: Ref) => w.from.node === r.node && w.from.port === r.port && w.to.port === r.name;
  // A wire into a ref input that's no longer wanted goes; every wanted one has its wire.
  const wires = graph.wires.filter((w) => {
    if (!had.get(w.to.node)?.has(w.to.port)) return true;
    const keep = want.get(w.to.node)!.some((r) => r.name === w.to.port);
    if (!keep) changed = true;
    return keep;
  });
  for (const [id, refs] of want) {
    for (const r of refs) {
      if (wires.some((w) => w.to.node === id && carries(w, r))) continue;
      wires.push({ from: { node: r.node, port: r.port }, to: { node: id, port: r.name } });
      changed = true;
    }
  }
  return changed ? { ...graph, nodes, wires } : graph;
}

/** What a graph knows about a ref's source, for refProblems: checkGraph and compile each answer from their own model. */
export interface RefSources {
  /** A data wire from `from`.`port` ends at the ref input `to`. */
  wired(to: string, from: string, port: string): boolean;
  field(name: string): boolean;
  /** undefined: no node with that id; else whether it has run when the reader starts (upstream of it, or a value node). */
  before(node: string): boolean | undefined;
}

/** Each way a node's ref inputs are wrong, with the words checkGraph and compile both use. */
export function refProblems(node: GraphNode, src: RefSources): { port: string; message: string }[] {
  const out: { port: string; message: string }[] = [];
  for (const r of Array.isArray(node.refInputs) ? node.refInputs : []) {
    const name = typeof r?.name === "string" ? r.name : "";
    const ref = parseRef(name);
    const say = (message: string) => out.push({ port: name, message });
    if (!ref) {
      say(`${node.id}: ref input ${JSON.stringify(name)} must be node.port`);
      continue;
    }
    const at = `${node.id}: {{ ${name} }}`;
    if (ref.node === STATE_NODE ? !src.field(ref.port) : src.before(ref.node) === undefined) {
      say(ref.node === STATE_NODE ? `${at} reads state field ${ref.port}, which isn't in the graph` : `${at} reads ${ref.node}, which isn't in the graph`);
      continue;
    }
    if (!src.wired(name, ref.node, ref.port)) say(`${at} needs a wire from ${name}`);
    if (ref.node !== STATE_NODE && !src.before(ref.node)) say(`${at} reads ${ref.node}, which doesn't run before ${node.id}`);
  }
  return out;
}
