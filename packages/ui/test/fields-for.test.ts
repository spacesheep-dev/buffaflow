// A record port's fields under a picked value (PortSpec.fieldsFor): a host that knows what a collection's records hold
// says so per collection, and the {{ list offers those fields as paths, with no run needed. The port's type stays
// `record`, so its wires and the check don't change.
import { fromJson, toJson } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import { nodeTypeFromProto, nodeTypeToProto, type Graph, type NodeTypeInfo } from "@buffaflow/core";
import { GraphPortSchema } from "@buffaflow/proto";
import { fieldsFor, knownValues, refChoices, type Seen } from "../src/graph/edit.ts";
import { missingPlaces } from "../src/graph/layout.ts";
import { boxes, buildView, typeLookup } from "../src/graph/model.ts";

const TASKS = "spaces/sp_1/collections/tasks", NOTES = "spaces/sp_1/collections/notes";
const types: NodeTypeInfo[] = [
  {
    name: "test.collection", kind: "value",
    inputs: [{ name: "collection", type: "collection", setting: true }],
    outputs: [{ name: "collection", type: "collection" }],
  },
  {
    name: "test.changed", kind: "event",
    inputs: [{ name: "collection", type: "collection" }],
    outputs: [
      { name: "then", execution: true },
      {
        name: "record", type: "record",
        fieldsFor: [
          { for: { port: "collection", value: TASKS }, fields: [{ name: "assignees", type: "list" }, { name: "title", type: "string" }] },
          { for: { port: "collection", value: NOTES }, fields: [{ name: "body", type: "string" }] },
        ],
      },
    ],
  },
  { name: "test.say", kind: "action", inputs: [{ name: "in", execution: true }, { name: "text", type: "string" }], outputs: [] },
];
const lookup = typeLookup(types);
const graph = (moved: Graph["nodes"][number], extra: Graph["nodes"] = [], wires: Graph["wires"] = []): Graph => ({
  version: "1",
  nodes: [moved, { id: "say", type: "test.say" }, ...extra],
  wires: [{ from: { node: "moved", port: "then" }, to: { node: "say", port: "in" } }, ...wires],
});
const refs = (g: Graph, last?: Seen) => {
  const view = buildView(g, lookup, missingPlaces(g, boxes(g, lookup, true)), true);
  return refChoices(view, "say", last, (n) => knownValues(g, n, lookup)).filter((c) => c.ref.startsWith("moved.record")).map((c) => [c.ref, c.type]);
};
// what the last run's journal showed under moved.record (seenPaths)
const lastRun: Seen = new Map([["moved", new Map([["record", new Map([["title", "string"], ["state", "string"]])]])]]);

describe("a record port's fields under a picked value", () => {
  it("go through the wire, proto JSON included, as they came", () => {
    const back = nodeTypeFromProto(nodeTypeToProto(types[1]!));
    expect(back.outputs[1]).toEqual(types[1]!.outputs[1]);
    expect(nodeTypeFromProto(nodeTypeToProto(types[2]!)).inputs[1]!.fieldsFor).toBeUndefined();
    // a host answering Connect JSON (Spacesheep's catalog) writes the contract's own shape
    const json = { name: "record", type: "record", fieldsFor: [{ for: { port: "collection", value: TASKS }, fields: [{ name: "title", type: "string" }] }] };
    expect(toJson(GraphPortSchema, fromJson(GraphPortSchema, json))).toEqual(json);
  });

  it("are offered for the collection picked on the node, and only its own", () => {
    expect(refs(graph({ id: "moved", type: "test.changed", values: { collection: TASKS } }))).toEqual([
      ["moved.record", "record"], ["moved.record.assignees", "list"], ["moved.record.title", "string"],
    ]);
    expect(refs(graph({ id: "moved", type: "test.changed", values: { collection: NOTES } }))).toEqual([["moved.record", "record"], ["moved.record.body", "string"]]);
  });

  it("are offered for a collection wired from a Collection node, as its pickers read it", () => {
    const g = graph({ id: "moved", type: "test.changed" }, [{ id: "col", type: "test.collection", values: { collection: TASKS } }], [
      { from: { node: "col", port: "collection" }, to: { node: "moved", port: "collection" } },
    ]);
    expect(refs(g).map(([r]) => r)).toEqual(["moved.record", "moved.record.assignees", "moved.record.title"]);
  });

  it("win over the last run's keys where they fit, and leave them be where they don't (a collection the host didn't sample)", () => {
    expect(refs(graph({ id: "moved", type: "test.changed", values: { collection: TASKS } }), lastRun).map(([r]) => r)).toEqual(["moved.record", "moved.record.assignees", "moved.record.title"]);
    expect(refs(graph({ id: "moved", type: "test.changed", values: { collection: "spaces/sp_9/collections/old" } }), lastRun)).toEqual([
      ["moved.record", "record"], ["moved.record.title", "string"], ["moved.record.state", "string"],
    ]);
    expect(refs(graph({ id: "moved", type: "test.changed" }), lastRun).map(([r]) => r)).toEqual(["moved.record", "moved.record.title", "moved.record.state"]);
  });

  it("aren't offered with no collection, or one the host listed none for", () => {
    expect(refs(graph({ id: "moved", type: "test.changed" }))).toEqual([["moved.record", "record"]]);
    expect(refs(graph({ id: "moved", type: "test.changed", values: { collection: "spaces/sp_1/collections/other" } }))).toEqual([["moved.record", "record"]]);
    expect(fieldsFor(undefined, { collection: TASKS })).toEqual([]);
    // a bare name holds a full one, as a choice's `for` reads it
    expect(fieldsFor(types[1]!.outputs[1]!.fieldsFor, { collection: "notes" }).map((f) => f.name)).toEqual(["body"]);
  });
});
