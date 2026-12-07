// A canned host and a runner for test graphs: `testdata/graphs/<name>.json` + `<name>.host.json` in, a journal out.
// The golden test, the CLI's stand-ins and the fuzzers can all drive a graph the same way (docs/semantics.md, 9).
import type { Graph, Host, JournalEntry, Json, NodeTypeInfo, RunId, Signal, StepRequest, StepResult } from "./contract.ts";
import { createEngine, type Engine } from "./engine.ts";
import { createMemoryBackend, type Limits, type MemoryBackend } from "./memory.ts";
import { isObject, parseDuration } from "./util.ts";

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
      if (key !== undefined) {
        const list = steps[key]!;
        if (Array.isArray(list)) {
          const n = used.get(key) ?? 0;
          used.set(key, n + 1);
          // The last answer repeats, except that a resumed call past the end gets the default below.
          answer = n >= list.length && req.resume ? undefined : list[Math.min(n, list.length - 1)];
        } else answer = req.resume && "wait" in list ? undefined : list;
      }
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

export interface Fixture {
  name: string;
  graph: Graph;
  host: HostFile;
}

export interface FixtureRun {
  run: RunId;
  /** exportJournal's output. */
  journal: string;
  entries: JournalEntry[];
  engine: Engine;
  backend: MemoryBackend;
  host: CannedHost;
}

/** Run one test graph to the end of its script on a fresh memory backend, with a fake clock and counting ids. */
export async function runFixture(fx: Fixture, hooks?: { onAppend?: (run: RunId, entries: JournalEntry[]) => void }): Promise<FixtureRun> {
  const file = fx.host;
  const backend = createMemoryBackend({ limits: file.limits });
  const clock = backend.clock as import("./memory.ts").FakeClock;
  const host = cannedHost(file);
  const make = (): Engine =>
    createEngine({ store: backend.store, timer: backend.timer, lock: backend.lock, clock, host, ids: backend.ids, limiter: file.limits ? backend.limiter : undefined, onAppend: hooks?.onAppend });
  let engine = make();
  // Wait until nothing is in flight, not counting calls the host will never answer (their attempt has to time out).
  const settled = async (): Promise<void> => {
    if (!host.hung.length) return engine.settled();
    for (;;) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const now = clock.now();
      if (engine.busy() - host.hung.filter((h) => h.deadline > now).length <= 0) return;
    }
  };

  const fire = async (until: number): Promise<boolean> => {
    let fired = false;
    for (let guard = 0; guard < 100_000; guard++) {
      const next = backend.timer.next();
      if (!next || next.at > until) break;
      clock.set(next.at);
      for (const run of backend.timer.take(clock.now())) await engine.wake(run);
      await settled();
      fired = true;
    }
    return fired;
  };

  const { run } = await engine.start({
    scope: file.scope ?? "space_test",
    workflow: file.workflow ?? fx.name,
    graph: fx.graph,
    input: file.input ?? {},
    startKey: file.startKey ?? undefined,
    actor: file.actor,
  });
  await settled();

  for (const item of file.script ?? []) {
    if ("signal" in item) await engine.signal(run, item.signal);
    else if ("advance" in item) {
      const ms = parseDuration(item.advance);
      if (ms === undefined) throw new Error(`${fx.name}: bad advance ${JSON.stringify(item.advance)}`);
      const target = clock.now() + ms;
      await fire(target);
      clock.set(target);
    } else if ("cancel" in item) await engine.cancel(run, item.cancel);
    else if ("retryStep" in item) await engine.retryStep(run, item.retryStep);
    else if ("resetToNode" in item) await engine.resetToNode(run, item.resetToNode);
    else if ("restart" in item) {
      engine = make();
      await engine.wake(run);
    } else if ("wake" in item) await engine.wake(run);
    await settled();
  }
  await fire(Number.MAX_SAFE_INTEGER);

  const journal = await engine.exportJournal(run);
  return { run, journal, entries: await engine.listRunEvents(run), engine, backend, host };
}
