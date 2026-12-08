// Every problem a graph has, not only the first: what an editor shows while you draw. The errors are `compile`'s
// rules (plan.ts), one for one and with the same words, so a graph has no error here exactly when `compile` takes it,
// but for three: two declared types that don't fit (typeMismatch), and a typed value a "choice" port doesn't list
// (notAChoice), refuse a save while compile lets them run, so a run already going, or a workflow saved before a host
// retyped a port or changed its choices, isn't failed by it; and a {{ node.port }} with no wire into it (unwiredRef),
// which always fills in empty, so a save and a start by hand refuse it while a run that is triggered goes on as before.
// The warnings are what `compile` lets through but a person should see: nodes nothing reaches, required inputs with
// no value, ports a type doesn't have. Pure, like `compile`.
import type { Graph, GraphNode, GraphProblem, GraphWire, Json, NodeKind, NodeTypeInfo, PortChoice, PortSpec } from "./contract.ts";
import { DEFAULT_TIMEOUT, MAX_ITEMS, runsBefore, STATE_NODE, type FlowKind } from "./plan.ts";
import { refProblems, refsIn, type RefSources } from "./refs.ts";
import { isObject, parseDuration } from "./util.ts";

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

/** The flow nodes' ports (docs/semantics.md, 4). Their execution outputs are the ones `compile` knows. */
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

/** A flow type's ports. Own keys only, as `compile` reads FLOW_TYPES: a node of type "constructor" is an unknown type. */
const flowPorts = (type: string): FlowPorts | undefined => (Object.hasOwn(FLOW_PORTS, type) ? FLOW_PORTS[type] : undefined);

/** The flow node types as a registry would list them, with their data ports. */
export const FLOW_NODE_TYPES: NodeTypeInfo[] = Object.entries(FLOW_PORTS).map(([name, f]) => ({ name, kind: "flow", inputs: f.inputs, outputs: f.outputs, version: "1" }));

/** A router's route ports, as far as its `values.routes` can be read. */
/**
 * A node type as a run keeps it: without its ports' `choices`. Those are the editor's (a maker's newest sessions, say),
 * so they stay out of what's stored for a run and of what comes back in exports and replays.
 */
export function withoutChoices(t: NodeTypeInfo): NodeTypeInfo {
  const strip = (ports: PortSpec[] | undefined) => ports?.map((p) => (p && "choices" in p ? (({ choices: _, ...rest }) => rest)(p) : p));
  if (![...(t.inputs ?? []), ...(t.outputs ?? [])].some((p) => p && "choices" in p)) return t;
  return { ...t, inputs: strip(t.inputs)!, outputs: strip(t.outputs)! };
}

export function routePorts(node: GraphNode): string[] {
  const routes = node.values?.routes;
  if (!Array.isArray(routes)) return [];
  const out: string[] = [];
  for (const r of routes) if (isObject(r) && typeof r.port === "string" && !out.includes(r.port)) out.push(r.port);
  return out;
}

/**
 * Is a wire leaving `node` at `port` an execution wire? `compile`'s rule: the port is an execution output of the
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

/** An error of checkGraph's that compile doesn't make: two declared types that don't fit. A save refuses it; a run doesn't. */
export const typeMismatch = (p: GraphProblem): boolean => p.severity === "error" && / gives .+, but .+ (takes|is) /.test(p.message);

/** An error of checkGraph's that compile doesn't make: a "choice" port holds a typed value that isn't one of its choices. */
export const notAChoice = (p: GraphProblem): boolean => p.severity === "error" && / takes one of its choices, not /.test(p.message);

/** An error of checkGraph's that compile doesn't make: a {{ node.port }} in a text value with no wire into it, so it fills in empty. */
export const unwiredRef = (p: GraphProblem): boolean => p.severity === "error" && / \}\} has no wire, so it fills in empty$/.test(p.message);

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

interface Target {
  node: N;
  port: string;
  side: boolean;
}
interface DataIn {
  from: string;
  port: string;
}
interface N {
  id: string;
  node: GraphNode;
  type: NodeTypeInfo;
  known: boolean;
  kind: NodeKind;
  flow: FlowKind | undefined;
  chain: string[];
  reachable: boolean;
  exec: Map<string, Target[]>;
  allExec: Target[];
  dataIn: Map<string, DataIn[]>;
  read: boolean;
  stateSets: string[];
}

export const wireName = (w: GraphWire): string => `${w.from.node}.${w.from.port}->${w.to.node}.${w.to.port}`;

export function checkGraph(graph: Graph, nodeType: (name: string) => NodeTypeInfo | undefined): GraphProblem[] {
  const problems: GraphProblem[] = [];
  const seen = new Set<string>();
  const add = (severity: GraphProblem["severity"], message: string, at: { node?: string; port?: string; wire?: string }): void => {
    const key = `${severity}|${at.node ?? ""}|${at.port ?? ""}|${at.wire ?? ""}|${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    problems.push({ ...at, message, severity });
  };
  const err = (message: string, at: { node?: string; port?: string; wire?: string } = {}) => add("error", message, at);
  const warn = (message: string, at: { node?: string; port?: string; wire?: string } = {}) => add("warning", message, at);

  if (!Array.isArray(graph?.nodes) || !Array.isArray(graph.wires)) {
    err("graph needs nodes and wires");
    return problems;
  }
  const notObject = [...graph.nodes, ...graph.wires].findIndex((x) => !isObject(x));
  if (notObject >= 0) {
    err(notObject < graph.nodes.length ? `graph.nodes[${notObject}]: must be an object` : `graph.wires[${notObject - graph.nodes.length}]: must be an object`);
    return problems;
  }
  const fields = new Map<string, { type: string | undefined }>();
  for (const f of graph.state ?? []) fields.set(f.name, { type: f.type });

  // ---- nodes ----
  const nodes = new Map<string, N>();
  const events: N[] = [];
  for (const node of graph.nodes) {
    if (typeof node?.id !== "string" || !/^[a-z][a-z0-9_]{0,31}$/.test(node.id)) {
      err(`bad node id: ${String(node?.id)}`, typeof node?.id === "string" ? { node: node.id } : {});
      continue;
    }
    const at = { node: node.id };
    if (node.id === STATE_NODE) {
      err(`node id "${STATE_NODE}" is reserved for state fields`, at);
      continue;
    }
    if (nodes.has(node.id)) {
      err(`two nodes are called ${node.id}`, at);
      continue;
    }
    const flow = flowPorts(node.type);
    let type: NodeTypeInfo | undefined;
    let known = true;
    if (flow) type = { name: node.type, kind: "flow", inputs: flow.inputs, outputs: flow.outputs, version: "1" };
    else {
      type = typeof node.type === "string" && node.type.startsWith("flow.") ? undefined : nodeType(node.type);
      if (!type || type.kind === "flow") {
        err(`unknown node type: ${node.type}`, at);
        known = false;
        type = { name: String(node.type), kind: "action", inputs: [], outputs: [] };
      }
    }
    const timeoutText = node.timeout ?? type.timeout ?? DEFAULT_TIMEOUT;
    if (parseDuration(timeoutText) === undefined) err(`${node.id}: bad timeout ${JSON.stringify(timeoutText)}`, at);
    if (node.retry && node.retry.maxAttempts > 1) {
      const initial = node.retry.initialInterval === undefined ? 1000 : parseDuration(node.retry.initialInterval);
      const maxInterval = node.retry.maxInterval === undefined ? 300_000 : parseDuration(node.retry.maxInterval);
      if (initial === undefined || maxInterval === undefined) err(`${node.id}: bad retry interval`, at);
    }
    const values = node.values ?? {};
    if (flow?.kind === "router") {
      const routes = values.routes ?? [];
      if (!Array.isArray(routes)) err(`${node.id}: routes must be a list`, at);
      else {
        for (const r of routes) {
          if (!isObject(r) || typeof r.port !== "string") err(`${node.id}: each route needs a port`, at);
          else if (r.when !== undefined && !isObject(r.when)) err(`${node.id}: a route's when must be an object`, { ...at, port: r.port });
        }
      }
    } else if (flow?.kind === "join") {
      if (values.mode !== undefined && values.mode !== "all" && values.mode !== "any") err(`${node.id}: mode must be all or any`, at);
    } else if (flow?.kind === "for_each") {
      const c = values.concurrency;
      if (c !== undefined && (typeof c !== "number" || !Number.isInteger(c) || c < 1)) err(`${node.id}: concurrency must be a whole number from 1`, at);
      if (Array.isArray(values.items) && values.items.length > MAX_ITEMS) {
        warn(`${node.id}: items has ${values.items.length}, and a For each takes at most ${MAX_ITEMS}`, { ...at, port: "items" });
      }
    }
    const n: N = {
      id: node.id, node, type, known, kind: type.kind, flow: flow?.kind, chain: [], reachable: false,
      exec: new Map(), allExec: [], dataIn: new Map(), read: false, stateSets: [],
    };
    nodes.set(node.id, n);
    if (n.kind === "event") events.push(n);
  }
  if (events.length !== 1) err(`graph needs exactly one event node, found ${events.length}`);

  // ---- wires ----
  const dataOut = (n: N, port: string): PortSpec | undefined => n.type.outputs?.find((o) => !o.execution && o.name === port);
  const declares = (ports: PortSpec[] | undefined, execution: boolean) => (ports ?? []).some((p) => !!p.execution === execution);
  const stateWired = new Set<string>();
  const addData = (to: N, port: string, w: DataIn): void => {
    let list = to.dataIn.get(port);
    if (!list) to.dataIn.set(port, (list = []));
    list.push(w);
  };
  /** A data wire's end at a node: does the type have that input, and does the value fit it? */
  const dataEnd = (to: N, port: string, fromType: string | undefined, said: string, wire: string): void => {
    if (!to.known) return;
    // A ref input ({{ node.port }} in a text value) is one of the node's inputs too.
    const spec = to.type.inputs?.find((i) => i.name === port) ?? refInputOf(to.node, port);
    if (spec?.execution) warn(`${said} is a value, but ${to.id}.${port} starts the node: use an execution output`, { node: to.id, port, wire });
    else if (!spec && to.flow === "join") warn(`${said} is a value, and a Join takes only execution wires`, { node: to.id, port, wire });
    else if (!spec && declares(to.type.inputs, false)) warn(`${to.id} has no input called ${port}`, { node: to.id, port, wire });
    else if (spec && !typesFit(fromType, spec.type)) err(`${said} gives ${fromType}, but ${to.id}.${port} takes ${spec.type}`, { node: to.id, port, wire });
  };
  for (const w of graph.wires) {
    if (!w?.from || !w.to || typeof w.from.node !== "string" || typeof w.to.node !== "string" || typeof w.from.port !== "string" || typeof w.to.port !== "string") {
      err("a wire needs from and to");
      continue;
    }
    const wire = wireName(w);
    const to = w.to.node === STATE_NODE ? undefined : nodes.get(w.to.node);
    const toMissing = w.to.node !== STATE_NODE && !to;
    if (toMissing) err(`a wire ends at ${w.to.node}, which isn't in the graph`, { wire });
    if (w.from.node === STATE_NODE) {
      if (toMissing) continue;
      if (!to) err("a wire can't go from state to state", { wire });
      else if (!fields.has(w.from.port)) err(`no state field called ${w.from.port}`, { wire, node: to.id, port: w.to.port });
      else {
        addData(to, w.to.port, { from: STATE_NODE, port: w.from.port });
        dataEnd(to, w.to.port, fields.get(w.from.port)!.type, `state.${w.from.port}`, wire);
      }
      continue;
    }
    const from = nodes.get(w.from.node);
    if (!from) {
      err(`a wire starts at ${w.from.node}, which isn't in the graph`, { wire });
      continue;
    }
    if (toMissing) continue;
    const exec = isExecutionOutput(from.node, from.known ? from.type : undefined, w.from.port);
    if (!to) {
      const field = w.to.port.startsWith("set ") ? w.to.port.slice(4) : "";
      const f = fields.get(field);
      if (!f) err(`no state field to set at port ${JSON.stringify(w.to.port)}`, { wire, node: from.id, port: w.from.port });
      else if (stateWired.has(field)) err(`two wires set state field ${field}`, { wire, node: from.id, port: w.from.port });
      else {
        stateWired.add(field);
        from.stateSets.push(field);
        from.read = true;
        if (!exec && !typesFit(dataOut(from, w.from.port)?.type, f.type)) {
          err(`${from.id}.${w.from.port} gives ${dataOut(from, w.from.port)!.type}, but state field ${field} is ${f.type}`, { wire, node: from.id, port: w.from.port });
        }
      }
      continue;
    }
    if (exec) {
      if (to.kind === "value" || to.kind === "event") {
        err(`${to.id} can't be started by an execution wire`, { wire, node: to.id, port: w.to.port });
        continue;
      }
      const side = w.side === true;
      if (side && to.flow === "join") {
        err(`a side wire can't go into Join ${to.id}`, { wire, node: to.id, port: w.to.port });
        continue;
      }
      const t: Target = { node: to, port: w.to.port, side };
      let list = from.exec.get(w.from.port);
      if (!list) from.exec.set(w.from.port, (list = []));
      list.push(t);
      from.allExec.push(t);
      if (to.known && to.flow !== "join") {
        const spec = to.type.inputs?.find((i) => i.name === w.to.port);
        if (spec && !spec.execution) warn(`${from.id}.${w.from.port} starts a node, but ${to.id}.${w.to.port} takes a value`, { wire, node: to.id, port: w.to.port });
        else if (!spec && declares(to.type.inputs, true)) warn(`${to.id} has no input called ${w.to.port}`, { wire, node: to.id, port: w.to.port });
      }
    } else {
      from.read = true;
      addData(to, w.to.port, { from: from.id, port: w.from.port });
      const spec = dataOut(from, w.from.port);
      if (from.known && !spec && declares(from.type.outputs, false)) warn(`${from.id} has no output called ${w.from.port}`, { wire, node: from.id, port: w.from.port });
      dataEnd(to, w.to.port, spec?.type, `${from.id}.${w.from.port}`, wire);
    }
  }

  // ---- no execution cycles ----
  const colour = new Map<N, 1 | 2>();
  for (const root of nodes.values()) {
    if (colour.has(root)) continue;
    const stack: [N, number][] = [[root, 0]];
    colour.set(root, 1);
    while (stack.length) {
      const top = stack[stack.length - 1]!;
      const t = top[0].allExec[top[1]++];
      if (!t) {
        colour.set(top[0], 2);
        stack.pop();
      } else if (colour.get(t.node) === 1) err(`execution wires loop through ${t.node.id}`, { node: t.node.id });
      else if (!colour.has(t.node)) {
        colour.set(t.node, 1);
        stack.push([t.node, 0]);
      }
    }
  }

  // ---- For each bodies: every node's chain ----
  const queue: N[] = [];
  for (const e of events) {
    e.reachable = true;
    queue.push(e);
  }
  for (let qi = 0; qi < queue.length; qi++) {
    const p = queue[qi]!;
    if (p.flow === "collect" && p.chain.length === 0) err(`Collect ${p.id} must be inside a For each`, { node: p.id });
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
          err(`${t.node.id} is both inside and outside a For each body (${where(t.node.chain)} and ${where(chain)})`, { node: t.node.id });
        }
      }
    }
  }

  // ---- value nodes live in the deepest body they read from ----
  const srcChain = (w: DataIn): string[] | undefined => {
    if (w.from === STATE_NODE) return [];
    const src = nodes.get(w.from)!;
    if (src.kind === "value") return valueChain(src);
    if (!src.reachable) return undefined;
    if (src.flow === "for_each" && (w.port === "item" || w.port === "index")) return [...src.chain, src.id];
    if (src.flow === "collect") return src.chain.slice(0, -1);
    return src.chain;
  };
  const valueState = new Map<N, 1 | 2>();
  function valueChain(v: N): string[] {
    const s = valueState.get(v);
    if (s === 2) return v.chain;
    if (s === 1) {
      err(`value nodes read each other in a loop through ${v.id}`, { node: v.id });
      return v.chain;
    }
    valueState.set(v, 1);
    let chain: string[] = [];
    for (const list of v.dataIn.values()) {
      for (const w of list) {
        const c = srcChain(w);
        if (!c) continue;
        if (isPrefix(chain, c)) chain = c;
        else if (!isPrefix(c, chain)) err(`${v.id} reads from two different For each bodies`, { node: v.id });
      }
    }
    v.chain = chain;
    valueState.set(v, 2);
    return chain;
  }
  for (const p of nodes.values()) if (p.kind === "value") valueChain(p);

  // ---- state sets only from outside every For each ----
  for (const p of nodes.values()) {
    if (!p.stateSets.length) continue;
    const depth = p.flow === "collect" ? p.chain.length - 1 : p.chain.length;
    if (depth > 0) err(`state field ${p.stateSets[0]} is set inside a For each (${p.id}): set it from a Collect`, { node: p.id });
  }

  // ---- refs: each ref input reads node.port through its own wire, from a node that has run by then ----
  for (const p of nodes.values()) {
    const sources: RefSources = {
      wired: (to, from, port) => !!p.dataIn.get(to)?.some((w) => w.from === from && w.port === port),
      field: (name) => fields.has(name),
      before: (id) => {
        const src = nodes.get(id);
        return src && (src.kind === "value" || runsBefore(src, p));
      },
    };
    for (const r of refProblems(p.node, sources)) err(r.message, { node: p.id, port: r.port });
    // A ref with no wire into it is never filled in: the engine gives it nothing. Nobody means that, so it is an
    // error here (compile lets it run: unwiredRef). A ref input the node lists has its own words just above (it needs
    // a wire, or reads what isn't there), so this is said only where there is no ref input at all: one problem a ref.
    const listed = new Set((Array.isArray(p.node.refInputs) ? p.node.refInputs : []).map((r) => r?.name));
    for (const ref of refsIn(p.node)) {
      if (!p.dataIn.has(ref.name) && !listed.has(ref.name)) err(`${p.id}: {{ ${ref.name} }} has no wire, so it fills in empty`, { node: p.id, port: ref.name });
    }
  }

  // ---- what compile lets through ----
  for (const p of nodes.values()) {
    if (p.kind === "value") {
      if (!p.read) warn(`nothing reads ${p.id}`, { node: p.id });
    } else if (!p.reachable && p.kind !== "event" && events.length > 0) {
      warn(`${p.id} is never reached: no execution wire leads to it`, { node: p.id });
    }
    if (!p.known) continue;
    for (const i of p.type.inputs ?? []) {
      if (!i.required || i.execution || p.dataIn.has(i.name)) continue;
      const v: Json | undefined = p.node.values && Object.hasOwn(p.node.values, i.name) ? p.node.values[i.name] : undefined;
      if (v === undefined || v === null) warn(`${p.id} needs a value or a wire for ${i.name}`, { node: p.id, port: i.name });
    }
    // A "choice" port takes only what it lists. A wire or a {{ ref }} is filled in by the run, so only a typed value
    // is checked; a type listed with no choices (none to offer yet) takes anything.
    for (const i of p.type.inputs ?? []) {
      if (i.type !== CHOICE || i.execution || !Array.isArray(i.choices) || !i.choices.length || p.dataIn.has(i.name)) continue;
      const typed = (name: string): Json | undefined => (p.node.values && Object.hasOwn(p.node.values, name) ? p.node.values[name] : undefined);
      const v = typed(i.name);
      if (v === undefined || v === null || v === "" || (typeof v === "string" && v.includes("{{"))) continue;
      // a choice offered under another input's value counts when that input holds it, or is filled in by the run
      const offered = (c: PortChoice): boolean => {
        if (!isObject(c.for)) return true;
        const held = typed(c.for.port);
        return held === c.for.value || p.dataIn.has(c.for.port) || (typeof held === "string" && held.includes("{{"));
      };
      if (!i.choices.some((c) => isObject(c) && c.value === v && offered(c))) {
        err(`${p.id}.${i.name} takes one of its choices, not ${JSON.stringify(v)}`, { node: p.id, port: i.name });
      }
    }
  }
  return problems;
}

function refInputOf(node: GraphNode, port: string): PortSpec | undefined {
  return Array.isArray(node.refInputs) ? node.refInputs.find((p) => p?.name === port) : undefined;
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
