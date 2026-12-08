// A graph, compiled once per run into what the walker needs: each node's wires by port, the For each bodies,
// what is upstream of each Join. Pure: the same graph and node types give the same plan (docs/semantics.md, 1-4).
import type { Graph, GraphNode, Json, NodeKind, NodeTypeInfo } from "./contract.ts";
import { isObject, parseDuration, setOwn } from "./util.ts";
import { refProblems } from "./refs.ts";

export type FlowKind = "router" | "parallel" | "for_each" | "collect" | "join" | "wait";

const FLOW_TYPES: Record<string, { kind: FlowKind; execOut: string[] }> = {
  "flow.router": { kind: "router", execOut: [] },
  "flow.parallel": { kind: "parallel", execOut: [] },
  "flow.for_each": { kind: "for_each", execOut: ["each", "done"] },
  "flow.collect": { kind: "collect", execOut: ["then"] },
  "flow.join": { kind: "join", execOut: ["then"] },
  "flow.wait": { kind: "wait", execOut: ["then", "timeout"] },
};

export const STATE_NODE = "state";
export const DEFAULT_TIMEOUT = "60s";
export const MAX_ITEMS = 10_000;
/** The most a For each's items may take as JSON: the list is held whole while it runs. Over it, the run fails with code "items_too_big". */
export const MAX_ITEMS_BYTES = 8 * 1024 * 1024;

export interface ExecTarget {
  node: NodePlan;
  port: string;
  side: boolean;
}

export interface DataWire {
  /** "state": a state field. "iter": a For each's item/index (the iteration step). "step": a node's step. */
  kind: "state" | "iter" | "step";
  src: NodePlan | undefined;
  port: string;
  hasDefault: boolean;
  default: Json | undefined;
  /** How many levels of the reader's place the source's step id shares; -1 when it can never have a value there. */
  depth: number;
}

export interface Route {
  port: string;
  when: Record<string, Json> | undefined;
}

export interface NodePlan {
  id: string;
  node: GraphNode;
  type: NodeTypeInfo;
  kind: NodeKind;
  flow: FlowKind | undefined;
  /** The For each nodes around it, outermost first. */
  chain: string[];
  reachable: boolean;
  exec: Map<string, ExecTarget[]>;
  allExec: ExecTarget[];
  dataIn: [string, DataWire[]][];
  stateSets: { port: string; field: string; shared: boolean }[];
  required: string[];
  timeoutMs: number;
  timeoutText: string;
  retry: { max: number; initial: number; backoff: number; maxInterval: number } | undefined;
  /** Join: every node that can reach it over non-side execution wires. */
  upstream: Set<string> | undefined;
  joinAny: boolean;
  /** For each: the Collects directly in its body, in graph order. */
  collects: NodePlan[];
  concurrency: number;
  routes: Route[] | undefined;
  /** Execution output names the host type declares (to route a resumed answer). */
  execOut: Set<string>;
}

/** A wire as the graph has it, whatever its kind: replay uses only these (no node type needed). */
export interface RawWire {
  port: string;
  to: string;
  toPort: string;
  side: boolean;
}

export interface Plan {
  nodes: Map<string, NodePlan>;
  /** Every wire leaving a node, in graph order. */
  raw: Map<string, RawWire[]>;
  event: NodePlan | undefined;
  fields: Map<string, { default: Json; shared: boolean }>;
  nodeTypes: Record<string, string>;
  error: string | undefined;
}

const NO_TARGETS: ExecTarget[] = [];
export function targets(p: NodePlan, port: string): ExecTarget[] {
  if (port === "*") return p.allExec;
  return p.exec.get(port) ?? NO_TARGETS;
}

function flowType(name: string, kind: FlowKind): NodeTypeInfo {
  return { name, kind: "flow", inputs: [], outputs: FLOW_TYPES[name]!.execOut.map((n) => ({ name: n, execution: true })), version: "1" };
}

function isExecOut(p: NodePlan, port: string): boolean {
  if (p.kind === "value") return false;
  if (port === "failed") return true;
  switch (p.flow) {
    case "parallel":
      return true;
    case "router":
      return port === "else" || p.routes!.some((r) => r.port === port);
    case undefined:
      return port === "then" || p.execOut.has(port);
    default:
      return p.execOut.has(port);
  }
}

export function compile(graph: Graph, nodeType: (name: string) => NodeTypeInfo | undefined): Plan {
  const plan: Plan = { nodes: new Map(), raw: new Map(), event: undefined, fields: new Map(), nodeTypes: {}, error: undefined };
  const fail = (message: string): Plan => {
    plan.error ??= message;
    return plan;
  };

  for (const f of graph.state ?? []) {
    plan.fields.set(f.name, { default: f.default ?? null, shared: f.scope === "GRAPH_STATE_SCOPE_EVERY_RUN" });
  }

  // ---- nodes ----
  if (!Array.isArray(graph.nodes) || !Array.isArray(graph.wires)) return fail("graph needs nodes and wires");
  const events: NodePlan[] = [];
  for (const node of graph.nodes) {
    if (typeof node?.id !== "string" || !/^[a-z][a-z0-9_]{0,31}$/.test(node.id)) return fail(`bad node id: ${String(node?.id)}`);
    if (node.id === STATE_NODE) return fail(`node id "${STATE_NODE}" is reserved for state fields`);
    if (plan.nodes.has(node.id)) return fail(`two nodes are called ${node.id}`);
    // Own keys only: a node whose type is "constructor" is an unknown type, not Object's constructor.
    const flow = Object.prototype.hasOwnProperty.call(FLOW_TYPES, node.type) ? FLOW_TYPES[node.type] : undefined;
    let type: NodeTypeInfo | undefined;
    if (flow) type = flowType(node.type, flow.kind);
    else if (typeof node.type === "string" && node.type.startsWith("flow.")) return fail(`unknown node type: ${node.type}`);
    else {
      type = nodeType(node.type);
      if (!type || type.kind === "flow") {
        // Keep going with a stand-in, so a journal whose type has since gone can still be replayed.
        fail(`unknown node type: ${node.type}`);
        type = { name: String(node.type), kind: "action", inputs: [], outputs: [] };
      } else setOwn(plan.nodeTypes, node.type, type.version ?? "");
    }
    const timeoutText = node.timeout ?? type.timeout ?? DEFAULT_TIMEOUT;
    const timeoutMs = parseDuration(timeoutText);
    if (timeoutMs === undefined) return fail(`${node.id}: bad timeout ${JSON.stringify(timeoutText)}`);
    let retry: NodePlan["retry"];
    if (node.retry && node.retry.maxAttempts > 1) {
      const initial = node.retry.initialInterval === undefined ? 1000 : parseDuration(node.retry.initialInterval);
      const maxInterval = node.retry.maxInterval === undefined ? 300_000 : parseDuration(node.retry.maxInterval);
      if (initial === undefined || maxInterval === undefined) return fail(`${node.id}: bad retry interval`);
      const backoff = typeof node.retry.backoff === "number" && node.retry.backoff > 0 ? node.retry.backoff : 2;
      retry = { max: Math.floor(node.retry.maxAttempts), initial, backoff, maxInterval };
    }
    const p: NodePlan = {
      id: node.id,
      node,
      type,
      kind: type.kind,
      flow: flow?.kind,
      chain: [],
      reachable: false,
      exec: new Map(),
      allExec: [],
      dataIn: [],
      stateSets: [],
      required: [],
      timeoutMs,
      timeoutText,
      retry,
      upstream: undefined,
      joinAny: false,
      collects: [],
      concurrency: 1,
      routes: undefined,
      execOut: new Set(),
    };
    for (const o of type.outputs ?? []) if (o.execution) p.execOut.add(o.name);
    for (const i of type.inputs ?? []) if (i.required && !i.execution) p.required.push(i.name);
    const values = node.values ?? {};
    if (p.flow === "router") {
      const routes = values.routes ?? [];
      if (!Array.isArray(routes)) return fail(`${node.id}: routes must be a list`);
      p.routes = [];
      for (const r of routes) {
        if (!isObject(r) || typeof r.port !== "string") return fail(`${node.id}: each route needs a port`);
        if (r.when !== undefined && !isObject(r.when)) return fail(`${node.id}: a route's when must be an object`);
        p.routes.push({ port: r.port, when: r.when as Record<string, Json> | undefined });
      }
    } else if (p.flow === "join") {
      if (values.mode !== undefined && values.mode !== "all" && values.mode !== "any") return fail(`${node.id}: mode must be all or any`);
      p.joinAny = values.mode === "any";
    } else if (p.flow === "for_each") {
      const c = values.concurrency;
      if (c !== undefined && (typeof c !== "number" || !Number.isInteger(c) || c < 1)) return fail(`${node.id}: concurrency must be a whole number from 1`);
      p.concurrency = (c as number | undefined) ?? 1;
    }
    plan.nodes.set(node.id, p);
    if (p.kind === "event") events.push(p);
  }
  for (const w of graph.wires) {
    if (typeof w?.from?.node !== "string" || typeof w.to?.node !== "string") continue;
    let list = plan.raw.get(w.from.node);
    if (!list) plan.raw.set(w.from.node, (list = []));
    list.push({ port: w.from.port, to: w.to.node, toPort: w.to.port, side: w.side === true });
  }
  if (plan.error) return plan;
  if (events.length !== 1) return fail(`graph needs exactly one event node, found ${events.length}`);
  plan.event = events[0]!;

  // ---- wires ----
  const dataIn = new Map<NodePlan, Map<string, { from: string; port: string; hasDefault: boolean; default: Json | undefined }[]>>();
  const stateWired = new Set<string>();
  for (const w of graph.wires) {
    if (!w?.from || !w.to || typeof w.from.node !== "string" || typeof w.to.node !== "string") return fail("a wire needs from and to");
    const to = w.to.node === STATE_NODE ? undefined : plan.nodes.get(w.to.node);
    if (w.to.node !== STATE_NODE && !to) return fail(`a wire ends at ${w.to.node}, which isn't in the graph`);
    if (w.from.node === STATE_NODE) {
      if (!to) return fail("a wire can't go from state to state");
      if (!plan.fields.has(w.from.port)) return fail(`no state field called ${w.from.port}`);
      addData(to, w.to.port, { from: STATE_NODE, port: w.from.port, hasDefault: w.default !== undefined, default: w.default });
      continue;
    }
    const from = plan.nodes.get(w.from.node);
    if (!from) return fail(`a wire starts at ${w.from.node}, which isn't in the graph`);
    if (!to) {
      const field = w.to.port.startsWith("set ") ? w.to.port.slice(4) : "";
      const f = plan.fields.get(field);
      if (!f) return fail(`no state field to set at port ${JSON.stringify(w.to.port)}`);
      if (stateWired.has(field)) return fail(`two wires set state field ${field}`);
      stateWired.add(field);
      from.stateSets.push({ port: w.from.port, field, shared: f.shared });
      continue;
    }
    if (isExecOut(from, w.from.port)) {
      if (to.kind === "value" || to.kind === "event") return fail(`${to.id} can't be started by an execution wire`);
      const side = w.side === true;
      if (side && to.flow === "join") return fail(`a side wire can't go into Join ${to.id}`);
      const t: ExecTarget = { node: to, port: w.to.port, side };
      let list = from.exec.get(w.from.port);
      if (!list) from.exec.set(w.from.port, (list = []));
      list.push(t);
      from.allExec.push(t);
    } else {
      addData(to, w.to.port, { from: from.id, port: w.from.port, hasDefault: w.default !== undefined, default: w.default });
    }
  }
  function addData(to: NodePlan, port: string, w: { from: string; port: string; hasDefault: boolean; default: Json | undefined }): void {
    let ports = dataIn.get(to);
    if (!ports) dataIn.set(to, (ports = new Map()));
    let list = ports.get(port);
    if (!list) ports.set(port, (list = []));
    list.push(w);
  }

  // ---- no execution cycles ----
  const colour = new Map<NodePlan, 1 | 2>();
  for (const root of plan.nodes.values()) {
    if (colour.has(root)) continue;
    const stack: [NodePlan, number][] = [[root, 0]];
    colour.set(root, 1);
    while (stack.length) {
      const top = stack[stack.length - 1]!;
      const t = top[0].allExec[top[1]++];
      if (!t) {
        colour.set(top[0], 2);
        stack.pop();
      } else if (colour.get(t.node) === 1) return fail(`execution wires loop through ${t.node.id}`);
      else if (!colour.has(t.node)) {
        colour.set(t.node, 1);
        stack.push([t.node, 0]);
      }
    }
  }

  // ---- For each bodies: every node's chain ----
  plan.event.reachable = true;
  const queue: NodePlan[] = [plan.event];
  for (let qi = 0; qi < queue.length; qi++) {
    const p = queue[qi]!;
    if (p.flow === "collect" && p.chain.length === 0) return fail(`Collect ${p.id} must be inside a For each`);
    for (const [port, list] of p.exec) {
      let chain = p.chain;
      if (p.flow === "for_each" && port === "each") chain = [...p.chain, p.id];
      else if (p.flow === "collect" && port === "then") chain = p.chain.slice(0, -1);
      for (const t of list) {
        if (!t.node.reachable) {
          t.node.reachable = true;
          t.node.chain = chain;
          queue.push(t.node);
        } else if (!sameChain(t.node.chain, chain)) {
          return fail(`${t.node.id} is both inside and outside a For each body (${where(t.node.chain)} and ${where(chain)})`);
        }
      }
    }
  }
  for (const p of plan.nodes.values()) {
    if (p.flow === "collect" && p.reachable) plan.nodes.get(p.chain[p.chain.length - 1]!)!.collects.push(p);
  }

  // ---- value nodes live in the deepest body they read from ----
  const srcChain = (w: { from: string; port: string }): string[] | undefined => {
    if (w.from === STATE_NODE) return [];
    const src = plan.nodes.get(w.from)!;
    if (src.kind === "value") return valueChain(src);
    if (!src.reachable) return undefined;
    if (src.flow === "for_each" && (w.port === "item" || w.port === "index")) return [...src.chain, src.id];
    if (src.flow === "collect") return src.chain.slice(0, -1);
    return src.chain;
  };
  const valueState = new Map<NodePlan, 1 | 2>();
  let valueError: string | undefined;
  function valueChain(v: NodePlan): string[] {
    const s = valueState.get(v);
    if (s === 2) return v.chain;
    if (s === 1) {
      valueError ??= `value nodes read each other in a loop through ${v.id}`;
      return v.chain;
    }
    valueState.set(v, 1);
    let chain: string[] = [];
    for (const list of dataIn.get(v)?.values() ?? []) {
      for (const w of list) {
        const c = srcChain(w);
        if (!c) continue;
        if (isPrefix(chain, c)) chain = c;
        else if (!isPrefix(c, chain)) valueError ??= `${v.id} reads from two different For each bodies`;
      }
    }
    v.chain = chain;
    v.reachable = true;
    valueState.set(v, 2);
    return chain;
  }
  for (const p of plan.nodes.values()) if (p.kind === "value") valueChain(p);
  if (valueError) return fail(valueError);

  // ---- refs: each ref input reads node.port through its own wire, from a node that has run by then ----
  for (const p of plan.nodes.values()) {
    if (!p.node.refInputs?.length) continue;
    const ports = dataIn.get(p);
    const ref = refProblems(p.node, {
      wired: (to, from, port) => !!ports?.get(to)?.some((w) => w.from === from && w.port === port),
      field: (name) => plan.fields.has(name),
      before: (id) => {
        const src = plan.nodes.get(id);
        return src && (src.kind === "value" || runsBefore(src, p));
      },
    })[0];
    if (ref) return fail(ref.message);
  }

  // ---- data wires, with how deep each source is ----
  for (const [to, ports] of dataIn) {
    for (const [port, list] of ports) {
      const wires: DataWire[] = [];
      for (const w of list) {
        const src = w.from === STATE_NODE ? undefined : plan.nodes.get(w.from)!;
        const c = srcChain(w);
        const kind: DataWire["kind"] = !src ? "state" : src.flow === "for_each" && (w.port === "item" || w.port === "index") ? "iter" : "step";
        wires.push({ kind, src, port: w.port, hasDefault: w.hasDefault, default: w.default, depth: c && isPrefix(c, to.chain) ? c.length : -1 });
      }
      to.dataIn.push([port, wires]);
    }
  }

  // ---- state sets only from outside every For each ----
  for (const p of plan.nodes.values()) {
    if (!p.stateSets.length) continue;
    const depth = p.flow === "collect" ? p.chain.length - 1 : p.chain.length;
    if (depth > 0) return fail(`state field ${p.stateSets[0]!.field} is set inside a For each (${p.id}): set it from a Collect`);
  }

  // ---- what is upstream of each Join ----
  const back = new Map<NodePlan, NodePlan[]>();
  for (const p of plan.nodes.values()) {
    for (const t of p.allExec) {
      if (t.side) continue;
      let list = back.get(t.node);
      if (!list) back.set(t.node, (list = []));
      list.push(p);
    }
  }
  for (const p of plan.nodes.values()) {
    if (p.flow !== "join") continue;
    const up = new Set<string>();
    const todo = [...(back.get(p) ?? [])];
    while (todo.length) {
      const n = todo.pop()!;
      if (up.has(n.id)) continue;
      up.add(n.id);
      for (const b of back.get(n) ?? []) todo.push(b);
    }
    p.upstream = up;
  }
  return plan;
}

/** Every node a reset of `node` forgets: it, and all that is downstream of it over any wire (not through state). */
export function downstream(plan: Plan, node: string): Set<string> {
  const out = new Set<string>([node]);
  const todo = [node];
  while (todo.length) {
    for (const w of plan.raw.get(todo.pop()!) ?? []) {
      if (w.to !== STATE_NODE && !out.has(w.to)) {
        out.add(w.to);
        todo.push(w.to);
      }
    }
  }
  return out;
}

function sameChain(a: string[], b: string[]): boolean {
  return a.length === b.length && isPrefix(a, b);
}
function isPrefix(a: string[], b: string[]): boolean {
  if (a.length > b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
function where(chain: string[]): string {
  return chain.length ? `in ${chain.join(" > ")}` : "outside";
}

/** `to` can be reached from `from` over execution wires: `from` has run by the time `to` starts. compile and checkGraph both use it. */
export function runsBefore<T extends { allExec: { node: T }[] }>(from: T, to: T): boolean {
  const seen = new Set<T>([from]);
  const todo = [from];
  while (todo.length) {
    for (const t of todo.pop()!.allExec) {
      if (t.node === to) return true;
      if (!seen.has(t.node)) seen.add(t.node), todo.push(t.node);
    }
  }
  return false;
}
