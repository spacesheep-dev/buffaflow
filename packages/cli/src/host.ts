// Hosts for running graphs on a laptop: canned answers from a fixtures file, or a real host over HTTP.
import { appendFileSync, readFileSync } from "node:fs";
import type { Graph, GraphNode, Host, Json, NodeTypeInfo, StepRequest, StepResult } from "@buffaflow/core";
import { testNodeTypes } from "@buffaflow/core";
import { inferNodeTypes } from "./types.ts";
import { parseDuration, sleep } from "./util.ts";

/**
 * One canned answer: a StepResult, `{"echo": true}` (done, outputs = input) or `{"throw": "message"}`,
 * plus `delay` ("300ms"): how long the stand-in takes.
 */
export type Answer = (StepResult | { echo: true } | { throw: string } | { hang: true }) & { delay?: string };

/**
 * A fixtures file: the same as a test graph's `<name>.host.json` (docs/semantics.md section 9), so the CLI runs
 * testdata graphs as they are. Answers are looked up by step id, then node id, then node type; a list gives one
 * answer per call (a resumed wait is a call too), the last repeating. No answer: done with {}.
 * Strings in an answer may use {{input.<port>}}, {{signal.payload.<key>}}, {{signal.name}}, {{step}},
 * {{attempt}}, {{run}} and {{key}}.
 */
export interface Fixtures {
  steps?: Record<string, Answer | Answer[]>;
  /** Node types the graph can't show by itself (an output nobody wires yet). Merged over what's inferred. */
  nodeTypes?: Record<string, Partial<NodeTypeInfo>>;
  /** Defaults for `run`. */
  scope?: string;
  workflow?: string;
  input?: Json;
  startKey?: string | null;
  actor?: Json;
  /** Limits per node type for `run`: at most `concurrent` at once, `perMinute` starts. */
  limits?: Record<string, { concurrent?: number; perMinute?: number }>;
  /** Test harness steps (signals, clock moves): `run` ignores them. */
  script?: unknown[];
}

/** How many times each key has been called: kept in the runs file, so a later process carries on the count. */
export interface CallCounter {
  /** Counts this call and returns its number, from 1. */
  next(key: string): number;
}

export function memoryCounter(): CallCounter {
  const counts = new Map<string, number>();
  return {
    next: (key) => {
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      return n;
    },
  };
}

/** Every host call, for tests and the crash check: a line when it starts and when it answers. */
export interface CallLogLine {
  at: number;
  phase: "start" | "end";
  key: string;
  step: string;
  node: string;
  attempt: number;
  result?: StepResult;
}

/** A Host that knows node types from the graphs it has seen, plus an explicit registry. */
export abstract class LocalHost implements Host {
  private known = new Map<string, NodeTypeInfo>();
  private registry: Record<string, Partial<NodeTypeInfo>>;
  callLog: string | undefined;

  constructor(registry: Record<string, Partial<NodeTypeInfo>> = {}, callLog?: string) {
    this.registry = registry;
    this.callLog = callLog;
  }

  /** Learn the node types a graph uses. Call before starting or waking a run of it. */
  learn(graph: Graph): void {
    for (const info of inferNodeTypes(graph, (node) => this.answerPorts(node))) {
      const have = this.known.get(info.name);
      this.known.set(info.name, have ? mergeInfo(have, info) : info);
    }
  }

  nodeType(name: string): NodeTypeInfo | undefined {
    const inferred = this.known.get(name);
    const given = Object.hasOwn(this.registry, name) ? this.registry[name] : undefined;
    if (!inferred && !given) return undefined;
    const base: NodeTypeInfo = inferred ?? { name, kind: "action", inputs: [], outputs: [] };
    return given ? { ...base, ...given, name } : base;
  }

  async runStep(req: StepRequest): Promise<StepResult> {
    this.log({ at: Date.now(), phase: "start", key: req.key, step: req.step, node: req.node.id, attempt: req.attempt });
    const result = await this.answer(req);
    this.log({ at: Date.now(), phase: "end", key: req.key, step: req.step, node: req.node.id, attempt: req.attempt, result });
    return result;
  }

  /** Execution ports this host's answers for a node take: they are execution outputs of its type. */
  protected answerPorts(_node: GraphNode): string[] {
    return [];
  }

  /** Stand-ins have no jobs to stop; the HTTP host has no cancel route in the contract. */
  async cancelJob(_req: { run: string; step: string; job: string; key: string }): Promise<void> {}

  protected abstract answer(req: StepRequest): Promise<StepResult>;

  private log(line: CallLogLine): void {
    // Synchronous, so a line is on disk before the process can be killed.
    if (this.callLog) appendFileSync(this.callLog, JSON.stringify(line) + "\n");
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

export class FixtureHost extends LocalHost {
  fixtures: Fixtures;
  counter: CallCounter;

  constructor(fixtures: Fixtures, callLog?: string, counter: CallCounter = memoryCounter()) {
    super(fixtures.nodeTypes, callLog);
    this.fixtures = fixtures;
    this.counter = counter;
  }

  static fromFile(path: string, callLog?: string, counter?: CallCounter): FixtureHost {
    let fixtures: Fixtures;
    try {
      fixtures = JSON.parse(readFileSync(path, "utf8")) as Fixtures;
    } catch (e) {
      throw new Error(`can't read fixtures ${path}: ${(e as Error).message}`);
    }
    return new FixtureHost(fixtures, callLog, counter);
  }

  protected override answerPorts(node: GraphNode): string[] {
    const steps = this.fixtures.steps ?? {};
    const ports = new Set<string>();
    for (const found of [node.id, node.type].map((k) => (Object.hasOwn(steps, k) ? steps[k] : undefined))) {
      for (const a of found === undefined ? [] : Array.isArray(found) ? found : [found]) {
        if ("done" in a && a.done.port && !a.done.port.includes("{{")) ports.add(a.done.port);
      }
    }
    return [...ports];
  }

  /** Data ports the answers show (an event's from `input`, an action's from its `done.outputs`), per type. */
  private described = new Map<string, NodeTypeInfo>();

  /** As any stand-in learns, plus the data ports the fixtures show, so a palette and a start form can list them. */
  override learn(graph: Graph): void {
    super.learn(graph);
    for (const info of describedPorts(graph, this.fixtures, (name) => this.nodeType(name)?.kind)) {
      const have = this.described.get(info.name);
      this.described.set(info.name, have ? mergeInfo(have, info) : info);
    }
  }

  /** The core's test types (test.event, test.action, …) as they are; else the file's own and what the graph shows. */
  override nodeType(name: string): NodeTypeInfo | undefined {
    const declared = !!this.fixtures.nodeTypes && Object.hasOwn(this.fixtures.nodeTypes, name);
    if (!declared) {
      const builtIn = testNodeTypes()(name);
      if (builtIn) return builtIn;
    }
    const base = super.nodeType(name);
    // A type the file declares is as declared.
    const more = declared ? undefined : this.described.get(name);
    return base && more ? mergeInfo(base, more) : base;
  }

  /** As the core's canned host (testing.ts) answers, so test graphs run here as they do in the goldens. */
  protected async answer(req: StepRequest): Promise<StepResult> {
    const steps = this.fixtures.steps ?? {};
    const key = [req.step, req.node.id, req.node.type].find((k) => Object.prototype.hasOwnProperty.call(steps, k));
    let chosen: Answer | undefined;
    if (key !== undefined) {
      const found = steps[key]!;
      if (Array.isArray(found)) {
        // Counted per run and fixture key, kept in the runs file: a later process carries on the count.
        const n = this.counter.next(`${req.run}/${key}`) - 1;
        // The last answer repeats, except that a resumed call past the end gets the default below.
        chosen = n >= found.length && req.resume ? undefined : found[Math.min(n, found.length - 1)];
      } else chosen = req.resume && "wait" in found ? undefined : found;
    }
    if (chosen === undefined) chosen = req.resume ? resumed(req.resume) : { done: {} };
    const { delay, ...result } = chosen;
    if (delay) await sleep(Math.min(parseDuration(delay), Math.max(0, req.deadline - Date.now())));
    if ("throw" in result) throw new Error(result.throw);
    if ("echo" in result) return { done: { outputs: req.input } };
    // Never answers: the attempt times out at its deadline, and nothing waits for this any more.
    if ("hang" in result) return new Promise<StepResult>(() => {});
    return fill(result, req) as StepResult;
  }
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
export function describedPorts(graph: Graph, fixtures: Fixtures, kindOf: (type: string) => string | undefined): NodeTypeInfo[] {
  const out = new Map<string, NodeTypeInfo>();
  const add = (type: string, kind: NodeTypeInfo["kind"], outputs: NodeTypeInfo["outputs"]) => {
    if (!outputs.length) return;
    const have = out.get(type);
    out.set(type, have ? mergeInfo(have, { name: type, kind, inputs: [], outputs }) : { name: type, kind, inputs: [], outputs });
  };
  const steps = fixtures.steps ?? {};
  for (const node of graph.nodes) {
    if (typeof node?.type !== "string" || node.type.startsWith("flow.")) continue;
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
function resumed(resume: NonNullable<StepRequest["resume"]>): Answer {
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
export function fill(value: unknown, req: StepRequest): Json {
  const lookup = (ref: string): Json | undefined => {
    if (ref.startsWith("input.")) return req.input[ref.slice(6)];
    if (ref === "input") return req.input;
    if (ref === "step") return req.step;
    if (ref === "attempt") return req.attempt;
    if (ref === "run") return req.run;
    if (ref === "key") return req.key;
    if (ref.startsWith("signal") && req.resume && "signal" in req.resume) {
      let v: Json | undefined = req.resume.signal as unknown as Json;
      for (const part of ref.split(".").slice(1)) {
        v = v && typeof v === "object" && !Array.isArray(v) ? v[part] : undefined;
      }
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
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, req)]));
  }
  return value as Json;
}

/** A real host: POST <base>/steps/run with the StepRequest, answered by a StepResult. */
export class HttpHost extends LocalHost {
  base: string;

  constructor(base: string, registry?: Record<string, Partial<NodeTypeInfo>>, callLog?: string) {
    super(registry, callLog);
    this.base = base.replace(/\/+$/, "");
  }

  protected async answer(req: StepRequest): Promise<StepResult> {
    const timeout = Math.max(1, req.deadline - Date.now());
    let res: Response;
    try {
      res = await fetch(`${this.base}/steps/run`, {
        method: "POST",
        headers: traceHeaders(req, { "content-type": "application/json" }),
        body: JSON.stringify(req),
        signal: AbortSignal.timeout(timeout),
      });
    } catch (e) {
      const err = e as Error;
      // Sent and no answer by the deadline: the host may have done it. Refused or unreachable: it didn't.
      if (err.name === "TimeoutError") {
        return { failed: { message: `host gave no answer in ${timeout}ms`, unknownOutcome: true } };
      }
      return { failed: { message: `host unreachable: ${causeOf(err)}`, retryable: true } };
    }
    const text = await res.text();
    if (!res.ok) {
      return { failed: { message: `host answered ${res.status}: ${text.slice(0, 200)}`, retryable: res.status >= 500 } };
    }
    try {
      const result = JSON.parse(text) as StepResult;
      if (!("done" in result || "wait" in result || "failed" in result)) throw new Error("not a StepResult");
      return result;
    } catch (e) {
      return { failed: { message: `host answer isn't a StepResult: ${(e as Error).message}`, retryable: false } };
    }
  }
}

function causeOf(err: Error): string {
  const cause = (err as Error & { cause?: { code?: string; message?: string } }).cause;
  return cause?.code ?? cause?.message ?? err.message;
}

/** `--host fixtures.json` or `--host http://…`. */
export function openHost(spec: string | undefined, callLog?: string, counter?: CallCounter): LocalHost {
  if (spec && /^https?:\/\//.test(spec)) return new HttpHost(spec, {}, callLog);
  if (spec) return FixtureHost.fromFile(spec, callLog, counter);
  return new FixtureHost({}, callLog, counter);
}

/** The step's trace context as W3C headers, so the host's spans join the run's trace (the body has it too). */
function traceHeaders(req: StepRequest, headers: Record<string, string>): Record<string, string> {
  if (req.trace?.traceparent) {
    headers.traceparent = req.trace.traceparent;
    if (req.trace.tracestate) headers.tracestate = req.trace.tracestate;
  }
  return headers;
}
