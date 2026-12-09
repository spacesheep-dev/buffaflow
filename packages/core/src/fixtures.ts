// A stand-in host for running graphs locally: canned answers from a fixtures file, and node types read off the graph,
// so it needs no registry. crates/host.ts serves it to the `buffaflow` binary; the Worker's `pnpm dev:ui` stand-in
// (packages/worker/dev/ui) answers its steps with it. Neither is deployed.
import type { Graph, GraphNode, Json, NodeKind, NodeTypeInfo, PortSpec, StepRequest, StepResult } from "./contract.ts";
import { testNodeTypes } from "./testing.ts";
import { parseDuration, platform } from "./util.ts";

/**
 * One canned answer: a StepResult, `{"echo": true}` (done, outputs = input) or `{"throw": "message"}`,
 * plus `delay` ("300ms"): how long the stand-in takes.
 */
export type FixtureAnswer = (StepResult | { echo: true } | { throw: string } | { hang: true }) & { delay?: string };

/**
 * A fixtures file: the same as a test graph's `<name>.host.json` (docs/semantics.md section 9). Answers are looked up
 * by step id, then node id, then node type; a list gives one answer per call (a resumed wait is a call too), the last
 * repeating. No answer: done with {}. Strings in an answer may use {{input.<port>}}, {{signal.payload.<key>}},
 * {{signal.name}}, {{step}}, {{attempt}}, {{run}} and {{key}}.
 */
export interface Fixtures {
  steps?: Record<string, FixtureAnswer | FixtureAnswer[]>;
  /** Node types the graph can't show by itself (an output nobody wires yet). Merged over what's inferred. */
  nodeTypes?: Record<string, Partial<NodeTypeInfo>>;
  input?: Json;
}

/** Execution outputs every action has, and the one a wait adds. */
const EXEC_OUTPUTS = new Set(["then", "failed", "timeout"]);
const isFlow = (type: string) => type.startsWith("flow.");

export class FixtureHost {
  readonly fixtures: Fixtures;
  /** Types read off the graphs, and the data ports the answers show (an event's from `input`, an action's from `done`). */
  private known = new Map<string, NodeTypeInfo>();
  private described = new Map<string, NodeTypeInfo>();
  /** Calls so far per run and fixture key, for an answer list. */
  private counts = new Map<string, number>();

  constructor(fixtures: Fixtures) {
    this.fixtures = fixtures;
  }

  /** Learn the node types a graph uses. Call before starting or waking a run of it. */
  learn(graph: Graph): void {
    for (const info of inferNodeTypes(graph, (node) => this.answerPorts(node))) {
      const have = this.known.get(info.name);
      this.known.set(info.name, have ? mergeInfo(have, info) : info);
    }
    for (const info of describedPorts(graph, this.fixtures, (name) => this.nodeType(name)?.kind)) {
      const have = this.described.get(info.name);
      this.described.set(info.name, have ? mergeInfo(have, info) : info);
    }
  }

  /** The core's test types (test.event, test.action, …) as they are; else the file's own and what the graph shows. */
  nodeType(name: string): NodeTypeInfo | undefined {
    const registry = this.fixtures.nodeTypes ?? {};
    const declared = Object.hasOwn(registry, name);
    if (!declared) {
      const builtIn = testNodeTypes()(name);
      if (builtIn) return builtIn;
    }
    const inferred = this.known.get(name);
    if (!inferred && !declared) return undefined;
    const base: NodeTypeInfo = { ...(inferred ?? { name, kind: "action", inputs: [], outputs: [] }), ...(declared ? registry[name] : {}), name };
    // A type the file declares is as declared.
    const more = declared ? undefined : this.described.get(name);
    return more ? mergeInfo(base, more) : base;
  }

  /** As the core's canned host (core's testing.ts) answers, so test graphs run here as they do in the goldens. */
  async runStep(req: StepRequest): Promise<StepResult> {
    const steps = this.fixtures.steps ?? {};
    const key = [req.step, req.node.id, req.node.type].find((k) => Object.hasOwn(steps, k));
    let chosen: FixtureAnswer | undefined;
    if (key !== undefined) {
      const found = steps[key]!;
      if (Array.isArray(found)) {
        const count = `${req.run}/${key}`;
        const n = this.counts.get(count) ?? 0;
        this.counts.set(count, n + 1);
        // The last answer repeats, except that a resumed call past the end gets the default below.
        chosen = n >= found.length && req.resume ? undefined : found[Math.min(n, found.length - 1)];
      } else chosen = req.resume && "wait" in found ? undefined : found;
    }
    if (chosen === undefined) chosen = req.resume ? resumed(req.resume) : { done: {} };
    const { delay, ...result } = chosen;
    if (delay) await new Promise<void>((r) => platform.setTimeout(r, Math.min(parseDuration(delay) ?? 0, Math.max(0, req.deadline - Date.now()))));
    if ("throw" in result) throw new Error(result.throw);
    if ("echo" in result) return { done: { outputs: req.input } };
    // Never answers: the attempt times out at its deadline, and nothing waits for this any more.
    if ("hang" in result) return new Promise<StepResult>(() => {});
    return fill(result, req) as StepResult;
  }

  /** Execution ports this host's answers for a node take: they are execution outputs of its type. */
  private answerPorts(node: GraphNode): string[] {
    const steps = this.fixtures.steps ?? {};
    const ports = new Set<string>();
    for (const found of [node.id, node.type].map((k) => (Object.hasOwn(steps, k) ? steps[k] : undefined))) {
      for (const a of found === undefined ? [] : Array.isArray(found) ? found : [found]) {
        if ("done" in a && a.done.port && !a.done.port.includes("{{")) ports.add(a.done.port);
      }
    }
    return [...ports];
  }
}

/** a's kind and settings with b's ports added: a port a has keeps a's spec, taking b's type when a has none. */
export function mergeInfo(a: NodeTypeInfo, b: NodeTypeInfo): NodeTypeInfo {
  const ports = (x: NodeTypeInfo["inputs"], y: NodeTypeInfo["inputs"]) => {
    const names = new Set(x.map((p) => p.name));
    const typed = x.map((p) => {
      const q = p.type === undefined ? y.find((o) => o.name === p.name && o.type !== undefined) : undefined;
      return q ? { ...p, type: q.type } : p;
    });
    return [...typed, ...y.filter((p) => !names.has(p.name))];
  };
  return { ...a, inputs: ports(a.inputs, b.inputs), outputs: ports(a.outputs, b.outputs) };
}

/**
 * One NodeTypeInfo per host (non-flow) type in the graph. A wire is an execution wire when its source port is an
 * execution output, or it goes into the execution input. Kind: an action has an execution input; an event only
 * execution outputs; a value no execution ports at all. `answerPorts` names more execution outputs for a node: the
 * ports its canned answers take.
 */
function inferNodeTypes(graph: Graph, answerPorts: (node: GraphNode) => string[]): NodeTypeInfo[] {
  const typeOf = new Map(graph.nodes.map((n) => [n.id, n.type]));
  const byType = new Map<string, { inputs: Map<string, PortSpec>; outputs: Map<string, PortSpec> }>();
  const entry = (type: string) => {
    let e = byType.get(type);
    if (!e) byType.set(type, (e = { inputs: new Map(), outputs: new Map() }));
    return e;
  };
  for (const node of graph.nodes) {
    if (isFlow(node.type)) continue;
    const e = entry(node.type);
    for (const name of Object.keys(node.values ?? {})) if (!e.inputs.has(name)) e.inputs.set(name, { name });
  }
  const extra = new Map<string, Set<string>>();
  for (const node of graph.nodes) {
    const ports = answerPorts(node);
    if (ports.length) extra.set(node.id, new Set(ports));
  }
  for (const wire of graph.wires) {
    const execution = EXEC_OUTPUTS.has(wire.from.port) || wire.to.port === "run" || !!wire.side || !!extra.get(wire.from.node)?.has(wire.from.port);
    const fromType = typeOf.get(wire.from.node);
    const toType = typeOf.get(wire.to.node);
    if (fromType && !isFlow(fromType)) entry(fromType).outputs.set(wire.from.port, execution ? { name: wire.from.port, execution } : { name: wire.from.port });
    if (toType && !isFlow(toType)) entry(toType).inputs.set(wire.to.port, execution ? { name: wire.to.port, execution } : { name: wire.to.port });
  }
  return [...byType].map(([name, e]) => {
    const inputs = [...e.inputs.values()];
    const outputs = [...e.outputs.values()];
    const kind: NodeKind = inputs.some((p) => p.execution) ? "action" : outputs.some((p) => p.execution) ? "event" : "value";
    if (kind === "action") {
      for (const port of ["then", "failed", ...[...extra].filter(([id]) => typeOf.get(id) === name).flatMap(([, p]) => [...p])]) {
        if (!e.outputs.has(port)) outputs.push({ name: port, execution: true });
      }
    }
    return { name, kind, inputs, outputs };
  });
}

/** A JSON value's port type, as the contract names them. */
function jsonType(v: unknown): string | undefined {
  if (typeof v === "string") return /\{\{/.test(v) ? undefined : "string";
  if (typeof v === "number") return "number";
  if (typeof v === "boolean") return "boolean";
  if (Array.isArray(v)) return "list";
  if (v && typeof v === "object") return "object";
  return undefined;
}

const dataPorts = (values: unknown): NodeTypeInfo["outputs"] =>
  values && typeof values === "object" && !Array.isArray(values)
    ? Object.entries(values).map(([name, v]) => {
        const type = jsonType(v);
        return type ? { name, type } : { name };
      })
    : [];

/**
 * The data outputs a fixtures file shows for a graph's types: an event's are the keys of the run's `input` (the
 * input becomes the event node's outputs), an action's the keys its canned `done` answers give.
 */
function describedPorts(graph: Graph, fixtures: Fixtures, kindOf: (type: string) => string | undefined): NodeTypeInfo[] {
  const out = new Map<string, NodeTypeInfo>();
  const add = (type: string, kind: NodeTypeInfo["kind"], outputs: NodeTypeInfo["outputs"]) => {
    if (!outputs.length) return;
    const have = out.get(type);
    out.set(type, have ? mergeInfo(have, { name: type, kind, inputs: [], outputs }) : { name: type, kind, inputs: [], outputs });
  };
  const steps = fixtures.steps ?? {};
  for (const node of graph.nodes) {
    if (typeof node?.type !== "string" || isFlow(node.type)) continue;
    const kind = kindOf(node.type);
    if (kind === "event") add(node.type, kind, dataPorts(fixtures.input));
    if (kind !== "action") continue;
    for (const found of [node.id, node.type].map((k) => (Object.hasOwn(steps, k) ? steps[k] : undefined))) {
      for (const a of found === undefined ? [] : Array.isArray(found) ? found : [found]) {
        if ("done" in a) add(node.type, kind, dataPorts(a.done.outputs));
      }
    }
  }
  return [...out.values()];
}

/** A woken wait with no answer of its own: done with the signal's payload (its `port` if it names one), or the timeout port. */
function resumed(resume: NonNullable<StepRequest["resume"]>): FixtureAnswer {
  if ("signal" in resume) {
    const p = resume.signal.payload;
    const isObj = !!p && typeof p === "object" && !Array.isArray(p);
    const done: { outputs: Record<string, Json>; port?: string } = { outputs: isObj ? (p as Record<string, Json>) : { value: p ?? null } };
    if (isObj && typeof (p as Record<string, Json>).port === "string") done.port = (p as Record<string, Json>).port as string;
    return { done };
  }
  return { done: { port: "timeout" } };
}

/** Replace {{input.x}}, {{step}}, {{attempt}}, {{run}}, {{key}} in every string. A string that is only a ref takes the value as it is. */
function fill(value: unknown, req: StepRequest): Json {
  const lookup = (ref: string): Json | undefined => {
    if (ref.startsWith("input.")) return req.input[ref.slice(6)];
    if (ref === "input") return req.input;
    if (ref === "step") return req.step;
    if (ref === "attempt") return req.attempt;
    if (ref === "run") return req.run;
    if (ref === "key") return req.key;
    if (ref.startsWith("signal") && req.resume && "signal" in req.resume) {
      let v: Json | undefined = req.resume.signal as unknown as Json;
      for (const part of ref.split(".").slice(1)) v = v && typeof v === "object" && !Array.isArray(v) ? v[part] : undefined;
      return v;
    }
    return undefined;
  };
  if (typeof value === "string") {
    const whole = /^\{\{\s*([\w.]+)\s*\}\}$/.exec(value);
    if (whole) return lookup(whole[1]!) ?? null;
    return value.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, ref: string) => {
      const v = lookup(ref);
      return v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v);
    });
  }
  if (Array.isArray(value)) return value.map((v) => fill(v, req));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, req)]));
  return value as Json;
}
