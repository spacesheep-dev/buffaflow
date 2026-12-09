// Declared defaults (PortSpec.default): what a step uses when an input is left empty travels with its type, through the
// wire and into the editor, which shows it in the empty field, greyed, as the value it will use.
import { describe, expect, it } from "vitest";
import { nodeTypeFromProto, nodeTypeToProto, type Graph, type NodeTypeInfo } from "@buffaflow/core";
import { emptySays, usesDefault } from "../src/graph/edit.ts";
import { buildView, typeLookup } from "../src/graph/model.ts";

const calendar: NodeTypeInfo = {
  name: "calendar.events",
  kind: "action",
  inputs: [
    { name: "run", execution: true },
    { name: "calendar", type: "string", setting: true, default: { label: "primary", value: "primary" } },
    { name: "limit", type: "number", default: { label: "25", value: 25 } },
    { name: "to", type: "string", default: { label: "you" } },
    { name: "query", type: "string", required: true },
    { name: "since", type: "string" },
  ],
  outputs: [{ name: "then", execution: true }],
};

describe("a declared default", () => {
  it("goes through the wire as it came: a label, and a value only when the step's is fixed", () => {
    const back = nodeTypeFromProto(nodeTypeToProto(calendar));
    expect(back.inputs.map((p) => [p.name, p.default])).toEqual([
      ["run", undefined],
      ["calendar", { label: "primary", value: "primary" }],
      ["limit", { label: "25", value: 25 }],
      ["to", { label: "you" }],
      ["query", undefined],
      ["since", undefined],
    ]);
  });

  it("reaches the editor's ports, a setting's too", () => {
    const g: Graph = { version: "1", nodes: [{ id: "c", type: "calendar.events" }], wires: [] };
    const v = buildView(g, typeLookup([calendar]), new Map([["c", { x: 0, y: 0 }]]), true).byId.get("c")!;
    expect(v.settings.find((p) => p.name === "calendar")?.default).toEqual({ label: "primary", value: "primary" });
    expect(v.ins.find((p) => p.name === "to")?.default).toEqual({ label: "you" });
    expect(v.ins.find((p) => p.name === "since")?.default).toBeUndefined();
  });

  it("is what an empty field says, greyed; a required one still asks, and one with none says no value", () => {
    expect(emptySays({ required: false, default: { label: "primary" } }, "needs a value")).toBe("primary · default");
    expect(emptySays({ required: false, default: { label: "you" } }, "needs a value or a wire")).toBe("you · default");
    expect(emptySays({ required: true }, "needs a value or a wire")).toBe("needs a value or a wire");
    expect(emptySays({ required: false }, "needs a value")).toBe("no value");
    // a pick-only field keeps the default's words instead of "pick one (optional)"
    expect(usesDefault(emptySays({ required: false, default: { label: "you" } }, "x"))).toBe(true);
    expect(usesDefault("no value")).toBe(false);
  });
});
