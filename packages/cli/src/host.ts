// Hosts for running graphs on a laptop: canned answers from a fixtures file, or a real host over HTTP.
import { appendFileSync, readFileSync } from "node:fs";
import type { Graph, Host, Json, NodeTypeInfo, StepRequest, StepResult } from "@graph-engine/core";
import { inferNodeTypes } from "./types.ts";
import { parseDuration, sleep } from "./util.ts";

/**
 * One canned answer: a StepResult, plus how long the stand-in takes.
 * A `wait` answer is asked again when a signal or its deadline wakes the step (StepRequest.resume):
 * `onSignal` and `onTimeout` answer then. Without them a signal gives done with its payload as outputs,
 * and a timeout gives done on port "timeout".
 */
export type Answer = StepResult & { delay?: string; onSignal?: Answer; onTimeout?: Answer };

/**
 * A fixtures file. Answers are looked up by node id first, then by node type.
 * An array gives one answer per attempt; the last one repeats.
 * Strings in an answer may use {{input.<port>}}, {{signal.payload.<key>}}, {{signal.name}}, {{step}}, {{attempt}},
 * {{run}} and {{key}}.
 */
export interface Fixtures {
  nodes?: Record<string, Answer | Answer[]>;
  types?: Record<string, Answer | Answer[]>;
  /** Node types the graph can't show by itself (an output nobody wires yet). Merged over what's inferred. */
  registry?: Record<string, Partial<NodeTypeInfo>>;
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
    for (const info of inferNodeTypes(graph)) {
      const have = this.known.get(info.name);
      this.known.set(info.name, have ? mergeInfo(have, info) : info);
    }
  }

  nodeType(name: string): NodeTypeInfo | undefined {
    const inferred = this.known.get(name);
    const given = this.registry[name];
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

  /** Stand-ins have no jobs to stop; the HTTP host has no cancel route in the contract. */
  async cancelJob(_req: { run: string; step: string; job: string; key: string }): Promise<void> {}

  protected abstract answer(req: StepRequest): Promise<StepResult>;

  private log(line: CallLogLine): void {
    // Synchronous, so a line is on disk before the process can be killed.
    if (this.callLog) appendFileSync(this.callLog, JSON.stringify(line) + "\n");
  }
}

function mergeInfo(a: NodeTypeInfo, b: NodeTypeInfo): NodeTypeInfo {
  const ports = (x: NodeTypeInfo["inputs"], y: NodeTypeInfo["inputs"]) => {
    const names = new Set(x.map((p) => p.name));
    return [...x, ...y.filter((p) => !names.has(p.name))];
  };
  return { ...a, inputs: ports(a.inputs, b.inputs), outputs: ports(a.outputs, b.outputs) };
}

export class FixtureHost extends LocalHost {
  fixtures: Fixtures;

  constructor(fixtures: Fixtures, callLog?: string) {
    super(fixtures.registry, callLog);
    this.fixtures = fixtures;
  }

  static fromFile(path: string, callLog?: string): FixtureHost {
    let fixtures: Fixtures;
    try {
      fixtures = JSON.parse(readFileSync(path, "utf8")) as Fixtures;
    } catch (e) {
      throw new Error(`can't read fixtures ${path}: ${(e as Error).message}`);
    }
    return new FixtureHost(fixtures, callLog);
  }

  protected async answer(req: StepRequest): Promise<StepResult> {
    const found = this.fixtures.nodes?.[req.node.id] ?? this.fixtures.types?.[req.node.type];
    if (found === undefined) {
      return {
        failed: {
          message: `no fixture for node "${req.node.id}" (type ${req.node.type}): add one under "nodes" or "types"`,
          retryable: false,
        },
      };
    }
    const list = Array.isArray(found) ? found : [found];
    let chosen = list[Math.min(req.attempt, list.length) - 1];
    if (!chosen) return { failed: { message: `empty fixture list for "${req.node.id}"`, retryable: false } };
    if (req.resume) chosen = resumed(chosen, req.resume);
    const { delay, onSignal: _s, onTimeout: _t, ...result } = chosen;
    if (delay) await sleep(Math.min(parseDuration(delay), Math.max(0, req.deadline - Date.now())));
    return fill(result, req) as StepResult;
  }
}

function resumed(answer: Answer, resume: NonNullable<StepRequest["resume"]>): Answer {
  if ("signal" in resume) {
    if (answer.onSignal) return answer.onSignal;
    const payload = resume.signal.payload;
    const outputs = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : { payload: payload ?? null };
    return { done: { outputs } };
  }
  return answer.onTimeout ?? { done: { port: "timeout" } };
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
        headers: { "content-type": "application/json" },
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
export function openHost(spec: string | undefined, callLog?: string): LocalHost {
  if (spec && /^https?:\/\//.test(spec)) return new HttpHost(spec, {}, callLog);
  if (spec) return FixtureHost.fromFile(spec, callLog);
  return new FixtureHost({}, callLog);
}
