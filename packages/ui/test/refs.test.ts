// {{ node.port }} refs: what refsIn reads from a node's text, and syncRefInputs keeping ref inputs and their wires
// in step with it as the editor's text is typed. What it makes is checked by the engine itself (engineCheck).
import { describe, expect, it } from "vitest";
import { refsIn, syncRefInputs, testNodeTypes, type Graph, type GraphNode } from "@buffaflow/core";
import { engineCheck } from "./engine-check.ts";

const ev: GraphNode = { id: "ev", type: "test.event" };
const graph = (b: Partial<GraphNode>, more: Partial<Graph> = {}): Graph => ({
  version: "1",
  nodes: [ev, { id: "a", type: "test.action" }, { id: "b", type: "test.action", ...b }],
  wires: [
    { from: { node: "ev", port: "then" }, to: { node: "a", port: "run" } },
    { from: { node: "a", port: "then" }, to: { node: "b", port: "run" } },
  ],
  ...more,
});
const refWires = (g: Graph) => g.wires.filter((w) => w.to.port.includes("."));
const b = (g: Graph) => g.nodes.find((n) => n.id === "b")!;

describe("refsIn", () => {
  it("reads node.port refs from text values, each once, and leaves a node's own {{ port }} alone", () => {
    const node: GraphNode = { id: "b", type: "t", values: { text: "{{ a.out }} {{a.out}} {{ name }} {{ ev.who }}", n: 3, deep: { t: "{{ a.x }}" } } };
    expect(refsIn(node).map((r) => r.name)).toEqual(["a.out", "ev.who", "a.x"]);
    expect(refsIn(node)[0]).toEqual({ name: "a.out", node: "a", port: "out" });
  });

  it("reads the texts at any depth of an object or list value, in order, and never a key", () => {
    const node: GraphNode = { id: "b", type: "t", values: { body: { "{{ k.ey }}": "x", title: "Re: {{ a.out.title }}", tags: ["{{ ev.who }}", 3, [{ deep: "{{ a.n }}" }]] }, list: ["{{ a.out }}", null] } };
    expect(refsIn(node).map((r) => r.name)).toEqual(["a.out", "ev.who", "a.n"]);
  });

  it("a nested ref gets its ref input and wire, and one to a node that isn't there is check's to name", () => {
    const g = syncRefInputs(graph({ values: { body: { title: "{{ a.out.title }}", tags: ["{{ gone.out }}"] } } }));
    expect(b(g).refInputs).toEqual([{ name: "a.out" }]);
    expect(refWires(g)).toEqual([{ from: { node: "a", port: "out" }, to: { node: "b", port: "a.out" } }]);
    expect(engineCheck(g, testNodeTypes()).map((p) => p.message)).toEqual(["b: {{ gone.out }} has no wire, so it fills in empty"]);
    const said = { ...g, nodes: g.nodes.map((n) => (n.id === "b" ? { ...n, refInputs: [...n.refInputs!, { name: "gone.out" }] } : n)) };
    expect(engineCheck(said, testNodeTypes()).filter((p) => p.severity === "error").map((p) => p.message)).toEqual(["b: {{ gone.out }} reads gone, which isn't in the graph"]);
  });
});

describe("refs with a path", () => {
  it("make the port's ref input once, however many paths read it", () => {
    const node: GraphNode = { id: "b", type: "t", values: { text: "{{ a.out.title }} by {{ a.out.who.name }}", whole: "{{ a.out }}" } };
    expect(refsIn(node)).toEqual([{ name: "a.out", node: "a", port: "out" }]);
    const g = syncRefInputs(graph({ values: { text: "{{ a.out.title }}", more: "{{ a.out.who }}" } }));
    expect(b(g).refInputs).toEqual([{ name: "a.out" }]);
    expect(refWires(g)).toEqual([{ from: { node: "a", port: "out" }, to: { node: "b", port: "a.out" } }]);
    expect(engineCheck(g, testNodeTypes())).toEqual([]);
  });
  it("aren't a ref input's name: that is node.port only", () => {
    const g = graph({ refInputs: [{ name: "a.out.title" }] });
    expect(engineCheck(g, testNodeTypes()).map((p) => p.message)).toContain('b: ref input "a.out.title" must be node.port');
  });
});

describe("syncRefInputs", () => {
  it("gives a ref a ref input and a data wire from its source", () => {
    const g = syncRefInputs(graph({ values: { text: "Moved {{ a.out }}", whole: "{{ ev.who }}" } }));
    expect(b(g).refInputs).toEqual([{ name: "a.out" }, { name: "ev.who" }]);
    expect(refWires(g)).toEqual([
      { from: { node: "a", port: "out" }, to: { node: "b", port: "a.out" } },
      { from: { node: "ev", port: "who" }, to: { node: "b", port: "ev.who" } },
    ]);
    expect(engineCheck(g, testNodeTypes())).toEqual([]);
  });

  it("takes them away when the text no longer has the ref, and keeps other wires", () => {
    const g1 = syncRefInputs(graph({ values: { text: "{{ a.out }} {{ ev.who }}" } }));
    const g2 = syncRefInputs({ ...g1, nodes: g1.nodes.map((n) => (n.id === "b" ? { ...n, values: { text: "{{ ev.who }}" } } : n)) });
    expect(b(g2).refInputs).toEqual([{ name: "ev.who" }]);
    expect(refWires(g2).map((w) => w.to.port)).toEqual(["ev.who"]);
    expect(g2.wires.length).toBe(3);
    const g3 = syncRefInputs({ ...g2, nodes: g2.nodes.map((n) => (n.id === "b" ? { ...n, values: { text: "plain" } } : n)) });
    expect(b(g3).refInputs).toBeUndefined();
    expect(refWires(g3)).toEqual([]);
  });

  it("gives the same graph back when nothing changes", () => {
    const g = syncRefInputs(graph({ values: { text: "{{ a.out }}" } }));
    expect(syncRefInputs(g)).toBe(g);
    const plain = graph({ values: { text: "no refs" } });
    expect(syncRefInputs(plain)).toBe(plain);
  });

  it("wires a state field, and leaves refs to itself or to nodes that aren't there for check to name", () => {
    const g = syncRefInputs(graph({ values: { text: "{{ state.count }} {{ b.out }} {{ gone.out }} {{ state.nope }}" } }, { state: [{ name: "count", type: "number" }] }));
    expect(b(g).refInputs).toEqual([{ name: "state.count" }]);
    expect(refWires(g)).toEqual([{ from: { node: "state", port: "count" }, to: { node: "b", port: "state.count" } }]);
    expect(engineCheck(g, testNodeTypes()).map((p) => p.message)).toEqual(["b: {{ b.out }} has no wire, so it fills in empty", "b: {{ gone.out }} has no wire, so it fills in empty", "b: {{ state.nope }} has no wire, so it fills in empty"]);
  });

  it("keeps a ref input's type and adds no second wire when one is there", () => {
    const g0 = graph({ values: { text: "{{ a.out }}" }, refInputs: [{ name: "a.out", type: "object" }] });
    const g = syncRefInputs({ ...g0, wires: [...g0.wires, { from: { node: "a", port: "out" }, to: { node: "b", port: "a.out" } }] });
    expect(g).toBe(syncRefInputs(g));
    expect(b(g).refInputs).toEqual([{ name: "a.out", type: "object" }]);
    expect(refWires(g).length).toBe(1);
  });
});

describe("the {{ list's rows (James, ch_90837 [95039])", () => {
  it("show only what's left to pick once the text reaches a dot", async () => {
    const { refTail } = await import("../src/graph/edit.ts");
    expect(refTail("moved.record.assignees", "moved.record.")).toBe(".assignees");
    expect(refTail("moved.record.state", "moved.record.st")).toBe(".state");
    expect(refTail("moved.record", "moved.")).toBe(".record");
    // nothing typed past a dot yet, or a row from another node: the whole ref
    expect(refTail("moved.record", "mov")).toBe("moved.record");
    expect(refTail("find.record.title", "moved.record.")).toBe("find.record.title");
  });
});
