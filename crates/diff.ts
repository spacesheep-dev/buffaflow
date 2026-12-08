// The TS↔Rust differential runner: the same graph and inputs go to both cores, and the journals must be the same
// bytes. `node crates/diff.ts [--cases 300] [--seed 1] [--store sqlite]` after `cargo build --release --examples` (in crates/).
//
//   fixtures   every graph in testdata/graphs with its canned host: TS, Rust and the golden file
//   variants   the same fixtures with their host file changed at random (answers, inputs, scripts)
//   fuzz       generated graphs from the property tests, driven with and without noise; and the saved seeds
//   broken     fixture graphs changed: the checker's problems, and the run a start makes of them. Seven in eight keep
//              a graph's shape (nodes, wires, values, timeouts, retries, state changed), so the engines answer; one in
//              eight is changed blindly, and mostly stops at the door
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

/** What a trace must give on the Rust side: each run's journal, and how each call came out. */
async function traced(trace: Trace, engine: EngineApi): Promise<unknown> {
  const journals = await Promise.all(trace.ids.map((run) => engine.exportJournal(run).catch(() => null)));
  return { journals, errors: trace.ops.filter((o) => o.op !== "restart").map((o) => o.err ?? null) };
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
  const canned = core.cannedHost(fx.host);
  const engine = make({ ...b, host: canned }) as core.Engine;
  try {
    const problems = core.checkGraph(graph, (name) => ((trace.nodeTypes[name] = core.testNodeTypes(fx.host.nodeTypes)(name) ?? null), core.testNodeTypes(fx.host.nodeTypes)(name)));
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

// ---------- the Rust side, and the diff ----------

// --store sqlite: the Rust half keeps its journals in SQLite (crates/buffaflow's store), each run in a database of its own.
const bin = `${root}crates/target/release/examples/${process.argv[process.argv.indexOf("--store") + 1] === "sqlite" && process.argv.includes("--store") ? "diff-sqlite" : "diff"}`;
const out = spawnSync(bin, { input: jobs.map((j) => JSON.stringify(j.job)).join("\n") + "\n", maxBuffer: 1 << 30, encoding: "utf8" });
if (out.status !== 0) throw new Error(`${bin} failed: ${out.stderr || out.error}`);
const answers = out.stdout.trimEnd().split("\n");
/** Problems are compared as sets of JSON objects (key order is TS's own); journals as bytes. */
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) && "severity" in x ? Object.fromEntries(Object.entries(x).sort()) : x));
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
if (shown.length) console.log("\n" + shown.join("\n\n"));
process.exit(Object.values(counts).some((c) => c.differ) ? 1 : 0);
