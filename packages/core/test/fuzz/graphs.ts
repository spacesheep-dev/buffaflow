// Valid graphs, generated as a tree of blocks so every one is a DAG by construction, plus the oracle: what a run of
// that graph must do, worked out from the tree and the host's script without any engine.

import fc from "fast-check";
import type { Graph, GraphNode, GraphWire, Json, PortRef } from "../../src/index.ts";
import { FLOW, FOR_EACH, JOIN, NODE_TYPES, ROUTER, RUN, T, WAIT, isFlow } from "./dialect.ts";
import { outValue, type ActPlan } from "./doubles.ts";

// ---------- the tree ----------

export type Item =
  | { k: "act"; plan: ActPlan; maxAttempts: number; handled: boolean; fed: boolean }
  | { k: "router"; cases: number; pick: number; branches: Item[][] }
  | { k: "each"; n: number; concurrency: number; body: Item[] }
  | { k: "wait"; mode: "time" | "signal" | "timeout" | "early"; secs: number; handled: boolean };

export type Block = Item[];

const sometimes = (yes: number, no: number) =>
  fc.oneof({ weight: yes, arbitrary: fc.constant(true) }, { weight: no, arbitrary: fc.constant(false) });

const actArb: fc.Arbitrary<Item> = fc
  .record({
    shape: fc.oneof(
      { weight: 6, arbitrary: fc.constant("ok" as const) },
      { weight: 2, arbitrary: fc.constant("fatal" as const) },
      { weight: 2, arbitrary: fc.constant("waitSignal" as const) },
      { weight: 1, arbitrary: fc.constant("waitTimeout" as const) },
      { weight: 1, arbitrary: fc.constant("unknown" as const) },
    ),
    decision: fc.constantFrom("skip" as const, "retry" as const, "fail" as const, "silent" as const),
    fails: fc.nat({ max: 3 }),
    maxAttempts: fc.integer({ min: 1, max: 4 }),
    big: sometimes(1, 6),
    handled: fc.boolean(),
    fed: sometimes(1, 3),
  })
  .map(({ shape, decision, fails, maxAttempts, big, handled, fed }): Item => {
    const plan: ActPlan = { fails: 0 };
    if (big) plan.big = true;
    if (shape === "ok") plan.fails = fails;
    if (shape === "fatal") plan.fatal = true;
    if (shape === "waitSignal") plan.wait = "signal";
    if (shape === "waitTimeout") plan.wait = "timeout";
    if (shape === "unknown") plan.unknown = decision;
    // A step that waits or may have sent gets one attempt: what a retry of it means isn't what these tests are about.
    const attempts = shape === "ok" ? maxAttempts : 1;
    return { k: "act", plan, maxAttempts: attempts, handled, fed };
  });

const waitArb: fc.Arbitrary<Item> = fc.record({
  k: fc.constant("wait" as const),
  mode: fc.constantFrom("time" as const, "signal" as const, "timeout" as const, "early" as const),
  secs: fc.integer({ min: 1, max: 90 }),
  handled: fc.boolean(),
});

export function blockArb(depth: number, minLength = 1): fc.Arbitrary<Block> {
  const leaf = fc.oneof({ weight: 4, arbitrary: actArb }, { weight: 1, arbitrary: waitArb });
  if (depth <= 0) return fc.array(leaf, { minLength, maxLength: 3 });
  const router: fc.Arbitrary<Item> = fc
    .integer({ min: 1, max: 3 })
    .chain((cases) =>
      fc.record({
        k: fc.constant("router" as const),
        cases: fc.constant(cases),
        pick: fc.integer({ min: 0, max: cases }),
        branches: fc.array(blockArb(depth - 1, 0), { minLength: cases + 1, maxLength: cases + 1 }),
      }),
    );
  const each: fc.Arbitrary<Item> = fc.record({
    k: fc.constant("each" as const),
    n: fc.nat({ max: 3 }),
    concurrency: fc.oneof({ weight: 3, arbitrary: fc.constant(1) }, { weight: 1, arbitrary: fc.integer({ min: 2, max: 3 }) }),
    body: blockArb(depth - 1, 1),
  });
  const item = fc.oneof({ weight: 4, arbitrary: leaf }, { weight: 2, arbitrary: router }, { weight: 2, arbitrary: each });
  return fc.array(item, { minLength, maxLength: 4 });
}

/** Only top-level waits get early signals (a nested wait runs many times); nested ones are made to say so. */
export function normalize(block: Block, nested = false): Block {
  return block.map((it): Item => {
    switch (it.k) {
      case "act":
        return it;
      case "wait":
        return { ...it, mode: nested && it.mode === "early" ? "signal" : it.mode };
      case "router":
        return { ...it, branches: it.branches.map((b) => normalize(b, true)) };
      case "each":
        return { ...it, body: normalize(it.body, true) };
    }
  });
}

export const treeArb = (depth = 2): fc.Arbitrary<Block> => blockArb(depth, 1).map((b) => normalize(b));

// ---------- the graph ----------

/** The tree with the ids the builder gave each item. */
export type Built =
  | (Extract<Item, { k: "act" }> & { id: string; handler?: string })
  | (Extract<Item, { k: "router" }> & { id: string; join: string; branchesB: Built[][] })
  | (Extract<Item, { k: "each" }> & { id: string; bodyB: Built[] })
  | (Extract<Item, { k: "wait" }> & { id: string; handler?: string; signal?: string });

export interface Case {
  graph: Graph;
  tree: Built[];
  plans: Record<string, ActPlan>;
  /** Waits whose signal the driver sends: by node id, "signal" or "early" (sent right after start). */
  waits: Record<string, "time" | "signal" | "timeout" | "early">;
  /** Flow waits on time: node id -> seconds. */
  timed: Record<string, number>;
}

export function buildGraph(tree: Block): Case {
  const nodes: GraphNode[] = [];
  const wires: GraphWire[] = [];
  const plans: Record<string, ActPlan> = {};
  const waits: Case["waits"] = {};
  const timed: Case["timed"] = {};
  const producers: string[] = []; // top-level acts sure to have run before anything after them
  let n = 0;
  const id = (p: string) => `${p}${++n}`;
  const exec = (from: PortRef, to: string) => wires.push({ from, to: { node: to, port: RUN } });

  nodes.push({ id: "start", type: T.start });

  function block(items: Block, nested: boolean): { built: Built[]; entry?: string; exits: PortRef[] } {
    const built: Built[] = [];
    let entry: string | undefined;
    let exits: PortRef[] = [];
    for (const it of items) {
      const b = item(it, nested);
      built.push(b.built);
      if (entry === undefined) entry = b.entry;
      for (const e of exits) exec(e, b.entry);
      exits = b.exits;
    }
    return { built, entry, exits };
  }

  function handler(from: PortRef): string {
    const h = id("h");
    nodes.push({ id: h, type: T.act });
    plans[h] = { fails: 0 };
    exec(from, h);
    return h;
  }

  function item(it: Item, nested: boolean): { built: Built; entry: string; exits: PortRef[] } {
    switch (it.k) {
      case "act": {
        const a = id("a");
        const node: GraphNode = { id: a, type: T.act };
        if (it.maxAttempts > 1) node.retry = { maxAttempts: it.maxAttempts, initialInterval: "1s", backoff: 2, maxInterval: "4s" };
        nodes.push(node);
        const plan: ActPlan = { ...it.plan };
        const from = producers[producers.length - 1];
        if (it.fed && from !== undefined) {
          wires.push({ from: { node: from, port: "out" }, to: { node: a, port: "in" } });
          plan.expectIn = outValue(from, plans[from]?.big);
        }
        plans[a] = plan;
        const b: Built = { ...it, id: a };
        if (it.handled) b.handler = handler({ node: a, port: it.plan.wait ? WAIT.timeoutPort : "failed" });
        const okPlain = !plan.wait && !plan.unknown && !plan.fatal && plan.fails < it.maxAttempts;
        if (!nested && okPlain) producers.push(a);
        return { built: b, entry: a, exits: [{ node: a, port: "then" }] };
      }
      case "router": {
        const r = id("r");
        const j = id("j");
        const value = it.pick < it.cases ? ROUTER.casePort(it.pick) : "no_such_case";
        nodes.push({
          id: r,
          type: FLOW.router,
          values: { routes: ROUTER.routes(Array.from({ length: it.cases }, (_, i) => ROUTER.casePort(i))), [ROUTER.valueInput]: value },
        });
        const branchesB: Built[][] = [];
        it.branches.forEach((br, i) => {
          const port = i < it.cases ? ROUTER.casePort(i) : ROUTER.elsePort;
          const inner = block(br, true);
          branchesB.push(inner.built);
          if (inner.entry === undefined) exec({ node: r, port }, j);
          else {
            exec({ node: r, port }, inner.entry);
            for (const e of inner.exits) exec(e, j);
          }
        });
        nodes.push({ id: j, type: FLOW.join });
        return { built: { ...it, id: r, join: j, branchesB }, entry: r, exits: [{ node: j, port: JOIN.thenPort }] };
      }
      case "each": {
        const f = id("f");
        nodes.push({
          id: f,
          type: FLOW.forEach,
          values: { [FOR_EACH.listKey]: Array.from({ length: it.n }, (_, i) => i), [FOR_EACH.concurrencyKey]: it.concurrency },
        });
        const inner = block(it.body, true);
        if (inner.entry !== undefined) exec({ node: f, port: FOR_EACH.bodyPort }, inner.entry);
        return { built: { ...it, id: f, bodyB: inner.built }, entry: f, exits: [{ node: f, port: FOR_EACH.donePort }] };
      }
      case "wait": {
        const w = id("w");
        const b: Built = { ...it, id: w };
        if (it.mode === "time") {
          nodes.push({ id: w, type: FLOW.wait, values: WAIT.time(`${it.secs}s`) as Record<string, Json> });
          timed[w] = it.secs;
        } else {
          b.signal = `sig_${w}`;
          nodes.push({ id: w, type: FLOW.wait, values: WAIT.event(b.signal, "10m") as Record<string, Json> });
          if (it.handled) b.handler = handler({ node: w, port: WAIT.timeoutPort });
        }
        waits[w] = it.mode;
        return { built: b, entry: w, exits: [{ node: w, port: WAIT.thenPort }] };
      }
    }
  }

  const top = block(tree, false);
  if (top.entry !== undefined) exec({ node: "start", port: "then" }, top.entry);
  for (const [node, p] of Object.entries(plans)) if (p.wait) waits[node] = p.wait;
  return { graph: { nodes, wires, version: "v1" }, tree: top.built, plans, waits, timed };
}

// ---------- the oracle ----------
// semantics.md, read for these graphs: a path that ends (an unwired port taken) ends its router branch, so the Join
// after it gets no arrival and its path ends too; it ends one For each iteration, and the next goes on; at the top it
// ends the run, done. A failure for good with no wired port fails the run.

export interface Expected {
  status: "done" | "failed";
  /** step_done count per test.act node. Exact only when `exact`. */
  done: Record<string, number>;
  /** Host calls per step of a node, attempts 1..n each once (not for steps that wait). */
  calls: Record<string, number>;
  /** Every for_each runs one item at a time, so the run's path is one sequence and counts are exact. */
  exact: boolean;
  /** The node whose failure ended it. */
  stoppedAt?: string;
}

type Flow = "ok" | "end" | "stop";

export function expect(c: Case): Expected {
  const done: Record<string, number> = {};
  const calls: Record<string, number> = {};
  let exact = true;
  let status: Expected["status"] = "done";
  let stoppedAt: string | undefined;
  const inc = (id: string) => (done[id] = (done[id] ?? 0) + 1);

  // A failure for good: its wired port's handler runs and the path ends there, else the run fails.
  function fail(handler: string | undefined, at: string): Flow {
    if (handler) {
      inc(handler);
      return "end";
    }
    status = "failed";
    stoppedAt = at;
    return "stop";
  }

  function run(items: Built[]): Flow {
    for (const it of items) {
      let r: Flow = "ok";
      switch (it.k) {
        case "act": {
          const p = it.plan;
          if (p.unknown) {
            calls[it.id] = p.unknown === "retry" ? 2 : 1;
            if (p.unknown === "skip" || p.unknown === "retry") inc(it.id);
            else r = fail(it.handler, it.id);
          } else if (p.fatal) {
            calls[it.id] = 1;
            r = fail(it.handler, it.id);
          } else if (p.wait === "timeout") {
            // The host answers done on its "timeout" port (a step_done): its handler if wired, else the path ends.
            inc(it.id);
            if (it.handler) inc(it.handler);
            r = "end";
          } else if (p.wait === "signal") {
            inc(it.id);
          } else if (p.fails >= it.maxAttempts) {
            calls[it.id] = it.maxAttempts;
            r = fail(it.handler, it.id);
          } else {
            calls[it.id] = p.fails + 1;
            inc(it.id);
          }
          break;
        }
        case "router":
          r = run(it.branchesB[it.pick] ?? []);
          break;
        case "each":
          if (it.concurrency > 1 && it.n > 1) exact = false;
          for (let i = 0; i < it.n && r !== "stop"; i++) r = run(it.bodyB) === "stop" ? "stop" : "ok";
          break;
        case "wait":
          if (it.mode === "timeout") r = fail(it.handler, it.id);
          break;
      }
      if (r !== "ok") return r;
    }
    return "ok";
  }

  run(c.tree);
  return { status, done, calls, exact: exact || status === "done", stoppedAt };
}

// ---------- a graph checker, so the generator is tested too ----------

const ID = /^[a-z][a-z0-9_]{0,31}$/;

export function graphProblems(g: Graph): string[] {
  const out: string[] = [];
  const byId = new Map<string, GraphNode>();
  for (const nd of g.nodes) {
    if (!ID.test(nd.id)) out.push(`bad id ${nd.id}`);
    if (byId.has(nd.id)) out.push(`duplicate id ${nd.id}`);
    byId.set(nd.id, nd);
    if (!NODE_TYPES[nd.type]) out.push(`unknown type ${nd.type}`);
  }
  const execOut = new Map<string, string[]>();
  for (const w of g.wires) {
    const from = byId.get(w.from.node);
    const to = byId.get(w.to.node);
    if (!from || !to) {
      out.push(`wire to a missing node ${JSON.stringify(w)}`);
      continue;
    }
    const outs = NODE_TYPES[from.type]?.outputs ?? [];
    const ins = NODE_TYPES[to.type]?.inputs ?? [];
    const routerCase = from.type === FLOW.router && /^c\d+$/.test(w.from.port);
    const fp = outs.find((p) => p.name === w.from.port);
    const tp = ins.find((p) => p.name === w.to.port);
    if (!fp && !routerCase) out.push(`${from.id} has no output ${w.from.port}`);
    if (!tp) out.push(`${to.id} has no input ${w.to.port}`);
    const fromExec = routerCase || !!fp?.execution;
    if (tp && fromExec !== !!tp.execution) out.push(`wire ${from.id}.${w.from.port} -> ${to.id}.${w.to.port} mixes execution and data`);
    if (fromExec) execOut.set(from.id, [...(execOut.get(from.id) ?? []), to.id]);
  }
  // acyclic and reachable
  const state = new Map<string, 1 | 2>();
  const visit = (v: string): void => {
    if (state.get(v) === 2) return;
    if (state.get(v) === 1) {
      out.push(`execution cycle through ${v}`);
      return;
    }
    state.set(v, 1);
    for (const w of execOut.get(v) ?? []) visit(w);
    state.set(v, 2);
  };
  visit("start");
  for (const nd of g.nodes) if (!state.has(nd.id)) out.push(`${nd.id} is not reachable from start`);
  for (const nd of g.nodes) if (isFlow(nd.type) && nd.retry) out.push(`flow node ${nd.id} has a retry`);
  return out;
}
