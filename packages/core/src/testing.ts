// A canned host for test graphs: `testdata/graphs/<name>.host.json` answers each step of `<name>.json`
// (docs/semantics.md, 9). The Worker's golden test and its dev stub hand it to the run objects.
import type { Graph, Host, JournalEntry, Json, NodeTypeInfo, RunId, RunStore, Signal, StepRequest, StepResult, Telemetry } from "./contract.ts";
import { EngineError, isObject, parseDuration, platform } from "./util.ts";

/** 2026-01-01T00:00:00Z: where the goldens' clock starts. */
export const T0 = 1767225600000;

/** Per node type: at most `concurrent` at once and `perMinute` starts in any minute. "*": types not named. */
export type Limits = Record<string, { concurrent?: number; perMinute?: number }>;

export type Answer = StepResult | { echo: true } | { throw: string } | { hang: true };

export type ScriptItem =
  | { signal: Signal }
  | { advance: string }
  | { cancel: string }
  | { retryStep: string }
  | { resetToNode: string }
  | { restart: true }
  | { wake: true };

export interface HostFile {
  scope?: string;
  workflow?: string;
  input?: Json;
  startKey?: string | null;
  actor?: Json;
  /** Added to the built-in test types. */
  nodeTypes?: Record<string, Partial<NodeTypeInfo>>;
  /** Canned answers by step id, node id or node type (looked up in that order): one per call, the last repeats. */
  steps?: Record<string, Answer | Answer[]>;
  script?: ScriptItem[];
  limits?: Limits;
}

const exec = (...names: string[]) => names.map((name) => ({ name, execution: true }));

const BUILT_IN: Record<string, NodeTypeInfo> = {
  "test.event": { name: "test.event", kind: "event", inputs: [], outputs: exec("then") },
  "test.action": { name: "test.action", kind: "action", inputs: exec("run"), outputs: exec("then", "failed", "timeout") },
  "test.approval": { name: "test.approval", kind: "action", inputs: exec("run"), outputs: exec("then", "failed", "timeout", "yes", "no") },
  "test.value": { name: "test.value", kind: "value", inputs: [], outputs: [] },
};

export function testNodeTypes(extra?: Record<string, Partial<NodeTypeInfo>>): (name: string) => NodeTypeInfo | undefined {
  const all: Record<string, NodeTypeInfo> = { ...BUILT_IN };
  for (const [name, t] of Object.entries(extra ?? {})) {
    all[name] = { name, kind: t.kind ?? "action", inputs: t.inputs ?? exec("run"), outputs: t.outputs ?? exec("then", "failed", "timeout"), timeout: t.timeout, version: t.version };
  }
  return (name) => (Object.prototype.hasOwnProperty.call(all, name) ? all[name] : undefined);
}

export interface CannedHost extends Host {
  /** Every runStep call, in order. */
  calls: StepRequest[];
  cancelled: { run: RunId; step: string; job: string; key: string }[];
  /** Calls answered with {hang: true}: they never return. */
  hung: StepRequest[];
}

export function cannedHost(file: HostFile = {}): CannedHost {
  const types = testNodeTypes(file.nodeTypes);
  const used = new Map<string, number>();
  // The same key, attempt and resume always get the same answer: a host must be safe to call again.
  const given = new Map<string, Answer | undefined>();
  const host: CannedHost = {
    calls: [],
    cancelled: [],
    hung: [],
    nodeType: types,
    runStep(req: StepRequest): Promise<StepResult> {
      host.calls.push(req);
      const steps = file.steps ?? {};
      const key = [req.step, req.node.id, req.node.type].find((k) => Object.prototype.hasOwnProperty.call(steps, k));
      let answer: Answer | undefined;
      const call = `${req.key}#${req.attempt}#${req.resume ? JSON.stringify(req.resume) : ""}`;
      if (given.has(call)) answer = given.get(call);
      else if (key !== undefined) {
        const list = steps[key]!;
        if (Array.isArray(list)) {
          const n = used.get(key) ?? 0;
          used.set(key, n + 1);
          // The last answer repeats, except that a resumed call past the end gets the default below.
          answer = n >= list.length && req.resume ? undefined : list[Math.min(n, list.length - 1)];
        } else answer = req.resume && "wait" in list ? undefined : list;
      }
      given.set(call, answer);
      if (answer === undefined) {
        if (req.resume && "signal" in req.resume) {
          const p = req.resume.signal.payload;
          const done: { outputs: Record<string, Json>; port?: string } = { outputs: isObject(p) ? p : { value: p ?? null } };
          if (isObject(p) && typeof p.port === "string") done.port = p.port;
          return Promise.resolve({ done });
        }
        if (req.resume) return Promise.resolve({ done: { port: "timeout" } });
        return Promise.resolve({ done: {} });
      }
      if ("echo" in answer) return Promise.resolve({ done: { outputs: req.input } });
      if ("throw" in answer) return Promise.reject(new Error(answer.throw));
      if ("hang" in answer) {
        host.hung.push(req);
        return new Promise<StepResult>(() => {});
      }
      return Promise.resolve(answer);
    },
    cancelJob(req) {
      host.cancelled.push(req);
      return Promise.resolve();
    },
  };
  return host;
}

/** A small seeded generator (mulberry32): the same seed gives the same requests. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ODD: unknown[] = [null, true, false, 0, -1, 1.5, 1e308, -0, "", " ", "a", "__proto__", "constructor", "toString", "run_00000000000000000000000000", "\u0000", "💥", "1", "[]", "{}", [], {}, [null], { blob: "sha256:00", bytes: 1 }];

/** Any JSON value: odd scalars, and lists and objects of them, `depth` deep at most. */
export function randomJson(rand: () => number, depth = 3): unknown {
  const r = rand();
  if (depth <= 0 || r < 0.55) return JSON.parse(JSON.stringify(ODD[Math.floor(rand() * ODD.length)])) as unknown; // a new copy each time
  if (r < 0.65) return "x".repeat(Math.floor(rand() * 600));
  if (r < 0.8) return Array.from({ length: Math.floor(rand() * 4) }, () => randomJson(rand, depth - 1));
  const o: Record<string, unknown> = {};
  const keys = ["id", "type", "name", "node", "port", "from", "to", "nodes", "wires", "state", "values", "retry", "graph", "scope", "step", "payload", "trace", "__proto__", "x"];
  for (let i = Math.floor(rand() * 4); i > 0; i--) o[keys[Math.floor(rand() * keys.length)]!] = randomJson(rand, depth - 1);
  return o;
}

/** A copy of `v` with one to three places changed: a value swapped for an odd one, a key dropped, or a key added. */
export function mutated(rand: () => number, v: unknown): unknown {
  let out = JSON.parse(JSON.stringify(v)) as unknown;
  for (let n = 1 + Math.floor(rand() * 3); n > 0; n--) {
    // Every place in the value: [holder, key].
    const places: [Record<string, unknown> | unknown[], string | number][] = [];
    const walk = (x: unknown): void => {
      if (Array.isArray(x)) x.forEach((y, i) => (places.push([x, i]), walk(y)));
      else if (typeof x === "object" && x !== null) for (const k of Object.keys(x)) (places.push([x as Record<string, unknown>, k]), walk((x as Record<string, unknown>)[k]));
    };
    walk(out);
    if (!places.length || rand() < 0.05) {
      out = randomJson(rand);
      continue;
    }
    const [holder, key] = places[Math.floor(rand() * places.length)]!;
    const r = rand();
    if (r < 0.2 && !Array.isArray(holder)) delete holder[key as string];
    else if (r < 0.3 && !Array.isArray(holder)) holder[["id", "type", "x", "__proto__"][Math.floor(rand() * 4)]!] = randomJson(rand, 2);
    else (holder as Record<string | number, unknown>)[key] = randomJson(rand, 2);
  }
  return out;
}
