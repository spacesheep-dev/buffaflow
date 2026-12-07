// A canned host and a runner for test graphs: `testdata/graphs/<name>.json` + `<name>.host.json` in, a journal out.
// The golden test, the CLI's stand-ins and the fuzzers can all drive a graph the same way (docs/semantics.md, 9).
import type { Graph, Host, JournalEntry, Json, NodeTypeInfo, RunId, RunStore, Signal, StepRequest, StepResult, Telemetry } from "./contract.ts";
import { createEngine, type Engine } from "./engine.ts";
import { createMemoryBackend, type Limits, type MemoryBackend } from "./memory.ts";
import { EngineError, isObject, parseDuration, platform } from "./util.ts";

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
export async function runFixture(
  fx: Fixture,
  hooks?: {
    onAppend?: (run: RunId, entries: JournalEntry[]) => void;
    /**
     * Kill the engine at its Nth append (counted over the whole run, from 1): "before" loses the append, "after"
     * writes it and loses the answer. A new engine then wakes the run from its journal and the script carries on.
     */
    crash?: { atAppend: number; when: "before" | "after" };
    /** Passed to every engine the fixture makes. */
    telemetry?: Telemetry;
  },
): Promise<FixtureRun & { crashed: boolean; appends: number }> {
  const file = fx.host;
  const backend = createMemoryBackend({ limits: file.limits });
  const clock = backend.clock as import("./memory.ts").FakeClock;
  const host = cannedHost(file);
  let appends = 0;
  let crashed = false;
  let isDead = (): boolean => false;
  const CRASH = "crashed (test fault)";
  const make = (): Engine => {
    // Each engine gets its own view of the store, which dies with it: a dead engine can't write another byte.
    let dead = false;
    isDead = () => dead;
    const real = backend.store;
    const store: RunStore = {
      append: async (run, entries, expectSeq) => {
        if (dead) throw new Error(CRASH);
        if (hooks?.crash && ++appends === hooks.crash.atAppend) {
          dead = crashed = true;
          if (hooks.crash.when === "after") await real.append(run, entries, expectSeq);
          throw new Error(CRASH);
        } else if (!hooks?.crash) appends++;
        return real.append(run, entries, expectSeq);
      },
      read: (...a) => (dead ? Promise.reject(new Error(CRASH)) : real.read(...a)),
      lastSeq: (...a) => (dead ? Promise.reject(new Error(CRASH)) : real.lastSeq(...a)),
      putIndex: (...a) => (dead ? Promise.reject(new Error(CRASH)) : real.putIndex(...a)),
      getIndex: (...a) => (dead ? Promise.reject(new Error(CRASH)) : real.getIndex(...a)),
      listRuns: (...a) => real.listRuns(...a),
      claimStartKey: (...a) => real.claimStartKey(...a),
      putBlob: (...a) => real.putBlob(...a),
      getBlob: (...a) => real.getBlob(...a),
      getSharedState: (...a) => real.getSharedState(...a),
      setSharedState: (...a) => (dead ? Promise.reject(new Error(CRASH)) : real.setSharedState(...a)),
    };
    return createEngine({ store, timer: backend.timer, lock: backend.lock, clock, host, ids: backend.ids, limiter: file.limits ? backend.limiter : undefined, onAppend: hooks?.onAppend, telemetry: hooks?.telemetry });
  };
  let engine = make();
  let run: RunId = "";
  /** Do one thing and wait for the run to settle. If the engine died on the way: a new one, a wake, and once more. */
  const act = async (fn: () => Promise<unknown>, again = true): Promise<void> => {
    for (let tries = 0; ; tries++) {
      try {
        await fn();
        await settled();
        return;
      } catch (err) {
        if (!(err instanceof Error) || err.message !== CRASH || tries > 2) throw err;
        engine = make();
        if (run) {
          await engine.wake(run);
          await settled();
        }
        if (!again) return;
      }
    }
  };
  // Wait until nothing is in flight, not counting calls the host will never answer (their attempt has to time out).
  const settled = async (): Promise<void> => {
    if (!host.hung.length) return engine.settled();
    for (;;) {
      await new Promise<void>((resolve) => platform.setTimeout(resolve, 0));
      const now = clock.now();
      if (engine.busy() - host.hung.filter((h) => h.deadline > now).length <= 0) {
        if (isDead()) throw new Error(CRASH);
        return;
      }
    }
  };

  const fire = async (until: number): Promise<boolean> => {
    let fired = false;
    for (let guard = 0; guard < 100_000; guard++) {
      const next = backend.timer.next();
      if (!next || next.at > until) break;
      clock.set(next.at);
      for (const due of backend.timer.take(clock.now())) await act(() => engine.wake(due), false);
      fired = true;
    }
    return fired;
  };

  // A start that died is started again under the same key: it must come back as the same run.
  const startKey = file.startKey ?? (hooks?.crash ? `fixture:${fx.name}` : undefined);
  await act(async () => {
    run = (
      await engine.start({
        scope: file.scope ?? "space_test",
        workflow: file.workflow ?? fx.name,
        graph: fx.graph,
        input: file.input ?? {},
        startKey,
        actor: file.actor,
      })
    ).run;
  });

  for (const item of file.script ?? []) {
    if ("signal" in item) await act(() => engine.signal(run, item.signal));
    else if ("advance" in item) {
      const ms = parseDuration(item.advance);
      if (ms === undefined) throw new Error(`${fx.name}: bad advance ${JSON.stringify(item.advance)}`);
      const target = clock.now() + ms;
      await fire(target);
      clock.set(target);
    } else if ("cancel" in item) await act(() => engine.cancel(run, item.cancel));
    else if ("retryStep" in item) {
      // Not repeated after a crash: if its entry was written, the step is no longer failed.
      await act(() => engine.retryStep(run, item.retryStep).catch((e) => (crashed && e instanceof EngineError ? undefined : Promise.reject(e))));
    } else if ("resetToNode" in item) {
      const before = await backend.store.lastSeq(run);
      await act(async () => {
        const entries = await backend.store.read(run, before);
        if (!entries.some((e) => e.type === "step_reset")) await engine.resetToNode(run, item.resetToNode);
      });
    } else if ("restart" in item) {
      engine = make();
      await act(() => engine.wake(run));
    } else if ("wake" in item) await act(() => engine.wake(run));
  }
  await fire(Number.MAX_SAFE_INTEGER);
  await settled();

  const journal = await engine.exportJournal(run);
  return { run, journal, entries: await backend.store.read(run), engine, backend, host, crashed, appends };
}

// ---------- random bodies, for the HTTP fuzz tests ----------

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
