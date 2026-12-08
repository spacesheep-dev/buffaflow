// checkGraph against compile: the golden graphs check clean, every way compile can fail shows up as a problem with
// the same words, and on thousands of broken golden graphs the two agree on whether the graph is good.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { checkGraph, compile, FLOW_PORTS, notAChoice, testNodeTypes, typeMismatch, typesFit, unwiredRef, type Graph, type GraphNode, type GraphWire, type HostFile, type NodeTypeInfo } from "../src/index.ts";

const root = fileURLToPath(new URL("../../../testdata/graphs/", import.meta.url));
const names = readdirSync(root).filter((f) => f.endsWith(".json") && !f.endsWith(".host.json")).map((f) => f.slice(0, -5)).sort();
const load = (name: string) => ({
  graph: JSON.parse(readFileSync(`${root}${name}.json`, "utf8")) as Graph,
  types: testNodeTypes((JSON.parse(readFileSync(`${root}${name}.host.json`, "utf8")) as HostFile).nodeTypes),
});
// compile's errors: a type mismatch is checkGraph's alone (a save refuses it, a run doesn't)
const errors = (g: Graph, types: (n: string) => NodeTypeInfo | undefined) => checkGraph(g, types).filter((p) => p.severity === "error" && !typeMismatch(p));

/** The golden graphs that are wrong on purpose, and what is wrong with each. */
const EXPECTED: Record<string, { severity: string; message: string }[]> = {
  unknown_type: [{ severity: "error", message: "unknown node type: acme.missing" }],
  missing_required_input: [{ severity: "warning", message: "a needs a value or a wire for to" }],
};

describe("checkGraph on the golden graphs", () => {
  for (const name of names) {
    it(name, () => {
      const { graph, types } = load(name);
      const problems = checkGraph(graph, types);
      expect(problems.map((p) => ({ severity: p.severity, message: p.message }))).toEqual(EXPECTED[name] ?? []);
      const plan = compile(graph, types);
      if (plan.error) expect(problems.some((p) => p.severity === "error" && p.message === plan.error)).toBe(true);
    });
  }
});

const types = testNodeTypes({
  "t.typed": {
    inputs: [{ name: "run", execution: true }, { name: "to", type: "string", required: true }, { name: "n", type: "number" }],
    outputs: [{ name: "then", execution: true }, { name: "text", type: "string" }, { name: "n", type: "number" }],
  },
  "t.flowish": { kind: "flow" },
});
const n = (id: string, type = "test.action", more: Partial<GraphNode> = {}): GraphNode => ({ id, type, ...more });
const w = (from: string, to: string, more: Partial<GraphWire> = {}): GraphWire => {
  const [fn, fp] = from.split(".") as [string, string];
  const [tn, tp] = to.split(/\.(.*)/) as [string, string];
  return { from: { node: fn, port: fp }, to: { node: tn, port: tp }, ...more };
};
const g = (nodes: GraphNode[], wires: GraphWire[] = [], state?: Graph["state"]): Graph => ({ nodes, wires, version: "1", ...(state ? { state } : {}) });
const ev = n("ev", "test.event");
const count = [{ name: "count", type: "number" }];

/** One graph for each way `compile` fails. */
const BAD: [string, Graph][] = [
  ["no nodes", { wires: [], version: "1" } as unknown as Graph],
  ["bad node id", g([ev, n("Bad-Id")])],
  ["reserved id", g([ev, n("state")])],
  ["two nodes with one id", g([ev, n("a"), n("a")])],
  ["unknown flow type", g([ev, n("a", "flow.nope")])],
  ["unknown host type", g([ev, n("a", "acme.missing")])],
  ["a host type that says it is flow", g([ev, n("a", "t.flowish")])],
  ["bad timeout", g([ev, n("a", "test.action", { timeout: "soon" })])],
  ["bad retry interval", g([ev, n("a", "test.action", { retry: { maxAttempts: 3, initialInterval: "x" } })])],
  ["routes not a list", g([ev, n("r", "flow.router", { values: { routes: "a" } })])],
  ["a route with no port", g([ev, n("r", "flow.router", { values: { routes: [{}] } })])],
  ["a route's when not an object", g([ev, n("r", "flow.router", { values: { routes: [{ port: "a", when: 3 }] } })])],
  ["join mode", g([ev, n("j", "flow.join", { values: { mode: "some" } })])],
  ["for_each concurrency", g([ev, n("f", "flow.for_each", { values: { concurrency: 0 } })])],
  ["no event", g([n("a")])],
  ["two events", g([ev, n("ev2", "test.event")])],
  ["a wire with no ends", g([ev], [{} as GraphWire])],
  ["a wire to nowhere", g([ev], [w("ev.then", "gone.run")])],
  ["state to state", g([ev], [w("state.count", "state.set count")], count)],
  ["no such state field read", g([ev, n("a")], [w("ev.then", "a.run"), w("state.nope", "a.x")], count)],
  ["a wire from nowhere", g([ev, n("a")], [w("gone.then", "a.run")])],
  ["no such state field set", g([ev], [w("ev.x", "state.set nope")], count)],
  ["a state port that isn't a set", g([ev], [w("ev.x", "state.count")], count)],
  ["two wires set one field", g([ev], [w("ev.x", "state.set count"), w("ev.y", "state.set count")], count)],
  ["execution into a value", g([ev, n("v", "test.value")], [w("ev.then", "v.run")])],
  ["execution into an event", g([ev, n("a")], [w("ev.then", "a.run"), w("a.then", "ev.run")])],
  ["side wire into a Join", g([ev, n("j", "flow.join")], [w("ev.then", "j.a", { side: true })])],
  ["execution loop", g([ev, n("a"), n("b")], [w("ev.then", "a.run"), w("a.then", "b.run"), w("b.then", "a.run")])],
  ["Collect outside a For each", g([ev, n("c", "flow.collect")], [w("ev.then", "c.run")])],
  ["inside and outside a body", g([ev, n("f", "flow.for_each"), n("a")], [w("ev.then", "f.run"), w("f.each", "a.run"), w("f.done", "a.run")])],
  ["values in a loop", g([ev, n("v1", "test.value"), n("v2", "test.value")], [w("v1.out", "v2.x"), w("v2.out", "v1.x")])],
  [
    "a value reading two bodies",
    g(
      [ev, n("p", "flow.parallel"), n("f1", "flow.for_each"), n("f2", "flow.for_each"), n("v", "test.value")],
      [w("ev.then", "p.run"), w("p.a", "f1.run"), w("p.b", "f2.run"), w("f1.item", "v.a"), w("f2.item", "v.b")],
    ),
  ],
  ["state set inside a For each", g([ev, n("f", "flow.for_each"), n("a")], [w("ev.then", "f.run"), w("f.each", "a.run"), w("a.out", "state.set count")], count)],  // refs: {{ node.port }} in a text value, read through the node's ref input and its wire (refs.ts)
  ["a ref input that isn't node.port", g([ev, n("a", "test.action", { refInputs: [{ name: "nodot" }] })], [w("ev.then", "a.run")])],
  ["a ref to a node that isn't there", g([ev, n("a", "test.action", { refInputs: [{ name: "gone.out" }] })], [w("ev.then", "a.run")])],
  ["a ref to a state field that isn't there", g([ev, n("a", "test.action", { refInputs: [{ name: "state.nope" }] })], [w("ev.then", "a.run")], count)],
  ["a ref with no wire", g([ev, n("a"), n("b", "test.action", { refInputs: [{ name: "a.out" }] })], [w("ev.then", "a.run"), w("a.then", "b.run")])],
  ["a ref to a node that runs after", g([ev, n("a"), n("b", "test.action", { refInputs: [{ name: "a.out" }] })], [w("ev.then", "b.run"), w("b.then", "a.run"), w("a.out", "b.a.out")])],
];

describe("every way compile fails is a problem", () => {
  const messages = new Set<string>();
  for (const [name, graph] of BAD) {
    it(name, () => {
      const plan = compile(graph, types);
      expect(plan.error, "compile takes this graph").toBeTypeOf("string");
      messages.add(plan.error!.replace(/[a-z0-9_]+|"[^"]*"/g, "_"));
      const problems = checkGraph(graph, types);
      expect(problems.filter((p) => p.severity === "error").map((p) => p.message)).toContain(plan.error);
    });
  }

  it("covers every fail() in plan.ts", () => {
    const src = readFileSync(fileURLToPath(new URL("../src/plan.ts", import.meta.url)), "utf8");
    // valueError's two messages go through one fail(valueError)
    const fails = [...src.matchAll(/(?:fail\(|valueError \?\?= )([`"])/g)].length;
    expect(fails).toBe(29);
    expect(BAD.length).toBeGreaterThanOrEqual(fails);
  });

  it("reports them all at once, each where it is", () => {
    const graph = g(
      [ev, n("a", "acme.missing"), n("b", "test.action", { timeout: "soon" }), n("c", "flow.collect"), n("r", "flow.router", { values: { routes: [{ port: "x", when: 1 }] } })],
      [w("ev.then", "c.run"), w("ev.then", "gone.run"), w("c.then", "b.run"), w("b.then", "c.run")],
    );
    const problems = errors(graph, types);
    expect(problems.map((p) => p.message)).toEqual([
      "unknown node type: acme.missing",
      'b: bad timeout "soon"',
      "r: a route's when must be an object",
      "a wire ends at gone, which isn't in the graph",
      "execution wires loop through c",
      "Collect c must be inside a For each",
    ]);
    expect(problems[0]).toMatchObject({ node: "a" });
    expect(problems[2]).toMatchObject({ node: "r", port: "x" });
    expect(problems[3]).toMatchObject({ wire: "ev.then->gone.run" });
    expect(compile(graph, types).error).toBe("unknown node type: acme.missing");
  });
});

describe("warnings: what compile lets through", () => {
  const msgs = (graph: Graph) => checkGraph(graph, types).map((p) => `${p.severity}: ${p.message}`);
  it("nodes nothing reaches or reads", () => {
    expect(msgs(g([ev, n("a"), n("v", "test.value")]))).toEqual(["warning: a is never reached: no execution wire leads to it", "warning: nothing reads v"]);
  });
  it("a required input with no value, until it has one", () => {
    const at = (values?: GraphNode["values"], wires: GraphWire[] = []) => g([ev, n("a", "t.typed", values ? { values } : {})], [w("ev.then", "a.run"), ...wires]);
    expect(checkGraph(at(), types)).toEqual([{ node: "a", port: "to", message: "a needs a value or a wire for to", severity: "warning" }]);
    expect(checkGraph(at({ to: "x" }), types)).toEqual([]);
    expect(checkGraph(at(undefined, [w("ev.who", "a.to")]), types)).toEqual([]);
  });
  it("ports a type doesn't have, and types that don't fit", () => {
    const graph = g(
      [ev, n("a", "t.typed", { values: { to: "x" } }), n("b", "t.typed", { values: { to: "x" } })],
      [w("ev.then", "a.run"), w("a.then", "b.go"), w("a.text", "b.n"), w("a.nope", "b.to"), w("a.n", "b.run")],
    );
    expect(checkGraph(graph, types).map((p) => [p.wire, p.severity, p.message])).toEqual([
      ["a.then->b.go", "warning", "b has no input called go"],
      ["a.text->b.n", "error", "a.text gives string, but b.n takes number"],
      ["a.nope->b.to", "warning", "a has no output called nope"],
      ["a.n->b.run", "warning", "a.n is a value, but b.run starts the node: use an execution output"],
    ]);
    // two declared types that don't fit refuse a save, but a run already going (or an old saved workflow) still runs
    expect(checkGraph(graph, types).filter(typeMismatch).map((p) => p.wire)).toEqual(["a.text->b.n"]);
    expect(compile(graph, types).error).toBeUndefined();
  });
  it("a string wired into a session port is refused at save; untyped, any and json still fit it", () => {
    const st = testNodeTypes({
      "s.find": { kind: "action", inputs: [{ name: "run", execution: true }], outputs: [{ name: "then", execution: true }, { name: "id", type: "string" }, { name: "session", type: "session" }, { name: "raw", type: "json" }, { name: "loose" }] },
      "s.message": { kind: "action", inputs: [{ name: "run", execution: true }, { name: "session", type: "session" }], outputs: [{ name: "then", execution: true }] },
    });
    const via = (port: string) => g([ev, n("f", "s.find"), n("m", "s.message")], [w("ev.then", "f.run"), w("f.then", "m.run"), w(`f.${port}`, "m.session")]);
    expect(checkGraph(via("id"), st)).toEqual([{ node: "m", port: "session", wire: "f.id->m.session", severity: "error", message: "f.id gives string, but m.session takes session" }]);
    expect(compile(via("id"), st).error).toBeUndefined();
    for (const port of ["session", "raw", "loose"]) expect(checkGraph(via(port), st), port).toEqual([]);
  });
  it("a choice port takes only a typed value it lists; a wire, a {{ ref }}, an empty value and a port with no choices go", () => {
    const ids = [{ value: "stripe", label: "Stripe" }, { value: "github", label: "GitHub" }];
    const under = [{ value: "charges", label: "Charges", for: { port: "integration", value: "stripe" } }, { value: "issues", label: "Issues", for: { port: "integration", value: "github" } }];
    const ct = testNodeTypes({
      "c.src": { kind: "action", inputs: [{ name: "run", execution: true }], outputs: [{ name: "then", execution: true }, { name: "id", type: "string" }, { name: "n", type: "number" }] },
      "c.call": { kind: "action", inputs: [{ name: "run", execution: true }, { name: "integration", type: "choice", choices: ids }, { name: "table", type: "choice", choices: under }, { name: "later", type: "choice" }, { name: "session", type: "session", choices: ids }], outputs: [{ name: "then", execution: true }] },
    });
    const at = (values: Record<string, unknown>, more: GraphWire[] = []) => g([ev, n("s", "c.src"), n("c", "c.call", { values } as Partial<GraphNode>)], [w("ev.then", "s.run"), w("s.then", "c.run"), ...more]);
    const said = (graph: Graph) => checkGraph(graph, ct).map((p) => [p.port, p.severity, p.message]);
    expect(said(at({ integration: "Stripe/" }))).toEqual([["integration", "error", 'c.integration takes one of its choices, not "Stripe/"']]);
    expect(said(at({ integration: "Stripe" }))).toEqual([["integration", "error", 'c.integration takes one of its choices, not "Stripe"']]);
    expect(said(at({ integration: 5 }))).toEqual([["integration", "error", "c.integration takes one of its choices, not 5"]]);
    for (const ok of [{ integration: "stripe" }, { integration: "" }, { integration: null }, {}, { integration: "{{ which }}" }, { later: "anything" }, { session: "ses_old" }]) expect(said(at(ok)).filter((p) => p[1] === "error"), JSON.stringify(ok)).toEqual([]);
    // a wire fills it in at run time: a string fits a choice, a number doesn't
    expect(said(at({ integration: "Stripe/" }, [w("s.id", "c.integration")]))).toEqual([]);
    expect(said(at({}, [w("s.n", "c.integration")]))).toEqual([["integration", "error", "s.n gives number, but c.integration takes choice"]]);
    // a choice offered under another input's value: only while that input holds it, or the run fills that input in
    expect(said(at({ integration: "stripe", table: "charges" }))).toEqual([]);
    expect(said(at({ integration: "github", table: "charges" }))).toEqual([["table", "error", 'c.table takes one of its choices, not "charges"']]);
    expect(said(at({ table: "charges" }))).toEqual([["table", "error", 'c.table takes one of its choices, not "charges"']]);
    expect(said(at({ integration: "{{ which }}", table: "charges" })).filter((p) => p[1] === "error")).toEqual([]);
    expect(said(at({ table: "issues" }, [w("s.id", "c.integration")]))).toEqual([]);
    // a save refuses it; a run already going, or a workflow saved before the choices changed, still runs
    const bad = at({ integration: "Stripe/" });
    expect(checkGraph(bad, ct).filter(notAChoice).map((p) => p.port)).toEqual(["integration"]);
    expect(checkGraph(bad, ct).filter(typeMismatch)).toEqual([]);
    expect(compile(bad, ct).error).toBeUndefined();
    expect(typesFit("string", "choice") && typesFit("choice", "string") && typesFit("choice", "choice")).toBe(true);
    expect(typesFit("number", "choice") || typesFit("choice", "session")).toBe(false);
  });
  it("a value set into a state field of another type is refused at save too", () => {
    const graph = g([ev, n("a", "t.typed", { values: { to: "x" } })], [w("ev.then", "a.run"), w("a.text", "state.set count")], count);
    const mism = checkGraph(graph, types).filter(typeMismatch);
    expect(mism.map((p) => p.message)).toEqual(["a.text gives string, but state field count is number"]);
    expect(compile(graph, types).error).toBeUndefined();
  });
  it("list<number> fits list, and not text", () => {
    expect(typesFit("list", "list<number>")).toBe(true);
    expect(typesFit("list<number>", "list")).toBe(true);
    expect(typesFit("list<number>", "list<string>")).toBe(false);
    expect(typesFit(undefined, "number")).toBe(true);
    expect(typesFit("string", "number")).toBe(false);
  });
  it("a For each over more than it takes", () => {
    const graph = g([ev, n("f", "flow.for_each", { values: { items: Array.from({ length: 10_001 }, () => 0) } })], [w("ev.then", "f.run")]);
    expect(checkGraph(graph, types).map((p) => p.message)).toEqual(["f: items has 10001, and a For each takes at most 10000"]);
  });
});

describe("refs: a {{ node.port }} in a text value", () => {
  const text = (refs: string[]) => ({ values: { text: refs.map((r) => `{{ ${r} }}`).join(" and ") }, refInputs: refs.map((name) => ({ name })) });
  it("checks clean when its source runs before it and is wired in", () => {
    const graph = g([ev, n("a"), n("v", "test.value"), n("b", "test.action", text(["a.out", "v.out", "state.count"]))], [
      w("ev.then", "a.run"), w("a.then", "b.run"), w("a.out", "b.a.out"), w("v.out", "b.v.out"), w("state.count", "b.state.count"),
    ], count);
    expect(checkGraph(graph, types)).toEqual([]);
    expect(compile(graph, types).error).toBeUndefined();
  });
  it("is an error, at the reader's node and port, when its source doesn't run before it", () => {
    // b runs first and a after it: a.out has no value when b fills in its text
    const graph = g([ev, n("a"), n("b", "test.action", text(["a.out"]))], [w("ev.then", "b.run"), w("b.then", "a.run"), w("a.out", "b.a.out")]);
    expect(checkGraph(graph, types)).toEqual([{ node: "b", port: "a.out", severity: "error", message: "b: {{ a.out }} reads a, which doesn't run before b" }]);
    expect(compile(graph, types).error).toBe("b: {{ a.out }} reads a, which doesn't run before b");
  });
  it("side by side isn't before either", () => {
    const graph = g([ev, n("p", "flow.parallel"), n("a"), n("b", "test.action", text(["a.out"]))], [w("ev.then", "p.run"), w("p.one", "a.run"), w("p.two", "b.run"), w("a.out", "b.a.out")]);
    expect(errors(graph, types).map((p) => p.message)).toEqual(["b: {{ a.out }} reads a, which doesn't run before b"]);
  });
  it("a ref with no wire is an error, since it fills in empty, and compile still takes it; wired, it is clean", () => {
    const graph = g([ev, n("a"), n("b", "test.action", { values: { text: "Hi {{ a.out }}" } })], [w("ev.then", "a.run"), w("a.then", "b.run")]);
    const problems = checkGraph(graph, types);
    expect(problems).toEqual([{ node: "b", port: "a.out", severity: "error", message: "b: {{ a.out }} has no wire, so it fills in empty" }]);
    expect(problems.every(unwiredRef)).toBe(true);
    expect(compile(graph, types).error).toBeUndefined();
    const wired = g([ev, n("a"), n("b", "test.action", { values: { text: "Hi {{ a.out }}" }, refInputs: [{ name: "a.out" }] })], [w("ev.then", "a.run"), w("a.then", "b.run"), w("a.out", "b.a.out")]);
    expect(checkGraph(wired, types)).toEqual([]);
    // a ref input that is listed with no wire is one problem, in compile's words
    const listed = g([ev, n("a"), n("b", "test.action", { values: { text: "Hi {{ a.out }}" }, refInputs: [{ name: "a.out" }] })], [w("ev.then", "a.run"), w("a.then", "b.run")]);
    expect(checkGraph(listed, types).map((p) => p.message)).toEqual(["b: {{ a.out }} needs a wire from a.out"]);
    expect(compile(listed, types).error).toBe("b: {{ a.out }} needs a wire from a.out");
    // {{ port }} is the node's own input, not a ref: nothing to wire
    const own = g([ev, n("a"), n("b", "test.action", { values: { text: "Hi {{ name }}" } })], [w("ev.then", "a.run"), w("a.then", "b.run")]);
    expect(checkGraph(own, types).filter(unwiredRef)).toEqual([]);
  });
  it("a ref input whose type isn't a string counts as no type, and doesn't throw", () => {
    const node = n("b", "test.action", { values: { text: "{{ state.count }}" }, refInputs: [{ name: "state.count", type: 5 as unknown as string }] });
    const graph = g([ev, n("a"), node], [w("ev.then", "a.run"), w("a.then", "b.run"), w("state.count", "b.state.count")], count);
    expect(checkGraph(graph, types)).toEqual([]);
    expect(compile(graph, types).error).toBeUndefined();
  });
});

describe("type and port names are own keys, never Object.prototype's", () => {
  const names = ["constructor", "toString", "hasOwnProperty", "__proto__"];
  it("a node of type constructor (toString, __proto__…) is an unknown type, as compile says", () => {
    for (const type of names) {
      const graph = g([ev, n("a", type)], [w("ev.then", "a.run")]);
      expect(errors(graph, types).map((p) => p.message), type).toEqual([`unknown node type: ${type}`]);
      expect(compile(graph, types).error, type).toBe(`unknown node type: ${type}`);
    }
  });
  it("a required input called constructor with no value is warned about", () => {
    for (const name of names) {
      const own = testNodeTypes({ "t.odd": { inputs: [{ name: "run", execution: true }, { name, required: true }] } });
      const at = (values: GraphNode["values"]) => g([ev, n("a", "t.odd", { values })], [w("ev.then", "a.run")]);
      expect(checkGraph(at({ other: 1 }), own).map((p) => p.message), name).toEqual([`a needs a value or a wire for ${name}`]);
      expect(checkGraph(at(JSON.parse(`{${JSON.stringify(name)}:1}`) as GraphNode["values"]), own), name).toEqual([]);
    }
  });
});

describe("the flow ports are compile's", () => {
  for (const [name, f] of Object.entries(FLOW_PORTS)) {
    it(name, () => {
      const plan = compile(g([ev, n("x", name)]), types);
      const mine = f.outputs.filter((o) => o.execution).map((o) => o.name).filter((p) => p !== "else");
      expect(mine).toEqual(plan.nodes.get("x")!.type.outputs.map((o) => o.name));
    });
  }
});

// ---- broken golden graphs: no error here exactly when compile takes the graph ----

const goldens = names.map(load);
const TYPES = ["test.event", "test.action", "test.value", "test.approval", "flow.router", "flow.parallel", "flow.for_each", "flow.collect", "flow.join", "flow.wait", "acme.missing"];
const PORTS = ["then", "failed", "run", "each", "done", "item", "else", "out", "a", "set count", "count", "timeout"];

const mutation = fc.oneof(
  fc.record({ op: fc.constant("drop_node" as const), i: fc.nat() }),
  fc.record({ op: fc.constant("drop_wire" as const), i: fc.nat() }),
  fc.record({ op: fc.constant("retype" as const), i: fc.nat(), type: fc.constantFrom(...TYPES) }),
  fc.record({ op: fc.constant("side" as const), i: fc.nat() }),
  fc.record({ op: fc.constant("retarget" as const), i: fc.nat(), j: fc.nat(), port: fc.constantFrom(...PORTS) }),
  fc.record({ op: fc.constant("resource" as const), i: fc.nat(), j: fc.nat(), port: fc.constantFrom(...PORTS) }),
  fc.record({ op: fc.constant("add_wire" as const), i: fc.nat(), j: fc.nat(), from: fc.constantFrom(...PORTS), to: fc.constantFrom(...PORTS) }),
  fc.record({ op: fc.constant("dup_node" as const), i: fc.nat() }),
  fc.record({ op: fc.constant("state" as const), on: fc.boolean() }),
);

describe("checkGraph agrees with compile", () => {
  it("on broken golden graphs", () => {
    let bad = 0;
    let runs = 0;
    fc.assert(
      fc.property(fc.nat(goldens.length - 1), fc.array(mutation, { minLength: 1, maxLength: 4 }), (gi, muts) => {
        const base = goldens[gi]!;
        const graph = structuredClone(base.graph);
        const ids = () => [...graph.nodes.map((x) => x.id), "state", "gone"];
        for (const m of muts) {
          const node = graph.nodes.length ? graph.nodes[m.op === "state" ? 0 : m.i % graph.nodes.length] : undefined;
          const wire = graph.wires.length && "i" in m ? graph.wires[m.i % graph.wires.length] : undefined;
          if (m.op === "drop_node" && node) graph.nodes.splice(graph.nodes.indexOf(node), 1);
          else if (m.op === "drop_wire" && wire) graph.wires.splice(graph.wires.indexOf(wire), 1);
          else if (m.op === "retype" && node) node.type = m.type;
          else if (m.op === "side" && wire) wire.side = !wire.side;
          else if (m.op === "retarget" && wire) wire.to = { node: ids()[m.j % ids().length]!, port: m.port };
          else if (m.op === "resource" && wire) wire.from = { node: ids()[m.j % ids().length]!, port: m.port };
          else if (m.op === "add_wire") graph.wires.push({ from: { node: ids()[m.i % ids().length]!, port: m.from }, to: { node: ids()[m.j % ids().length]!, port: m.to } });
          else if (m.op === "dup_node" && node) graph.nodes.push({ ...node });
          else if (m.op === "state") graph.state = m.on ? [{ name: "count", type: "number" }] : undefined;
        }
        const plan = compile(graph, base.types);
        const errs = errors(graph, base.types).map((p) => p.message);
        runs++;
        if (plan.error === undefined) expect(errs).toEqual([]);
        else {
          bad++;
          expect(errs).toContain(plan.error);
        }
      }),
      { numRuns: 5000, seed: 20261207 },
    );
    // the mutations do break graphs, and do leave some whole
    expect(bad).toBeGreaterThan(runs / 5);
    expect(bad).toBeLessThan(runs);
  });
});
