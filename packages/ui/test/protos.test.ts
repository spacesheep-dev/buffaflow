// Node types made from protos, in the editor: the engine's (the Worker's wasm) types for the demo service
// (crates/buffaflow-core/tests/protos), each port described, a message port's fields on hover, and wires that take
// only the message they say.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Graph, NodeTypeInfo } from "@buffaflow/core";
import { canConnect, type End } from "../src/graph/edit.ts";
import { missingPlaces } from "../src/graph/layout.ts";
import { boxes, buildView, pillText, portTitle, shortType, typeLookup, type View } from "../src/graph/model.ts";
import { engineCheck, engineNodeTypesFrom } from "./engine-check.ts";

const dir = new URL("../../../crates/buffaflow-core/tests/protos/", import.meta.url);
const read = (file: string) => JSON.parse(readFileSync(new URL(file, dir), "utf8"));
const types = engineNodeTypesFrom(read("demo.json"));
const started: NodeTypeInfo = { name: "t.started", kind: "event", inputs: [], outputs: [{ name: "then", execution: true }, { name: "by", type: "demo.v1.Person" }, { name: "title", type: "string" }] };
const lookup = typeLookup([...types, started]);
const open = "demo.v1.TicketService.OpenTicket";
const graph: Graph = {
  version: "1",
  nodes: [
    { id: "ev", type: "t.started" },
    { id: "each", type: "flow.for_each" },
    { id: "list", type: "demo.v1.TicketService.ListTickets" },
    { id: "open", type: open },
  ],
  wires: [
    { from: { node: "ev", port: "then" }, to: { node: "each", port: "run" } },
    { from: { node: "each", port: "each" }, to: { node: "open", port: "run" } },
  ],
};
const view: View = buildView(graph, lookup, missingPlaces(graph, boxes(graph, lookup, true)), true);
const end = (node: string, side: "in" | "out", port: string): End => {
  const n = view.byId.get(node)!;
  return { node: n, port: (side === "in" ? n.ins : n.outs).find((q) => q.name === port && !q.add)! };
};
const wire = (from: End, to: End): Graph => ({ ...graph, wires: [...graph.wires, { from: { node: from.node.id, port: from.port.name }, to: { node: to.node.id, port: to.port.name } }] });

describe("node types from protos", () => {
  it("the Worker's module makes the types the Rust core's golden has", () => {
    expect(types).toEqual(read("demo.golden.json"));
  });

  it("a port says what it is on hover, and a message port its fields", () => {
    expect(portTitle(end("open", "in", "assignee").port)).toBe(
      ["assignee · Person", "Who it is for: the person the ticket is assigned to and whose queue it lands…", "  name · string · Their display name", '  email · string · Their address, e.g. "ana@example.com"'].join("\n"),
    );
    expect(portTitle(end("open", "in", "run").port)).toBe("run · runs next");
    expect(shortType("list<demo.v1.Ticket>")).toBe("list<Ticket>");
    expect(shortType("string<collection>")).toBe("collection");
    expect(shortType("list<string<field>>")).toBe("list<field>");
    expect(shortType("string<spacesheep.dev/Collection>")).toBe("Collection");
  });

  it("a wire takes only the message its input says, and a proto's number is a number", () => {
    const cases: [End, End, string | undefined][] = [
      [end("ev", "out", "by"), end("open", "in", "assignee"), undefined],
      [end("each", "out", "index"), end("list", "in", "limit"), undefined],
      [end("each", "out", "item"), end("open", "in", "assignee"), undefined],
      [end("list", "out", "tickets"), end("open", "in", "labels"), "list<Ticket> doesn't fit list<string>"],
      [end("list", "out", "total"), end("open", "in", "title"), "int64 doesn't fit string"],
    ];
    for (const [from, to, why] of cases) {
      expect(canConnect(view, graph, from, to), `${from.port.name} -> ${to.port.name}`).toBe(why);
      // and the engine agrees: what the editor lets through, a save takes
      const mismatch = engineCheck(wire(from, to), lookup).filter((p) => p.message.includes(" gives "));
      expect(mismatch.length > 0, `${from.port.name} -> ${to.port.name}`).toBe(why !== undefined);
    }
  });

  it("a resource's value node is its name, and a wire takes only that resource", () => {
    const g: Graph = {
      version: "1",
      nodes: [
        { id: "ev", type: "t.started" },
        { id: "board", type: "demo.v1.Board" },
        { id: "column", type: "demo.v1.Column" },
        { id: "move", type: "demo.v1.BoardService.MoveCard" },
      ],
      wires: [{ from: { node: "ev", port: "then" }, to: { node: "move", port: "run" } }],
    };
    const v = buildView(g, lookup, missingPlaces(g, boxes(g, lookup, true)), true);
    const at = (node: string, side: "in" | "out", port: string): End => {
      const n = v.byId.get(node)!;
      return { node: n, port: (side === "in" ? n.ins : n.outs).find((q) => q.name === port && !q.add)! };
    };
    expect(portTitle(at("column", "in", "board").port)).toBe("board · Board\nA board of columns");
    const cases: [End, End, string | undefined][] = [
      [at("board", "out", "board"), at("column", "in", "board"), undefined],
      [at("column", "out", "column"), at("move", "in", "column"), undefined],
      [at("board", "out", "board"), at("move", "in", "board"), undefined],
      [at("ev", "out", "title"), at("move", "in", "card"), undefined],
      [at("column", "out", "column"), at("move", "in", "card"), "Column doesn't fit Card"],
      [at("board", "out", "board"), at("column", "in", "column"), "Board doesn't fit Column"],
    ];
    for (const [from, to, why] of cases) {
      expect(canConnect(v, g, from, to), `${from.port.name} -> ${to.port.name}`).toBe(why);
      const w: Graph = { ...g, wires: [...g.wires, { from: { node: from.node.id, port: from.port.name }, to: { node: to.node.id, port: to.port.name } }] };
      const mismatch = engineCheck(w, lookup).filter((p) => p.message.includes(" gives "));
      expect(mismatch.length > 0, `${from.port.name} -> ${to.port.name}`).toBe(why !== undefined);
    }
  });
});

describe("a data pill's words", () => {
  const pill = (title: string, name: string) => pillText({ title, outs: [{ name, exec: false, add: false }] as never });
  it("says its one output only when that says more than its name", () => {
    expect(pill("Format", "text")).toBe("Format · text");
    expect(pill("Collection", "collection")).toBe("Collection");
    expect(pill("Board", "boardId")).toBe("Board");
    expect(pill("Pull request", "pull_request")).toBe("Pull request");
  });
});
