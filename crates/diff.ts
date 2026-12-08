// The TS↔Rust differential runner: the same graph and inputs go to both cores, and the journals must be the same
// bytes. `node crates/diff.ts [--cases 300] [--seed 1] [--store sqlite]` after `cargo build --release --examples` (in crates/).
//
//   fixtures   every graph in testdata/graphs with its canned host: TS, Rust and the golden file
//   variants   the same fixtures with their host file changed at random (answers, inputs, scripts)
//   fuzz       generated graphs from the property tests, driven with and without noise; and the saved seeds
//   broken     fixture graphs changed: the checker's problems, and the run a start makes of them. Seven in eight keep
//              a graph's shape (nodes, wires, values, timeouts, retries, state changed), so the engines answer; one in
//              eight is changed blindly, and mostly stops at the door. One in four gives a node's type a "choice" port
//              over one of its values, listed or not
//   waits      generated graphs of one to four side-by-side waits (a host's answer, event, job or time, and flow.wait),
//              with "choice" ports typed, wired, referred to and left empty: the checker's problems, the journals, each
//              run's index row from the store after every call (`deadline`, `waitingOn`), and ListRuns in waiting order
//   rows       those journals cut at a random entry, some waits' deadlines taken out or moved and their kinds
//              changed: the row each core makes of the entries
//
// Left out (and counted): what TS refuses at the door (graphShape) or throws on, and the few inputs the two languages
// can't both hold; each has its reason where it is skipped.
//
// For "fuzz" and "broken" the TypeScript engine's calls are recorded (each call with the clock's time, each host
// answer by its call) and replayed on the Rust engine: a trace.
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import * as core from "../packages/core/src/index.ts";
import type { EngineApi, EngineOptions, Graph, HostFile, Json, StepRequest } from "../packages/core/src/index.ts";
import { drive, noiseArb, quiet, world, type Noise } from "../packages/core/test/fuzz/driver.ts";
import { buildGraph, treeArb, type Block } from "../packages/core/test/fuzz/graphs.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const arg = (name: string, unset: number) => Number(process.argv[process.argv.indexOf(name) + 1] ?? NaN) || unset;
const CASES = arg("--cases", 300);
const SEED = arg("--seed", 1);
/** `--dump <dir>`: each case that differs is written there, with both answers. */
const DUMP = process.argv.includes("--dump") ? process.argv[process.argv.indexOf("--dump") + 1] : undefined;
const read = (path: string) => JSON.parse(readFileSync(root + path, "utf8")) as Json;

interface Job {
  group: string;
  name: string;
  job: Record<string, unknown>;
  /** What the TypeScript core gave: the Rust answer must equal it. */
  expect: unknown;
}
const jobs: Job[] = [];
const skipped: Record<string, number> = {};
const skip = (group: string) => (skipped[group] = (skipped[group] ?? 0) + 1);

// ---------- recording what an engine is asked and what its host answers ----------

interface Trace {
  kind: "trace";
  nodeTypes: Record<string, unknown>;
  answers: Record<string, unknown>;
  ids: string[];
  ops: Record<string, unknown>[];
  limits?: unknown;
}
const callKey = (req: StepRequest) => `${req.key}#${req.attempt}#${req.resume ? JSON.stringify(req.resume) : ""}`;

function recorder(limits?: unknown): { trace: Trace; make: (o: EngineOptions) => EngineApi } {
  const trace: Trace = { kind: "trace", nodeTypes: {}, answers: {}, ids: [], ops: [], limits };
  let made = 0;
  const make = (o: EngineOptions): EngineApi => {
    if (made++) trace.ops.push({ op: "restart" });
    const engine = core.createEngine({
      ...o,
      ids: { run: () => (trace.ids.push(o.ids.run()), trace.ids[trace.ids.length - 1]!) },
      host: {
        nodeType: (name) => ((trace.nodeTypes[name] = o.host.nodeType(name) ?? null), o.host.nodeType(name)),
        cancelJob: o.host.cancelJob?.bind(o.host),
        runStep: (req) => {
          const key = callKey(req);
          return Promise.resolve(o.host.runStep(req)).then(
            (res) => ((trace.answers[key] ??= { res: structuredClone(res) }), res),
            (err) => ((trace.answers[key] ??= { throw: err instanceof Error ? err.message : String(err) }), Promise.reject(err)),
          );
        },
      },
    });
    const op = (name: string, rest: (...a: any[]) => Record<string, unknown>) => (...a: any[]) => {
      const entry: Record<string, unknown> = { op: name, now: o.clock.now(), ...structuredClone(rest(...a)) };
      trace.ops.push(entry);
      return ((engine as any)[name](...a) as Promise<unknown>).catch((err) => Promise.reject(((entry.err = err instanceof core.EngineError ? err.code : "internal"), err)));
    };
    return Object.assign(Object.create(engine) as EngineApi, {
      start: op("start", (req) => ({ req })),
      signal: op("signal", (run, signal) => ({ run, signal })),
      cancel: op("cancel", (run, reason) => ({ run, reason })),
      wake: op("wake", (run) => ({ run })),
      retryStep: op("retryStep", (run, step) => ({ run, step })),
      resetToNode: op("resetToNode", (run, node) => ({ run, node })),
    });
  };
  return { trace, make };
}

/** What a trace must give on the Rust side: each run's journal, how each call came out, and what its "row" and "list" ops saw. */
async function traced(trace: Trace, engine: EngineApi, seen: unknown[] = []): Promise<unknown> {
  const journals = await Promise.all(trace.ids.map((run) => engine.exportJournal(run).catch(() => null)));
  const errors = trace.ops.filter((o) => o.op !== "restart" && o.op !== "row" && o.op !== "list").map((o) => o.err ?? null);
  return seen.length ? { journals, errors, seen } : { journals, errors };
}

// ---------- fixtures, and the same with their host files changed ----------

const names = readdirSync(root + "testdata/graphs").filter((f) => f.endsWith(".json") && !f.endsWith(".host.json")).map((f) => f.slice(0, -5)).sort();
const fixtures = names.map((name) => ({ name, graph: read(`testdata/graphs/${name}.json`) as unknown as Graph, host: read(`testdata/graphs/${name}.host.json`) as HostFile }));
const goldenDiffers: string[] = [];
for (const fx of fixtures) {
  const journal = (await core.runFixture(fx)).journal;
  if (journal !== readFileSync(`${root}testdata/golden/${fx.name}.jsonl`, "utf8")) goldenDiffers.push(fx.name);
  jobs.push({ group: "fixtures", name: fx.name, job: { kind: "fixture", ...fx }, expect: { journal } });
}

const rand = core.seeded(SEED);
const ok = (fn: () => boolean): boolean => {
  try {
    return fn();
  } catch {
    return false;
  }
};
const LONE = /(?<!\\)(\\\\)*\\ud[89a-f]/;
/** Within `ms`, or not at all: a changed script can ask for a year of timers. */
const within = <T>(ms: number, p: Promise<T>): Promise<T | undefined> => Promise.race([p, new Promise<undefined>((r) => setTimeout(r, ms).unref())]).catch(() => undefined);
for (let i = 0; i < CASES; i++) {
  const fx = fixtures[i % fixtures.length]!;
  // The node types stay as they are: Rust reads them into a typed NodeTypeInfo, so a name that is a list never gets in.
  const host = { ...(core.mutated(rand, { ...fx.host, nodeTypes: undefined }) as HostFile), nodeTypes: fx.host.nodeTypes };
  const r = await within(2000, core.runFixture({ ...fx, host }));
  // Left out: a canned host that chokes on a changed answer throws the JS runtime's own words, and the Rust fixture
  // reader is typed where the TS one is not (a start key, a cancel reason or a thrown message that is no text, a limit that
  // is no number).
  const typed = ok(() => (host.startKey === undefined || typeof host.startKey === "string") && (host.script ?? []).every((s) => !("cancel" in s) || typeof s.cancel === "string") && Object.values(host.limits ?? {}).every((l) => Object.values(l).every((n) => typeof n === "number")));
  if (!r || !typed || /Cannot (use|read|convert)|is not (a function|iterable|defined)/.test(r.journal)) skip("variants");
  else if (/"throw":(?!")/.test(JSON.stringify(host)) || LONE.test(JSON.stringify(host))) skip("variants"); // half a surrogate pair: a JS string holds it, a Rust one can't
  else jobs.push({ group: "variants", name: `${fx.name}#${i}`, job: { kind: "fixture", name: fx.name, graph: fx.graph, host }, expect: { journal: r.journal } });
}

// ---------- generated graphs from the property tests, and the saved seeds ----------

async function fuzz(name: string, tree: Block, noise: Noise): Promise<void> {
  const c = buildGraph(tree);
  const w = world(c);
  const { trace, make } = recorder();
  let last: EngineApi | undefined;
  await drive(c, w, (o) => (last = make(o)), noise);
  jobs.push({ group: "fuzz", name, job: trace as unknown as Record<string, unknown>, expect: await traced(trace, last!) });
}
const trees = fc.sample(treeArb(2), { seed: SEED, numRuns: CASES });
const noises = fc.sample(noiseArb, { seed: SEED, numRuns: CASES });
for (let i = 0; i < CASES; i++) await fuzz(`tree ${i}${i % 2 ? " with noise" : ""}`, trees[i]!, i % 2 ? noises[i]! : quiet);
for (const file of readdirSync(root + "testdata/fuzz").filter((f) => f.endsWith(".json"))) {
  // A saved failure's graph. Its event schedule (two engines racing) has no Rust twin: one engine drives it here.
  const saved = read(`testdata/fuzz/${file}`) as { counterexample: [Block] };
  await fuzz(`seed ${file}`, saved.counterexample[0], quiet);
  await fuzz(`seed ${file} with restarts`, saved.counterexample[0], { ...quiet, restart: true });
}
{
  // The crash-recovery graph: a step, a wait on a signal, a step.
  const then = { name: "then", execution: true };
  const types = (name: string) => (name === "test.crash.trigger" ? { name, kind: "event" as const, inputs: [], outputs: [then] } : name.startsWith("test.crash.") ? { name, kind: "action" as const, inputs: [{ name: "run", execution: true }], outputs: [then, { name: "failed", execution: true }, { name: "value" }] } : undefined);
  const b = core.createMemoryBackend();
  const { trace, make } = recorder();
  const host = { nodeType: types, runStep: async (req: StepRequest) => (req.node.type === "test.crash.wait" && !req.resume ? { wait: { on: "event" as const, match: { name: "confirmed" }, timeout: "1h" } } : { done: { outputs: { value: req.step } } }) };
  const engine = make({ ...b, host }) as core.Engine;
  const { run } = await engine.start({ scope: "crash", graph: read("testdata/fuzz/crash/crash-recovery.json") as unknown as Graph });
  await engine.settled();
  await engine.signal(run, { id: "fixed-answer", name: "confirmed", payload: { code: 42 } });
  await engine.settled();
  jobs.push({ group: "fuzz", name: "seed crash/crash-recovery.json", job: trace as unknown as Record<string, unknown>, expect: await traced(trace, engine) });
}

// ---------- broken graphs: the checker, and the run a start makes ----------

/** Every node type some fixture uses, and one nobody knows. */
const TYPES = [...new Set(fixtures.flatMap((f) => f.graph.nodes.map((n) => n.type))), "test.nobody.knows"];
const TIMES = ["0s", "1ms", "250ms", "1s", "90s", "5m", "1h", "2d", "604800s", "1.5s", "soon", "", "-1s", "1 h", "1y"];
const NUMBERS = [0, 1, 2, 3, 5, 1.5, -1, 100, 1e9];
const VALUES: Json[] = [null, true, false, 0, 1, -2.5, "", "text", "{{ input.x }}", "{{ nobody.port }}", "{{ state.n }}", "a {{ input.x }} b", "{{", [], [1, "two", null], {}, { a: { b: [1, 2] } }, { deep: "{{ input.x }}", list: ["{{ input.y }}"] }];

/**
 * A copy of the graph with one to four changes that keep its shape (graphShape takes it), so the checker and the
 * engines are what answer: nodes dropped, doubled, renamed and retyped; wires dropped, doubled, turned round and
 * moved to another node or port; values, timeouts, retries, state fields and the version changed.
 */
function reshaped(rand: () => number, fx: (typeof fixtures)[number]): Graph {
  const g = JSON.parse(JSON.stringify(fx.graph)) as Graph;
  const int = (n: number) => Math.floor(rand() * n);
  const pick = <T>(list: readonly T[]): T => list[int(list.length)]!;
  const info = core.testNodeTypes(fx.host.nodeTypes);
  const nodeId = (): string => (g.nodes.length && rand() < 0.9 ? pick(g.nodes).id : pick(["nobody", "", "input", "state"]));
  /** A port: one the node's type has, one some wire names, or one nobody has. */
  const port = (node: string, out: boolean): string => {
    const t = info(g.nodes.find((n) => n.id === node)?.type ?? "");
    const own = (out ? t?.outputs : t?.inputs)?.map((p) => p.name) ?? [];
    const seen = g.wires.map((w) => (out ? w.from.port : w.to.port));
    const r = rand();
    if (own.length && r < 0.6) return pick(own);
    if (seen.length && r < 0.9) return pick(seen);
    return pick(["then", "run", "failed", "timeout", "value", "items", "nope", ""]);
  };
  const value = (): Json => (rand() < 0.25 && g.nodes.length ? `{{ ${nodeId()}.${port(nodeId(), true)} }}` : (JSON.parse(JSON.stringify(pick(VALUES))) as Json));
  for (let n = 1 + int(4); n > 0; n--) {
    const node = g.nodes.length ? pick(g.nodes) : undefined;
    const wire = g.wires.length ? pick(g.wires) : undefined;
    switch (int(20)) {
      case 0:
        if (node) g.nodes.splice(g.nodes.indexOf(node), 1);
        break;
      case 1:
        if (node) g.nodes.push({ ...(JSON.parse(JSON.stringify(node)) as typeof node), ...(rand() < 0.5 ? { id: `${node.id}_2` } : {}) });
        break;
      case 2:
        if (node) node.id = rand() < 0.5 ? nodeId() : `${node.id}x`;
        break;
      case 3:
      case 4:
        if (node) node.type = pick(TYPES);
        break;
      case 5:
        g.nodes.push({ id: `new${int(3)}`, type: pick(TYPES) });
        break;
      case 6:
      case 7:
        if (wire) g.wires.splice(g.wires.indexOf(wire), 1);
        break;
      case 8:
        if (wire) g.wires.push(JSON.parse(JSON.stringify(wire)) as typeof wire);
        break;
      case 9:
        if (wire) [wire.from, wire.to] = [wire.to, wire.from];
        break;
      case 10:
      case 11:
        if (wire) {
          const end = rand() < 0.5 ? wire.from : wire.to;
          if (rand() < 0.5) end.node = nodeId();
          else end.port = port(end.node, end === wire.from);
        }
        break;
      case 12:
      case 13: {
        const from = nodeId();
        const to = nodeId();
        g.wires.push({ from: { node: from, port: port(from, true) }, to: { node: to, port: port(to, false) }, ...(rand() < 0.2 ? { side: rand() < 0.5 } : {}) });
        break;
      }
      case 14:
        if (wire) {
          if (wire.side === undefined) wire.side = rand() < 0.7;
          else delete wire.side;
        }
        break;
      case 15:
      case 16:
        if (node) {
          const values = (node.values ??= {});
          const keys = [...Object.keys(values), ...(info(node.type)?.inputs.filter((p) => !p.execution).map((p) => p.name) ?? []), "extra"];
          const key = pick(keys);
          if (rand() < 0.25) delete values[key];
          else values[key] = value();
        }
        break;
      case 17:
        if (node) {
          if (rand() < 0.2) delete node.timeout;
          else node.timeout = pick(TIMES);
        }
        break;
      case 18:
        if (node) {
          if (rand() < 0.2) delete node.retry;
          else node.retry = { maxAttempts: pick(NUMBERS), ...(rand() < 0.5 ? { backoff: pick(NUMBERS) } : {}), ...(rand() < 0.5 ? { initialInterval: pick(TIMES) } : {}), ...(rand() < 0.3 ? { maxInterval: pick(TIMES) } : {}) };
        }
        break;
      default: {
        const state = (g.state ??= []);
        const r = rand();
        if (r < 0.2) g.version = pick(["1", "2", "", "x"]);
        else if (r < 0.4 && state.length) state.splice(int(state.length), 1);
        else if (r < 0.6 && state.length) Object.assign(pick(state), rand() < 0.5 ? { type: pick(["number", "string", "list", "object", "boolean", "nope", ""]) } : { scope: pick(["run", "workflow", "nope", ""]) });
        else state.push({ name: pick(["n", "seen", "total", "", ...state.map((f) => f.name)]), type: pick(["number", "string", "list", "object", "boolean", "nope"]), ...(rand() < 0.4 ? { scope: pick(["run", "workflow", "nope"]) } : {}) } as (typeof state)[number]);
        if (!state.length) delete g.state;
      }
    }
  }
  return g;
}

/** How many cases reached each of the paths the generator was taught (choice ports, deadlines, several waits at once). */
const reached: Record<string, number> = { "broken: a choice port": 0, "broken: a value its choice port doesn't list (the checker's error)": 0 };

/**
 * The fixture's node types with one node's type given a "choice" input over one of the node's values (or a value it
 * may get): half the time a text it holds is among the choices.
 */
function withChoice(rand: () => number, g: Graph, types: HostFile["nodeTypes"]): HostFile["nodeTypes"] {
  const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;
  const info = core.testNodeTypes(types);
  const nodes = (Array.isArray(g.nodes) ? g.nodes : []).filter((n) => n && typeof n.type === "string" && !n.type.startsWith("flow.") && info(n.type));
  if (!nodes.length) return types;
  const node = pick(nodes);
  const t = info(node.type)!;
  const held = node.values && typeof node.values === "object" ? (node.values as Record<string, Json>) : {};
  const name = pick([...Object.keys(held), "extra"]);
  const v = Object.hasOwn(held, name) ? held[name] : undefined;
  const choices = ["text", "other", ...(typeof v === "string" && rand() < 0.5 ? [v] : [])].map((value) => ({ value, label: value }));
  const inputs = [...t.inputs.filter((p) => p.name !== name), { name, type: "choice", ...(rand() < 0.9 ? { choices } : {}) }];
  return { ...types, [node.type]: { ...t, inputs } };
}

/** One broken graph in eight is changed blindly, as before: most of those stop at the door, and the door is worth knocking on. */
const BLIND = 8;
const reasons: Record<string, number> = {};
/** How much of "broken" reached an engine: graphs with no error from the checker, runs that started, and their journal entries. */
const started = { clean: 0, runs: 0, entries: 0 };
for (let i = 0; i < CASES; i++) {
  const fx = fixtures[i % fixtures.length]!;
  const graph = i < fixtures.length ? fx.graph : i % BLIND === 0 ? (core.mutated(rand, fx.graph) as Graph) : reshaped(rand, fx);
  try {
    core.graphShape(graph);
  } catch {
    skip("broken");
    reasons["refused at the door"] = (reasons["refused at the door"] ?? 0) + 1;
    continue; // the HTTP layer refuses it before the engine sees it
  }
  const b = core.createMemoryBackend();
  const { trace, make } = recorder();
  const nodeTypes = i >= fixtures.length && i % 4 === 1 ? withChoice(rand, graph, fx.host.nodeTypes) : fx.host.nodeTypes;
  const canned = core.cannedHost({ ...fx.host, nodeTypes });
  const engine = make({ ...b, host: canned }) as core.Engine;
  try {
    const problems = core.checkGraph(graph, (name) => ((trace.nodeTypes[name] = core.testNodeTypes(nodeTypes)(name) ?? null), core.testNodeTypes(nodeTypes)(name)));
    if (nodeTypes !== fx.host.nodeTypes) reached["broken: a choice port"]!++;
    if (problems.some(core.notAChoice)) reached["broken: a value its choice port doesn't list (the checker's error)"]!++;
    await engine.start({ scope: "space_test", workflow: fx.name, graph, input: fx.host.input ?? {} }).catch(() => {});
    // Quiet, not counting the calls a canned host never answers (the trace has no answer for them either).
    let turns = 0;
    do await new Promise((r) => setTimeout(r, 0));
    while (engine.busy() > canned.hung.length && ++turns < 20_000);
    if (engine.busy() > canned.hung.length) {
      skip("broken"); // never quiet: nothing to compare a journal with
      reasons["never quiet"] = (reasons["never quiet"] ?? 0) + 1;
      continue;
    }
    const expect = await traced(trace, engine);
    const journal = (expect as { journals: (string | null)[] }).journals[0];
    if (journal) (started.runs++, (started.entries += journal.trimEnd().split("\n").length - 1));
    if (!problems.some((p) => p.severity === "error")) started.clean++;
    jobs.push({ group: "broken: check", name: `${fx.name}#${i}`, job: { kind: "check", graph, nodeTypes: trace.nodeTypes }, expect: { problems } });
    jobs.push({ group: "broken: run", name: `${fx.name}#${i}`, job: trace as unknown as Record<string, unknown>, expect });
  } catch (e) {
    skip("broken"); // the TypeScript core itself threw on it
    const why = `TS threw: ${String((e as Error)?.message ?? e).slice(0, 80)}`;
    reasons[why] = (reasons[why] ?? 0) + 1;
  }
}

// ---------- waits: side-by-side waits, choice ports, the rows a store keeps and the order it lists them in ----------

const execPorts = (...names: string[]) => names.map((name) => ({ name, execution: true }));
const offered = (value: string) => ({ value, label: value });
/** The node types of "waits": an event with a value, and an action whose "choice" ports are listed each way one can be. */
const WAIT_TYPES: Record<string, core.NodeTypeInfo> = {
  "wt.event": { name: "wt.event", kind: "event", inputs: [], outputs: [...execPorts("then"), { name: "who", type: "string" }] },
  "wt.ask": {
    name: "wt.ask",
    kind: "action",
    inputs: [
      ...execPorts("run"),
      // "deep" is offered only under area "core"
      { name: "mode", type: "choice", choices: [offered("fast"), offered("slow"), { ...offered("deep"), for: { port: "area", value: "core" } }] },
      { name: "area", type: "choice", choices: [offered("core"), offered("ui")] },
      { name: "none", type: "choice", choices: [] }, // nothing to offer yet: takes anything
      { name: "bare", type: "choice" },
      { name: "open", type: "string", choices: [offered("fast")] }, // a picker only: takes anything
    ],
    outputs: [...execPorts("then", "failed", "timeout"), { name: "value" }],
  },
};
const LISTED: Record<string, string[]> = { mode: ["fast", "slow", "deep"], area: ["core", "ui"], none: ["fast"], bare: ["fast"], open: ["fast"] };
const UNLISTED: Json[] = ["nope", "Fast", "fast ", "ui", 1, true, ["fast"], { value: "fast" }];
const REFS = ["{{ input.x }}", "{{ ev.who }}", "as {{ input.x }}", "{{"];
const WAIT_TIMES = ["1s", "90s", "5m", "1h", "1h", "2d", "30d", "400d"];
const ON = ["answer", "event", "job", "time"] as const;

/** What a branch's node does when the host runs it: waits (as `wait` says, `ms` from now for a wait on time), or is done at once. */
type WaitPlan = { wait: Record<string, Json>; ms?: number };

function waitCase(rand: () => number) {
  const int = (n: number) => Math.floor(rand() * n);
  const pick = <T>(list: readonly T[]): T => list[int(list.length)]!;
  const nodes: Graph["nodes"] = [{ id: "ev", type: "wt.event" }];
  const wires: Graph["wires"] = [];
  const plans: Record<string, WaitPlan> = {};
  const drawn = { listed: false, unlisted: false };
  const ask = (id: string): Graph["nodes"][number] => {
    const values: Record<string, Json> = {};
    for (const port of Object.keys(LISTED)) {
      const r = rand();
      if (r < 0.4) continue;
      if (r < 0.62) (values[port] = pick(LISTED[port]!)), (drawn.listed ||= port === "mode" || port === "area");
      else if (r < 0.78) (values[port] = JSON.parse(JSON.stringify(pick(UNLISTED))) as Json), (drawn.unlisted ||= port === "mode" || port === "area");
      else if (r < 0.84) values[port] = pick(["", null]);
      else if (r < 0.93) values[port] = pick(REFS);
      else wires.push({ from: { node: "ev", port: "who" }, to: { node: id, port } });
    }
    return { id, type: "wt.ask", ...(Object.keys(values).length ? { values } : {}), ...(rand() < 0.15 ? { timeout: pick(WAIT_TIMES) } : {}) };
  };
  const n = 1 + int(4);
  if (n > 1) (nodes.push({ id: "fan", type: "flow.parallel" }), wires.push({ from: { node: "ev", port: "then" }, to: { node: "fan", port: "run" } }));
  for (let i = 0; i < n; i++) {
    const id = `w${i}`;
    const timeout = rand() < 0.04 ? pick(["0s", "soon", ""]) : pick(WAIT_TIMES);
    const r = rand();
    if (r < 0.12) nodes.push({ id, type: "flow.wait", values: rand() < 0.5 ? { duration: timeout } : { event: `evt.${int(2)}`, timeout, ...(rand() < 0.3 ? { where: { n: int(2) } } : {}) } });
    else {
      nodes.push(ask(id));
      if (r < 0.92) {
        const on = pick(ON);
        if (on === "time") plans[id] = { wait: { on }, ms: core.parseDuration(timeout) ?? 60_000 };
        else if (on === "answer") plans[id] = { wait: { on, timeout, ...(rand() < 0.15 ? { match: { name: "answer", where: { step: id } } } : {}) } };
        else if (on === "event") plans[id] = { wait: { on, timeout, match: { name: `evt.${int(2)}`, ...(rand() < 0.3 ? { where: { n: int(2) } } : {}) } } };
        else plans[id] = { wait: { on, timeout, ...(rand() < 0.95 ? { job: `job_${i}` } : {}) } };
        if (rand() < 0.03) delete plans[id]!.wait.timeout; // refused: a wait needs one
      }
    }
    wires.push({ from: n > 1 ? { node: "fan", port: "abcd"[i]! } : { node: "ev", port: "then" }, to: { node: id, port: "run" } });
    if (rand() < 0.3) (nodes.push(ask(`after${i}`)), wires.push({ from: { node: id, port: rand() < 0.8 ? "then" : "timeout" }, to: { node: `after${i}`, port: "run" } }));
  }
  return { graph: { nodes, wires, version: "1" } as Graph, plans, drawn };
}

/** A journal's entries (its lines after the first). */
const entriesOf = (journal: string) => journal.trimEnd().split("\n").slice(1).map((l) => JSON.parse(l) as core.JournalEntry);
Object.assign(reached, {
  "waits: a choice port holds a value it lists": 0,
  "waits: a value its choice port doesn't list (the checker's error)": 0,
  "waits: runs started": 0,
  "rows read from the store": 0,
  "rows of a waiting run with a deadline": 0,
  "rows of a run waiting on two or more steps": 0,
  "rows of a run waiting on two or more kinds at once": 0,
  "ListRuns in waiting order, with two or more runs": 0,
  "rows from cut journals": 0,
  "rows from cut journals: waiting with no deadline": 0,
  "rows from cut journals: waiting on two or more kinds": 0,
});
const wrand = core.seeded(SEED ^ 0x5eed5);
for (let i = 0; i < CASES; i++) {
  const rand = wrand;
  const int = (n: number) => Math.floor(rand() * n);
  const pick = <T>(list: readonly T[]): T => list[int(list.length)]!;
  const c = waitCase(rand);
  const b = core.createMemoryBackend();
  const clock = b.clock as unknown as { advance(ms: number): void; now(): number };
  const { trace, make } = recorder();
  const host = {
    nodeType: (name: string) => (Object.hasOwn(WAIT_TYPES, name) ? WAIT_TYPES[name] : undefined),
    runStep: async (req: StepRequest) => {
      const plan = c.plans[req.node.id];
      if (!plan || req.resume) return { done: { outputs: { value: req.step } } };
      return { wait: plan.ms === undefined ? plan.wait : { ...plan.wait, until: clock.now() + plan.ms } } as never;
    },
  };
  const engine = make({ ...b, host }) as core.Engine;
  const seen: unknown[] = [];
  const runs: string[] = [];
  /** Each run's row as the store has it now, and what it waits on by its journal. */
  const rows = async () => {
    await engine.settled();
    for (const run of runs) {
      trace.ops.push({ op: "row", run });
      const row = (await b.store.getIndex(run)) ?? null;
      seen.push(structuredClone(row));
      reached["rows read from the store"]!++;
      if (row?.status !== "waiting") continue;
      if (row.deadline !== undefined) reached["rows of a waiting run with a deadline"]!++;
      const waiting = [...(core.replay(entriesOf(await engine.exportJournal(run)))?.waiting ?? [])];
      if (waiting.length > 1) reached["rows of a run waiting on two or more steps"]!++;
      if (new Set(waiting.map((s) => s.wait?.on ?? "answer")).size > 1) reached["rows of a run waiting on two or more kinds at once"]!++;
    }
  };
  const list = async (q: core.ListRunsQuery) => {
    await engine.settled();
    trace.ops.push({ op: "list", q: q as unknown as Json });
    try {
      const ids: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await engine.listRuns({ ...q, cursor });
        ids.push(...page.runs.map((r) => r.run));
        cursor = page.cursor;
      } while (cursor !== undefined && ids.length < 1000);
      seen.push(ids);
      if (q.order === "waiting" && ids.length > 1) reached["ListRuns in waiting order, with two or more runs"]!++;
    } catch (e) {
      seen.push({ err: e instanceof core.EngineError ? e.code : "internal" });
    }
  };
  try {
    const problems = core.checkGraph(c.graph, host.nodeType);
    jobs.push({ group: "waits: check", name: `waits ${i}`, job: { kind: "check", graph: c.graph, nodeTypes: WAIT_TYPES }, expect: { problems } });
    if (c.drawn.listed) reached["waits: a choice port holds a value it lists"]!++;
    if (problems.some(core.notAChoice)) reached["waits: a value its choice port doesn't list (the checker's error)"]!++;
    for (let n = 1 + int(3); n > 0; n--) {
      const started = await engine.start({ scope: "space_waits", workflow: `wf_${int(2)}`, graph: c.graph, input: { x: pick(["fast", "nope"]) } }).catch(() => undefined);
      if (started) (runs.push(started.run), reached["waits: runs started"]!++);
      await rows();
      clock.advance(pick([0, 1, 1000, 61_000, 3_600_000]));
    }
    let sent = 0;
    for (let n = int(7); n > 0 && runs.length; n--) {
      const run = pick(runs);
      const r = rand();
      const id = `s${i}_${sent++}`;
      const node = `w${int(4)}`;
      if (r < 0.25) await engine.signal(run, { id, name: "answer", payload: { step: node, answer: pick(["yes", "no"]) } }).catch(() => {});
      else if (r < 0.4) await engine.signal(run, { id, name: `evt.${int(2)}`, ...(rand() < 0.7 ? { payload: { n: int(2) } } : {}) }).catch(() => {});
      else if (r < 0.55) await engine.signal(run, { id, name: "job.done", payload: { job: `job_${int(4)}` } }).catch(() => {});
      else if (r < 0.9) {
        // time passes: a step at a time, or to the next deadline; whatever is due is woken
        const next = b.timer.next();
        clock.advance(next && rand() < 0.5 ? Math.max(0, next.at - clock.now()) : pick([1000, 90_000, 3_600_000, 2 * 86_400_000]));
        await engine.settled();
        for (const due of b.timer.take(clock.now())) await engine.wake(due).catch(() => {});
      } else if (r < 0.95) await engine.wake(run).catch(() => {});
      else await engine.cancel(run, "stopped").catch(() => {});
      await rows();
      if (rand() < 0.3) await list({ scope: "space_waits", order: "waiting", limit: 1 + int(3) });
    }
    await list({ scope: "space_waits", order: "waiting", limit: 1 + int(2) });
    await list({ scope: "space_waits", order: "waiting", waitingOn: pick(ON) });
    if (rand() < 0.2) await list({ scope: "space_waits", order: "waiting", ...(rand() < 0.5 ? { status: ["waiting"] } : { failedFirst: true }) }); // refused
    if (rand() < 0.2) await list({ scope: "space_waits", workflow: "wf_0", limit: 1 });
    const expect = (await traced(trace, engine, seen)) as { journals: (string | null)[] };
    jobs.push({ group: "waits: run", name: `waits ${i}`, job: trace as unknown as Record<string, unknown>, expect });
    // The same journals cut short, some of their waits changed: the row each core makes of the entries alone.
    for (const journal of expect.journals) {
      if (!journal) continue;
      const all = entriesOf(journal);
      const waits = all.filter((e) => e.type === "step_waiting");
      const cut = waits.length && rand() < 0.8 ? pick(waits).seq + int(3) : 1 + int(all.length);
      const none = rand() < 0.3; // no wait of this one has a deadline
      const entries = all.filter((e) => e.seq <= cut).map((e): core.JournalEntry => {
        if (e.type !== "step_waiting") return e;
        const r = rand();
        if (none || r < 0.35) return { ...e, deadline: null };
        if (r < 0.5) return { ...e, deadline: e.at + pick([1, 60_000, 86_400_000]) };
        if (r < 0.65) return { ...e, wait: { ...e.wait, on: pick(ON) } };
        return e;
      });
      const st = core.replay(entries);
      const row = st ? core.indexRowOf(st) : null;
      jobs.push({ group: "rows", name: `waits ${i} to ${cut}`, job: { kind: "row", entries }, expect: { row } });
      reached["rows from cut journals"]!++;
      if (row?.status === "waiting" && row.deadline === undefined) reached["rows from cut journals: waiting with no deadline"]!++;
      if (st && row?.status === "waiting" && new Set([...st.waiting].map((s) => s.wait?.on ?? "answer")).size > 1) reached["rows from cut journals: waiting on two or more kinds"]!++;
    }
  } catch (e) {
    skip("waits"); // the TypeScript core itself threw on it
    const why = `waits, TS threw: ${String((e as Error)?.message ?? e).slice(0, 80)}`;
    reasons[why] = (reasons[why] ?? 0) + 1;
  }
}

// ---------- the Rust side, and the diff ----------

// --store sqlite: the Rust half keeps its journals in SQLite (crates/buffaflow's store), each run in a database of its own.
const bin = `${root}crates/target/release/examples/${process.argv[process.argv.indexOf("--store") + 1] === "sqlite" && process.argv.includes("--store") ? "diff-sqlite" : "diff"}`;
const out = spawnSync(bin, { input: jobs.map((j) => JSON.stringify(j.job)).join("\n") + "\n", maxBuffer: 1 << 30, encoding: "utf8" });
if (out.status !== 0) throw new Error(`${bin} failed: ${out.stderr || out.error}`);
const answers = out.stdout.trimEnd().split("\n");
/** Problems and index rows are compared whatever their keys' order (it is TS's own); journals as bytes. */
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) && ("severity" in x || "startedAt" in x) ? Object.fromEntries(Object.entries(x).sort()) : x));
const counts: Record<string, { same: number; differ: number }> = {};
const shown: string[] = [];
jobs.forEach((j, i) => {
  const c = (counts[j.group] ??= { same: 0, differ: 0 });
  const got = canon(JSON.parse(answers[i] ?? "null"));
  const want = canon(j.expect);
  if (got === want) return c.same++;
  c.differ++;
  if (DUMP) writeFileSync(`${DUMP}/${c.differ}-${j.group.replace(/\W+/g, "_")}.json`, JSON.stringify({ name: j.name, job: j.job, ts: j.expect, rust: JSON.parse(answers[i] ?? "null") }, null, 1));
  if (shown.length < 12) {
    let at = 0;
    while (got[at] === want[at]) at++;
    shown.push(`${j.group} / ${j.name}\n  ts:   …${want.slice(Math.max(0, at - 160), at + 200)}\n  rust: …${got.slice(Math.max(0, at - 160), at + 200)}`);
  }
});
console.log(`goldens: ${fixtures.length - goldenDiffers.length}/${fixtures.length} TS journals equal their golden file${goldenDiffers.length ? ` (not: ${goldenDiffers.join(", ")})` : ""}`);
for (const [group, c] of Object.entries(counts)) console.log(`${group}: ${c.same}/${c.same + c.differ} the same${skipped[group.split(":")[0]!] ? ` (${skipped[group.split(":")[0]!]} left out)` : ""}`);
console.log(`broken: ${started.clean} graphs had no error from the checker, ${started.runs} started a run, ${started.entries} journal entries in all`);
if (Object.keys(reasons).length) console.log(`broken, left out: ${Object.entries(reasons).sort((a, b) => b[1] - a[1]).map(([why, n]) => `${n} ${why}`).join("; ")}`);
console.log(`reached:\n${Object.entries(reached).map(([what, n]) => `  ${n} ${what}`).join("\n")}`);
if (shown.length) console.log("\n" + shown.join("\n\n"));
process.exit(Object.values(counts).some((c) => c.differ) ? 1 : 0);
