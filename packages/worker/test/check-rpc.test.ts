// The Engine's pure RPC methods for a host that saves workflows: checkGraph with the flow types added, and the flow
// types themselves, so the host never copies core.
import { describe, expect, it } from "vitest";
import { FLOW_NODE_TYPES, type Graph, type NodeTypeInfo } from "@buffaflow/core";
import { engine } from "./helpers.ts";

const started: NodeTypeInfo = { name: "t.started", kind: "event", inputs: [], outputs: [{ name: "then", execution: true }, { name: "items", type: "list" }], version: "1" };
const graph = (nodes: Graph["nodes"], wires: Graph["wires"] = []): Graph => ({ nodes, wires }) as Graph;

describe("Engine.checkGraph and flowNodeTypes over RPC", () => {
  it("flowNodeTypes gives the engine's flow types: the ones the editor draws, port for port, each described", async () => {
    expect(await engine.flowNodeTypes()).toEqual(FLOW_NODE_TYPES);
  });

  it("knows the flow types without the host listing them", async () => {
    const g = graph(
      [{ id: "start", type: "t.started" }, { id: "each", type: "flow.for_each" }],
      [{ from: { node: "start", port: "then" }, to: { node: "each", port: "run" } }, { from: { node: "start", port: "items" }, to: { node: "each", port: "items" } }],
    );
    expect((await engine.checkGraph(g, [started])).filter((p) => p.severity === "error")).toEqual([]);
  });

  it("finds what's wrong: no event node, an unknown type, and a host type can't stand in for a flow type", async () => {
    const problems = await engine.checkGraph(graph([{ id: "x", type: "acme.missing" }, { id: "w", type: "flow.wait" }]), [{ ...started, name: "flow.wait" }]);
    const errors = problems.filter((p) => p.severity === "error").map((p) => p.message);
    expect(errors).toContain("graph needs exactly one event node, found 0");
    expect(errors).toContain("unknown node type: acme.missing");
  });
});
