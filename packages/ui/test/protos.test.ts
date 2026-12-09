// Node types made from protos, in the editor: the engine's (the Worker's wasm) types for the demo service
// (crates/buffaflow-core/tests/protos), each port described, a message port's fields on hover, and wires that take
// only the message they say.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Graph, NodeTypeInfo } from "@buffaflow/core";
import { canConnect, choicesFor, knownValues, resourceName, type End } from "../src/graph/edit.ts";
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
      [at("board", "out", "board"), at("move", "in", "column"), "Board doesn't fit Column"],
    ];
    for (const [from, to, why] of cases) {
      expect(canConnect(v, g, from, to), `${from.port.name} -> ${to.port.name}`).toBe(why);
      const w: Graph = { ...g, wires: [...g.wires, { from: { node: from.node.id, port: from.port.name }, to: { node: to.node.id, port: to.port.name } }] };
      const mismatch = engineCheck(w, lookup).filter((p) => p.message.includes(" gives "));
      expect(mismatch.length > 0, `${from.port.name} -> ${to.port.name}`).toBe(why !== undefined);
    }
  });
});

describe("a value node's own value is a setting", () => {
  const g: Graph = {
    version: "1",
    nodes: [
      { id: "ev", type: "t.started" },
      { id: "board", type: "demo.v1.Board", values: { board: "b1" } },
      { id: "column", type: "demo.v1.Column", values: { column: "todo" } },
    ],
    wires: [{ from: { node: "board", port: "board" }, to: { node: "column", port: "board" } }],
  };
  const viewOf = (graph: Graph) => buildView(graph, lookup, missingPlaces(graph, boxes(graph, lookup, true)), true);

  it("has no dot: its parent stays a port to wire, and the panel lists it as a setting with its value", () => {
    const col = viewOf(g).byId.get("column")!;
    expect(col.ins.map((p) => p.name)).toEqual(["board"]);
    expect(col.settings.map((p) => [p.name, shortType(p.type), p.required])).toEqual([["column", "Column", true]]);
    expect(viewOf(g).byId.get("board")!.ins).toEqual([]);
    expect(engineCheck(g, lookup).filter((p) => p.severity === "error")).toEqual([]);
  });

  it("takes no wire: the editor won't land one, and a graph saved with one is told so at that port", () => {
    const v = viewOf(g);
    const col = v.byId.get("column")!;
    expect(canConnect(v, g, { node: v.byId.get("board")!, port: v.byId.get("board")!.outs[0]! }, { node: col, port: col.settings[0]! })).toBe("a setting takes a value, not a wire");
    const old: Graph = { ...g, nodes: g.nodes.map((n) => (n.id === "column" ? { id: "column", type: "demo.v1.Column" } : n)), wires: [...g.wires, { from: { node: "board", port: "board" }, to: { node: "column", port: "column" } }] };
    // its wire still shows, at a dot of its own, so it can be seen and taken off
    const wired = viewOf(old).byId.get("column")!.ins.find((p) => p.name === "column")!;
    expect([wired.wired, wired.setting]).toEqual([true, true]);
    expect(engineCheck(old, lookup).filter((p) => p.severity === "error").map((p) => [p.node, p.port, p.message])).toEqual([
      ["column", "column", "column.column is a setting of the node, not a port: set its value instead of wiring board.board into it"],
    ]);
  });
});

describe("a picker knows a parent through its wire", () => {
  it("makes a resource's full name as the engine does: ids or full names, its own full name winning", () => {
    const col = "boards/{board}/columns/{column}";
    expect(resourceName(col, { board: "b1", column: "todo" })).toBe("boards/b1/columns/todo");
    expect(resourceName(col, { board: "boards/b1", column: "todo" })).toBe("boards/b1/columns/todo");
    expect(resourceName(col, { board: "b2", column: "boards/b1/columns/todo" })).toBe("boards/b1/columns/todo");
    expect(resourceName(col, { column: "todo" })).toBeUndefined();
    expect(resourceName(col, { board: "b1" })).toBeUndefined();
    expect(resourceName(col, { board: "b1", column: "cards/x" })).toBeUndefined();
    expect(resourceName("pull_requests/{pull_request}", { pullRequest: "7" })).toBe("pull_requests/7");
  });

  // a hand-made value node like Spacesheep's Space: no resource, its own value a setting it hands on as is
  const space: NodeTypeInfo = { name: "t.space", kind: "value", inputs: [{ name: "space", type: "string<demo.dev/Board>", setting: true }], outputs: [{ name: "space", type: "string<demo.dev/Board>" }, { name: "title", type: "string" }] };
  const find: NodeTypeInfo = { name: "t.find", kind: "action", inputs: [{ name: "run", execution: true }], outputs: [{ name: "then", execution: true }, { name: "board", type: "string<demo.dev/Board>" }] };
  const look = typeLookup([...types, started, space, find]);
  const graph = (column: Graph["nodes"][number]["values"], wires: [string, string, string, string][]): Graph => ({
    version: "1",
    nodes: [
      { id: "ev", type: "t.started" },
      { id: "board", type: "demo.v1.Board", values: { board: "b1" } },
      { id: "column", type: "demo.v1.Column", values: column },
      { id: "card", type: "demo.v1.Card", values: { card: "c9" } },
      { id: "space", type: "t.space", values: { space: "boards/b7" } },
      { id: "find", type: "t.find" },
    ],
    wires: wires.map(([a, b, c, d]) => ({ from: { node: a, port: b }, to: { node: c, port: d } })),
  });

  it("reads a wire from a resource's value node as its full name, from a value node's setting as its value, and from a step as unknown", () => {
    expect(knownValues(graph({ column: "todo" }, [["board", "board", "column", "board"]]), "column", look)).toEqual({ column: "todo", board: "boards/b1" });
    expect(knownValues(graph({ column: "todo" }, [["space", "space", "column", "board"]]), "column", look)).toEqual({ column: "todo", board: "boards/b7" });
    // a step's output is only known when it runs, so a value typed in before the wire no longer counts
    expect(knownValues(graph({ column: "todo", board: "b2" }, [["find", "board", "column", "board"]]), "column", look)).toEqual({ column: "todo" });
    // a Space-like node's other outputs aren't its setting
    expect(knownValues(graph({ column: "todo" }, [["space", "title", "column", "board"]]), "column", look)).toEqual({ column: "todo" });
    // in turn: a Card under a Column under a wired Board
    const chain = graph({ column: "todo" }, [["board", "board", "column", "board"], ["column", "column", "card", "column"]]);
    expect(knownValues(chain, "card", look)).toEqual({ card: "c9", column: "boards/b1/columns/todo" });
    // a Column whose board isn't known yet has no full name to give
    expect(knownValues(graph({ column: "todo" }, [["column", "column", "card", "column"]]), "card", look)).toEqual({ card: "c9" });
  });

  it("offers a choice under its parent when that parent is set, as an id or a full name, or wired from a node that's set", () => {
    const choices = [
      { value: "boards/b1/columns/todo", label: "To do", for: { port: "board", value: "boards/b1" } },
      { value: "boards/b7/columns/done", label: "Done", for: { port: "board", value: "boards/b7" } },
    ];
    const offered = (g: Graph) => choicesFor(choices, knownValues(g, "column", look)).map((c) => c.label);
    expect(offered(graph({}, [["board", "board", "column", "board"]]))).toEqual(["To do"]);
    expect(offered(graph({}, [["space", "space", "column", "board"]]))).toEqual(["Done"]);
    expect(offered(graph({ board: "b7" }, []))).toEqual(["Done"]);
    expect(offered(graph({ board: "boards/b1" }, []))).toEqual(["To do"]);
    expect(offered(graph({}, [["find", "board", "column", "board"]]))).toEqual([]);
    expect(offered(graph({}, []))).toEqual([]);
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
