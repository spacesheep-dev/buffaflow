// The canvas's model, layout and edit rules, without a browser. scripts/graph-check.ts drives the real thing.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { testNodeTypes, type Graph, type JournalEntry } from "@buffaflow/core";
import { engineCheck } from "./engine-check.ts";
import { addNode, ago, canConnect, choicesFor, marked, pickOnly, commit, connect, freePort, insertRef, jsonSpot, matchChoices, matchRefs, moveNodes, newId, openRef, parseValue, patchWire, redo, refChoices, removeNode, renameNode, seenPaths, setValue, showValue, startHistory, typeFields, undo, type End, type RefChoice } from "../src/graph/edit.ts";
import { demoGraph, demoTypes, gridGraph } from "../src/graph/fixtures.ts";
import { autoLayout, missingPlaces } from "../src/graph/layout.ts";
import { boxes, buildView, moveView, NODE_W, NODE_W_MAX, typeClass, typeLookup, typeTitle, wirePath, type View } from "../src/graph/model.ts";

const root = fileURLToPath(new URL("../../../testdata/graphs/", import.meta.url));
const names = readdirSync(root).filter((f) => f.endsWith(".json") && !f.endsWith(".host.json")).map((f) => f.slice(0, -5));
const lookup = typeLookup(demoTypes);
const viewOf = (g: Graph, edit = false): View => buildView(g, lookup, missingPlaces(g, boxes(g, lookup, edit)), edit);
const end = (v: View, node: string, side: "in" | "out", port: string): End => {
  const n = v.byId.get(node)!;
  const p = (side === "in" ? n.ins : n.outs).find((q) => (port === "+" ? q.add : q.name === port && !q.add));
  if (!p) throw new Error(`no ${side} port ${port} on ${node}`);
  return { node: n, port: p };
};

describe("the picture", () => {
  const v = viewOf(demoGraph());
  it("has every node, the state node, and every wire", () => {
    expect(v.nodes.map((n) => n.id)).toEqual([...demoGraph().nodes.map((n) => n.id), "state"]);
    expect(v.wires.length).toBe(demoGraph().wires.length);
  });
  it("tells execution wires from value wires", () => {
    const kind = (name: string) => v.wires.find((w) => w.name === name)!;
    expect(kind("merged.then->summary.run")).toMatchObject({ exec: true, side: false });
    expect(kind("risky.high->flag.run")).toMatchObject({ exec: true, side: true });
    expect(kind("merged.title->summary.text")).toMatchObject({ exec: false, type: "string" });
    expect(kind("files.item->review.file")).toMatchObject({ exec: false, type: "object" });
    expect(kind("draft.text->state.set last_notes")).toMatchObject({ exec: false });
  });
  it("gives a router its routes and else, and a node its ports in order: execution, then values", () => {
    expect(v.byId.get("risky")!.outs.map((p) => `${p.name}${p.exec ? "!" : ""}`)).toEqual(["high!", "else!", "value", "route"]);
    expect(v.byId.get("summary")!.ins.map((p) => p.name)).toEqual(["run", "text", "words"]);
    expect(v.byId.get("ok")!.outs.filter((p) => p.exec).map((p) => p.name)).toEqual(["then", "failed"]);
  });
  it("gives an action then and failed only, failed last and armed once then is wired; a trigger and a flow node no failed of their own", () => {
    const exec = (id: string, v: View) => v.byId.get(id)!.outs.filter((p) => p.exec).map((p) => `${p.name}${p.fail ? (p.armed ? "+" : "-") : ""}`);
    // slack.post lists no execution outputs; people.ask lists then and failed; Flag it's then isn't wired
    expect(exec("post", v)).toEqual(["then", "failed-"]);
    expect(exec("ok", v)).toEqual(["then", "failed+"]);
    expect(exec("merged", v)).toEqual(["then"]);
    expect(exec("files", v)).toEqual(["each", "done"]);
    // another way out a type lists shows only when a wire uses it (the engine's check refuses the type)
    const ex = (...names: string[]) => names.map((name) => ({ name, execution: true }));
    const oldLookup = typeLookup([...demoTypes, { name: "old.ask", kind: "action", inputs: ex("run"), outputs: ex("then", "failed", "yes", "no") }]);
    const old: Graph = { version: "1", nodes: [{ id: "ev", type: "github.pr.merged" }, { id: "ask", type: "old.ask" }, { id: "b", type: "slack.post" }], wires: [{ from: { node: "ev", port: "then" }, to: { node: "ask", port: "run" } }, { from: { node: "ask", port: "yes" }, to: { node: "b", port: "run" } }] };
    expect(exec("ask", buildView(old, oldLookup, missingPlaces(old, boxes(old, oldLookup, false)), false))).toEqual(["then", "yes", "failed-"]);
  });
  it("puts each pin on its node's edge: a card's down from its run-order arrow, a hexagon's on its slanted sides", () => {
    const n = v.byId.get("summary")!;
    expect(n.ins.map((p) => [p.dx, p.dy])).toEqual([[0, 16], [0, 31], [0, 46]]);
    expect(n.outs.every((p) => p.dx === n.w)).toBe(true);
    expect(n.h).toBe(56);
    const f = v.byId.get("files")!; // run, items in; each, done, item, index, count out
    expect(f.h).toBe(10 + 5 * 15);
    expect(f.outs.map((p) => p.dy)).toEqual([12.5, 27.5, 42.5, 57.5, 72.5]);
    expect(f.outs[2]!.dx).toBe(f.w); // the point
    expect(f.outs[0]!.dx).toBeCloseTo(f.w - (20 * 30) / 42.5);
  });
  it("grows a node to fit its name up to NODE_W_MAX, its outputs on the new edge, and names an untitled node by its type's title", () => {
    const g: Graph = {
      version: "1",
      nodes: [
        { id: "short", type: "test.action", label: "Go" },
        { id: "mid", type: "test.action", label: "Comment on the issue" },
        { id: "long", type: "test.action", label: "Send the digest of every merged pull request to the team's channel" },
        { id: "titled", type: "test.action" },
      ],
      wires: [{ from: { node: "short", port: "then" }, to: { node: "long", port: "run" } }],
    };
    const t = typeLookup([{ ...testNodeTypes()("test.action")!, title: "When a pull request is merged and checked" }]);
    const v = buildView(g, t, new Map(), false);
    const w = (id: string) => v.byId.get(id)!.w;
    expect(w("short")).toBe(NODE_W);
    expect(w("mid")).toBeGreaterThan(NODE_W);
    expect(w("mid")).toBeLessThan(NODE_W_MAX);
    expect(w("long")).toBe(NODE_W_MAX);
    expect(v.byId.get("titled")!.title).toBe("When a pull request is merged and checked");
    for (const n of v.nodes) expect(n.outs.every((p) => p.dx === n.w), n.id).toBe(true);
  });
  it("offers a + only in edit mode: a Join's inputs, a Parallel's outputs, free values on types that list none", () => {
    const g: Graph = { version: "1", nodes: [{ id: "ev", type: "test.event" }, { id: "j", type: "flow.join" }, { id: "p", type: "flow.parallel" }, { id: "a", type: "test.action" }], wires: [] };
    const t = typeLookup(["test.event", "test.action"].map((x) => testNodeTypes()(x)!));
    const adds = (edit: boolean) => buildView(g, t, new Map(), edit).nodes.map((n) => [n.id, n.ins.filter((p) => p.add).length, n.outs.filter((p) => p.add).length]);
    expect(adds(false)).toEqual([["ev", 0, 0], ["j", 0, 0], ["p", 0, 0], ["a", 0, 0]]);
    expect(adds(true)).toEqual([["ev", 0, 1], ["j", 1, 0], ["p", 0, 1], ["a", 1, 1]]);
  });
  it("draws every golden graph: all nodes, all wires between real ports", () => {
    for (const name of names) {
      const g = JSON.parse(readFileSync(`${root}${name}.json`, "utf8")) as Graph;
      const host = JSON.parse(readFileSync(`${root}${name}.host.json`, "utf8")) as { nodeTypes?: Parameters<typeof testNodeTypes>[0] };
      const t = testNodeTypes(host.nodeTypes);
      const view = buildView(g, t, autoLayout(g, boxes(g, t, false)), false);
      expect(view.nodes.filter((n) => n.id !== "state").length, name).toBe(g.nodes.length);
      expect(view.wires.length, name).toBe(g.wires.length);
    }
  });
  it("moves a node and only its wires", () => {
    const m = moveView(v, new Map([["summary", { x: 5, y: 6 }]]));
    expect(m.byId.get("summary")).toMatchObject({ x: 5, y: 6 });
    expect(m.byId.get("files")).toBe(v.byId.get("files"));
    const touched = m.wires.filter((w, i) => w !== v.wires[i]).map((w) => w.name);
    expect(touched.sort()).toEqual(v.wires.filter((w) => w.from.id === "summary" || w.to.id === "summary").map((w) => w.name).sort());
  });
  it("names types and colours them the same every time", () => {
    expect(typeTitle("flow.for_each")).toBe("For each");
    expect(typeTitle("spacesheep.record.set")).toBe("Record set");
    expect([undefined, "any", "string", "number", "boolean", "list<number>", "object"].map(typeClass)).toEqual(["t-any", "t-any", "t-text", "t-num", "t-bool", "t-list", "t-obj"]);
    expect(typeClass("money")).toBe(typeClass("money"));
    expect(wirePath(0, 0, 200, 40)).toBe("M0,0C100,0 100,40 200,40");
  });
});

describe("auto-layout", () => {
  it("goes left to right: every wire's source is in an earlier column", () => {
    const g = demoGraph();
    const v = viewOf(g);
    for (const w of v.wires) if (w.from.id !== "state" && w.to.id !== "state") expect(w.from.x, w.name).toBeLessThan(w.to.x);
  });
  it("overlaps nothing, on the demo and on 500 nodes", () => {
    for (const g of [demoGraph(), gridGraph(500)]) {
      const v = viewOf(g);
      const byCol = new Map<number, typeof v.nodes>();
      for (const n of v.nodes) byCol.set(n.x, [...(byCol.get(n.x) ?? []), n]);
      for (const col of byCol.values()) {
        col.sort((a, b) => a.y - b.y);
        for (let i = 1; i < col.length; i++) expect(col[i]!.y).toBeGreaterThanOrEqual(col[i - 1]!.y + col[i - 1]!.h + 20);
      }
      const xs = [...byCol.keys()].sort((a, b) => a - b);
      for (let i = 1; i < xs.length; i++) expect(xs[i]! - xs[i - 1]!).toBeGreaterThanOrEqual(Math.max(...byCol.get(xs[i - 1]!)!.map((n) => n.w)) + 60);
    }
  });
  it("is the same every time, and puts a value beside what reads it", () => {
    const a = autoLayout(demoGraph(), boxes(demoGraph(), lookup, false));
    const b = autoLayout(demoGraph(), boxes(demoGraph(), lookup, false));
    expect([...a]).toEqual([...b]);
    expect(a.get("owner")!.x).toBe(a.get("merged")!.x); // nothing reads it: with the start
    expect(a.get("draft")!.x).toBeGreaterThan(a.get("notes")!.x);
  });
  it("wraps a graph too wide for its room onto rows, and leaves one that fits alone", () => {
    const g = demoGraph();
    // every box the same width, so a row's columns line up with the next row's and can be counted by their x
    const b = boxes(g, lookup, false).map((n) => ({ ...n, w: NODE_W }));
    const rows = (room?: { w: number; h: number }) => {
      const at = autoLayout(g, b, room);
      const xs = new Set([...at].filter(([id]) => id !== "state").map(([, p]) => p.x));
      const width = Math.max(...[...at.values()].map((p) => p.x)) + 188;
      return { cols: xs.size, width, height: Math.max(...b.map((n) => at.get(n.id)!.y + n.h)) - Math.min(...[...at.values()].map((p) => p.y)) };
    };
    expect(rows().cols).toBe(8);
    expect(rows({ w: 3000, h: 800 }).cols).toBe(8); // it fits: one row
    const wide = rows({ w: 1300, h: 800 });
    expect(wide.cols).toBe(4); // two rows of four
    expect(wide.width).toBeLessThanOrEqual(1300);
    const phone = rows({ w: 340, h: 700 });
    expect(phone.cols).toBe(1); // one under another: panned one way only
    // nothing overlaps after wrapping
    const at = autoLayout(g, b, { w: 1300, h: 800 });
    const placed = b.map((n) => ({ ...n, ...at.get(n.id)! }));
    for (const a of placed) for (const c of placed) if (a.id < c.id) expect(a.x + a.w <= c.x || c.x + c.w <= a.x || a.y + a.h <= c.y || c.y + c.h <= a.y, `${a.id} over ${c.id}`).toBe(true);
    // 500 nodes, wrapped however it comes out: still nothing overlaps
    const big = gridGraph(500);
    const bb = boxes(big, lookup, false);
    const bat = autoLayout(big, bb, { w: 1300, h: 800 });
    const bp = bb.map((n) => ({ ...n, ...bat.get(n.id)! }));
    let over = 0;
    for (let i = 0; i < bp.length; i++) for (let j = i + 1; j < bp.length; j++) {
      const a = bp[i]!, c = bp[j]!;
      if (!(a.x + a.w <= c.x || c.x + c.w <= a.x || a.y + a.h <= c.y || c.y + c.h <= a.y)) over++;
    }
    expect(over).toBe(0);
  });
  it("lays out a graph with a loop instead of hanging", () => {
    const g: Graph = { version: "1", nodes: [{ id: "a", type: "test.action" }, { id: "b", type: "test.action" }], wires: [{ from: { node: "a", port: "then" }, to: { node: "b", port: "run" } }, { from: { node: "b", port: "then" }, to: { node: "a", port: "run" } }] };
    expect(autoLayout(g, boxes(g, lookup, false)).size).toBe(2);
  });
  it("keeps the places a graph has, and finds room for the nodes without one", () => {
    const g = demoGraph(true);
    expect(missingPlaces(g, boxes(g, lookup, false)).size).toBe(1); // only the state node
    g.nodes.push({ id: "late", type: "slack.post" });
    const at = missingPlaces(g, boxes(g, lookup, false));
    expect([...at.keys()].sort()).toEqual(["late", "state"]);
    expect(at.get("late")!.y).toBeGreaterThan(Math.max(...g.nodes.filter((n) => n.at).map((n) => n.at!.y)));
  });
  it("lays out 500 nodes in well under a frame's worth of frames", () => {
    const g = gridGraph(500);
    expect(g.nodes.length).toBe(500);
    const t0 = performance.now();
    viewOf(g);
    expect(performance.now() - t0).toBeLessThan(250);
  });
});

describe("where wires run", () => {
  const DESK = { w: 1300, h: 800 };
  const PHONE = { w: 356, h: 780 };
  const laid = (g: Graph, room: { w: number; h: number }): View => buildView(g, lookup, autoLayout(g, boxes(g, lookup, false), room), false);
  /** The corners of a wire that goes round (not a curve): its straight runs, end to end. */
  const corners = (d: string): [number, number][] | undefined => {
    if (d.includes("C")) return undefined;
    const pts: [number, number][] = [];
    for (const m of d.matchAll(/([MLQ])([-\d.]+),([-\d.]+)(?: ([-\d.]+),([-\d.]+))?/g)) {
      if (m[1] === "Q") pts[pts.length - 1] = [Number(m[2]), Number(m[3])]; // the corner itself, not where its curve starts
      else if (m[1] === "M" || pts.length === 0 || d[m.index! - 1] !== undefined) pts.push([Number(m[2]), Number(m[3])]);
    }
    // after a corner, the next L starts where the curve ended: drop those joins, keep the corners and the two ends
    const out: [number, number][] = [];
    for (const q of pts) {
      const a = out[out.length - 1];
      if (a && a[0] !== q[0] && a[1] !== q[1]) continue; // a curve's end, off the line: the next corner follows
      out.push(q);
    }
    return out;
  };
  /** The boxes a wire's runs pass through: its own two only count past their stubs. */
  const through = (v: View): string[] => {
    const bad: string[] = [];
    for (const w of v.wires) {
      const pts = corners(w.d);
      if (!pts) continue;
      for (let i = 1; i < pts.length; i++) {
        let [ax, ay] = pts[i - 1]!;
        let [bx, by] = pts[i]!;
        // a wire leaves its pin: on a hexagon's slanted side that is inside its box, so its first run crosses the box's empty corner
        if (i === 1) ax += 3 + w.from.w - w.fromPort.dx;
        if (i === pts.length - 1) bx -= 3 + w.toPort.dx;
        for (const n of v.nodes) {
          if (Math.max(ax, bx) > n.x + 1 && Math.min(ax, bx) < n.x + n.w - 1 && Math.max(ay, by) > n.y + 1 && Math.min(ay, by) < n.y + n.h - 1) bad.push(`${w.name} through ${n.id}`);
        }
      }
    }
    return bad;
  };
  it("a wire to a neighbour is one curve; one that would slant across the canvas goes round, square, with round corners", () => {
    const v = laid(demoGraph(), DESK);
    const d = (name: string) => v.wires.find((w) => w.name === name)!.d;
    expect(d("merged.then->summary.run")).toMatch(/^M[-\d.,]+C/);
    expect(d("review.then->risky.run")).toMatch(/^M[-\d.,]+L.*Q/); // from the end of one row to the start of the next
    for (const w of v.wires.filter((w) => !w.exec)) expect(w.d, w.name).toMatch(/^M[-\d.,]+C[-\d., ]+$/); // a data wire is always one curve
    for (const w of v.wires) {
      const pts = corners(w.d);
      if (!pts) continue;
      for (let i = 1; i < pts.length; i++) expect(pts[i]![0] === pts[i - 1]![0] || pts[i]![1] === pts[i - 1]![1], `${w.name}: ${w.d}`).toBe(true);
    }
  });
  it("no wire that goes round passes through a box (a data wire is a curve, painted behind them, except on a phone): the demo wide and on a phone, every golden graph, 500 nodes", () => {
    expect(through(laid(demoGraph(), DESK))).toEqual([]);
    expect(through(laid(demoGraph(), PHONE))).toEqual([]);
    for (const name of names) {
      const g = JSON.parse(readFileSync(`${root}${name}.json`, "utf8")) as Graph;
      if (!Array.isArray(g.nodes) || !Array.isArray(g.wires)) continue;
      expect(through(laid(g, DESK)), name).toEqual([]);
      expect(through(laid(g, PHONE)), name).toEqual([]);
    }
    expect(through(laid(gridGraph(500), DESK))).toEqual([]);
  });
  it("on a phone the graph is one column, and each wire out of it has a lane of its own down the right", () => {
    const v = laid(demoGraph(), PHONE);
    const real = v.nodes.filter((n) => n.id !== "state");
    expect(new Set(real.map((n) => n.x)).size).toBe(1);
    const right = real[0]!.x + real[0]!.w;
    // the long way down, by the pin it leaves: two pins never share a line where they overlap
    const runs: { x: number; a: number; b: number; from: string }[] = [];
    for (const w of v.wires) {
      const pts = corners(w.d);
      if (!pts) continue;
      for (let i = 1; i < pts.length; i++) {
        const [a, b] = [pts[i - 1]!, pts[i]!];
        if (a[0] === b[0] && a[0] > right) runs.push({ x: a[0], a: Math.min(a[1], b[1]), b: Math.max(a[1], b[1]), from: `${w.from.id}.${w.fromPort.name}` });
      }
    }
    expect(runs.length).toBeGreaterThan(5);
    for (const p of runs) for (const q of runs) if (p !== q && p.from !== q.from && p.x === q.x) expect(p.b <= q.a + 1 || q.b <= p.a + 1, `${p.from} and ${q.from} share x=${p.x}`).toBe(true);
  });
  it("the check itself reads a path's corners and sees a wire through a box", () => {
    expect(corners("M0,0L5,0Q14,0 14,9L14,31Q14,40 23,40L60,40")).toEqual([[0, 0], [14, 0], [14, 40], [60, 40]]);
    const v = laid(demoGraph(), DESK);
    const w = v.wires.find((x) => x.name === "review.then->risky.run")!;
    const fake = { ...v, wires: [{ ...w, d: `M${w.from.x + w.from.w},${w.from.y + 40}L${w.to.x},${w.from.y + 40}L${w.to.x},${w.to.y + 40}` }] };
    expect(through(fake).length).toBeGreaterThan(0);
  });
  it("while a node is dragged only its wires find a new way", () => {
    const v = laid(demoGraph(), DESK);
    const m = moveView(v, new Map([["flag", { x: v.byId.get("flag")!.x + 40, y: v.byId.get("flag")!.y - 30 }]]));
    for (const [i, w] of m.wires.entries()) {
      if (w.from.id === "flag" || w.to.id === "flag") expect(w.d).not.toBe(v.wires[i]!.d);
      else expect(w).toBe(v.wires[i]);
    }
  });
  it("routes 500 nodes' wires in a few frames", () => {
    const g = gridGraph(500);
    const at = autoLayout(g, boxes(g, lookup, false), DESK);
    const t = performance.now();
    buildView(g, lookup, at, false);
    expect(performance.now() - t).toBeLessThan(400);
  });
});

describe("wires may land only where they make sense", () => {
  const g = demoGraph();
  const v = viewOf(g, true);
  const why = (a: End, b: End) => canConnect(v, g, a, b);
  it("execution to execution, a value to a value", () => {
    expect(why(end(v, "post", "out", "then"), end(v, "flag", "in", "run"))).toBeUndefined();
    expect(why(end(v, "post", "out", "then"), end(v, "flag", "in", "text"))).toMatch(/execution input/);
    expect(why(end(v, "summary", "out", "summary"), end(v, "post", "in", "run"))).toMatch(/can't start/);
    expect(why(end(v, "summary", "out", "summary"), end(v, "flag", "in", "text"))).toBeUndefined();
  });
  it("not a type that doesn't fit, not itself, not twice, not backwards", () => {
    expect(why(end(v, "review", "out", "risk"), end(v, "flag", "in", "text"))).toBe("number doesn't fit string");
    expect(why(end(v, "review", "out", "risk"), end(v, "risky", "in", "value"))).toBe("already wired");
    expect(why(end(v, "flag", "out", "then"), end(v, "flag", "in", "run"))).toMatch(/itself/);
    expect(why(end(v, "flag", "in", "run"), end(v, "post", "out", "then"))).toMatch(/output to an input/);
  });
  it("not into a loop, a value node, the event, or a state field that is set", () => {
    expect(why(end(v, "post", "out", "then"), end(v, "summary", "in", "run"))).toBe("that would make a loop");
    expect(why(end(v, "summary", "out", "summary"), end(v, "state", "in", "set last_notes"))).toBe("one wire sets a state field");
    expect(why(end(v, "post", "out", "then"), end(v, "state", "in", "set last_notes"))).toMatch(/action or flow/);
  });
  it("every wire it allows on the demo keeps the graph free of errors", () => {
    let tried = 0;
    for (const a of v.nodes) for (const pa of a.outs) for (const b of v.nodes) for (const pb of b.ins) {
      if (why({ node: a, port: pa }, { node: b, port: pb }) !== undefined) continue;
      tried++;
      const next = connect(g, { node: a, port: pa }, { node: b, port: pb });
      const errors = engineCheck(next, lookup).filter((p) => p.severity === "error").map((p) => p.message);
      // the one thing a single wire can break that it doesn't look for: For each bodies
      expect(errors.filter((m) => !/For each|Collect/.test(m)), `${a.id}.${pa.name} -> ${b.id}.${pb.name}`).toEqual([]);
    }
    expect(tried).toBeGreaterThan(100);
  });
  it("a + makes a new port: a, b, c", () => {
    const j: Graph = { version: "1", nodes: [{ id: "ev", type: "github.pr.merged" }, { id: "p", type: "flow.parallel" }, { id: "j", type: "flow.join" }], wires: [] };
    let jv = viewOf(j, true);
    let next = connect(j, end(jv, "p", "out", "+"), end(jv, "j", "in", "+"));
    jv = viewOf(next, true);
    next = connect(next, end(jv, "p", "out", "+"), end(jv, "j", "in", "+"));
    expect(next.wires.map((w) => `${w.from.port}>${w.to.port}`)).toEqual(["a>a", "b>b"]);
    expect(freePort(viewOf(next, true).byId.get("j")!, "in")).toBe("c");
  });
});

describe("edits and undo", () => {
  it("adds a node with a fresh id at a place", () => {
    const a = addNode(demoGraph(), "slack.post", { x: 10.4, y: 20.6 });
    expect(a.id).toBe("post_2");
    expect(a.graph.nodes.at(-1)).toEqual({ id: "post_2", type: "slack.post", at: { x: 10, y: 21 } });
    expect(newId(a.graph, "slack.post")).toBe("post_3");
    expect(newId(demoGraph(), "x.state")).toBe("node");
    expect(newId(demoGraph(), "x.9Lives-A")).toBe("lives_a");
  });
  it("removes a node with its wires, and renames one with its wires", () => {
    const g = removeNode(demoGraph(), "summary");
    expect(g.wires.some((w) => w.from.node === "summary" || w.to.node === "summary")).toBe(false);
    expect(g.wires.length).toBe(demoGraph().wires.length - 4);
    const r = renameNode(demoGraph(), "summary", "tldr")!;
    expect(r.wires.filter((w) => w.from.node === "tldr" || w.to.node === "tldr").length).toBe(4);
    expect(engineCheck(r, lookup)).toEqual(engineCheck(demoGraph(), lookup).map((p) => ({ ...p })));
    expect(renameNode(demoGraph(), "summary", "files")).toBeUndefined();
    expect(renameNode(demoGraph(), "summary", "Bad Id")).toBeUndefined();
    expect(renameNode(demoGraph(), "summary", "state")).toBeUndefined();
  });
  it("sets and clears typed values and wire settings without leaving empty fields", () => {
    let g = setValue(demoGraph(), "owner", "query", undefined);
    expect("values" in g.nodes.find((n) => n.id === "owner")!).toBe(false);
    g = setValue(g, "owner", "query", "x");
    expect(g.nodes.find((n) => n.id === "owner")!.values).toEqual({ query: "x" });
    g = patchWire(g, 8, { side: false });
    expect("side" in g.wires[8]!).toBe(false);
    g = patchWire(patchWire(g, 1, { default: 5 }), 1, { default: undefined });
    expect("default" in g.wires[1]!).toBe(false);
  });
  it("a {{ node.port }} typed into text gets a ref input and its wire, shown on the node, until it's taken out", () => {
    const ok = (g: Graph) => g.nodes.find((n) => n.id === "ok")!;
    const refWire = (g: Graph) => g.wires.filter((w) => w.to.node === "ok" && w.to.port === "merged.author");
    let g = setValue(demoGraph(), "ok", "question", "Post these notes, {{ merged.author }}?");
    expect(ok(g).refInputs).toEqual([{ name: "merged.author" }]);
    expect(refWire(g)).toEqual([{ from: { node: "merged", port: "author" }, to: { node: "ok", port: "merged.author" } }]);
    expect(viewOf(g, true).nodes.find((n) => n.id === "ok")!.ins.find((p) => p.name === "merged.author")).toMatchObject({ wired: true });
    expect(engineCheck(g, lookup).filter((p) => p.node === "ok")).toEqual(engineCheck(demoGraph(), lookup).filter((p) => p.node === "ok"));
    g = setValue(g, "ok", "question", "Post these notes?");
    expect("refInputs" in ok(g)).toBe(false);
    expect(refWire(g)).toEqual([]);
    expect(g.wires).toEqual(demoGraph().wires);
  });
  it("{{ in a text field offers only what has a value there, and every pick checks clean", () => {
    const refsOf = (g: Graph, id: string, l = lookup) => refChoices(buildView(g, l, missingPlaces(g, boxes(g, l, true)), true), id).map((c) => c.ref);
    const ok = refsOf(demoGraph(), "ok");
    for (const r of ["notes.list", "merged.author", "summary.summary", "draft.text", "state.last_notes"]) expect(ok).toContain(r);
    // downstream (post), a side branch (flag), and what's inside the For each (review, files.item) have no value at ok
    expect(ok.filter((r) => /^(post|flag|review)\.|^files\.(item|index)$/.test(r))).toEqual([]);
    for (const r of ok) {
      const g = setValue(demoGraph(), "ok", "question", `Post it? {{ ${r} }}`);
      expect(engineCheck(g, lookup).filter((p) => p.node === "ok" && p.severity === "error"), r).toEqual([]);
    }
    // inside the body: the item, and what ran before in the same pass
    expect(refsOf(demoGraph(), "risky")).toEqual(expect.arrayContaining(["review.risk", "files.item", "files.index", "summary.summary"]));
    // a record whose type lists its fields offers each
    const typed = typeLookup(demoTypes.map((t) => (t.name === "github.pr.merged" ? { ...t, outputs: t.outputs.map((o) => (o.name === "author" ? { ...o, type: "object<login:string,teams:list<string>>" } : o)) } : t)));
    expect(refsOf(demoGraph(), "ok", typed)).toEqual(expect.arrayContaining(["merged.author", "merged.author.login", "merged.author.teams"]));
    expect(typeFields("object<login:string,teams:list<string>>")).toEqual([{ name: "login", type: "string" }, { name: "teams", type: "list<string>" }]);
    expect(typeFields("object")).toEqual([]);
  });
  it("offers the keys the last run saw where a port's type names no fields, and only there", () => {
    const at = 0;
    const events = [
      { seq: 1, at, type: "step_started", step: "merged", node: "merged", input: {}, key: "k", attempt: 1 },
      { seq: 2, at, type: "step_done", step: "merged", port: "then", next: [], outputs: { title: "t", author: { login: "ada", "a.b": 1, gone: null, teams: ["x"], org: { name: "o", deep: { x: 1 } } } } },
      { seq: 3, at, type: "step_started", step: "summary", node: "summary", input: {}, key: "k2", attempt: 1 },
      { seq: 4, at, type: "step_done", step: "summary", port: "then", next: [], outputs: { blob: "sha256:00", size: 9 } },
    ] as unknown as JournalEntry[];
    const seen = seenPaths(events);
    // two levels deep; a key that can't be a path (a dot) or has no value (null) is left out; a blob isn't read
    expect([...seen.get("merged")!.get("author")!]).toEqual([["login", "string"], ["teams", "list"], ["org", "object"], ["org.name", "string"], ["org.deep", "object"]]);
    expect(seen.get("merged")!.has("title")).toBe(false);
    expect(seen.has("summary")).toBe(false);
    const view = viewOf(demoGraph(), true);
    const choices = refChoices(view, "ok", seen).filter((c) => c.ref.startsWith("merged.author"));
    expect(choices.map((c) => [c.ref, c.type, !!c.seen])).toEqual([
      ["merged.author", "object", false], ["merged.author.login", "string", true], ["merged.author.teams", "list", true],
      ["merged.author.org", "object", true], ["merged.author.org.name", "string", true], ["merged.author.org.deep", "object", true],
    ]);
    // a type that names its fields wins: the run's keys aren't added beside them
    const typed = typeLookup(demoTypes.map((t) => (t.name === "github.pr.merged" ? { ...t, outputs: t.outputs.map((o) => (o.name === "author" ? { ...o, type: "object<login:string>" } : o)) } : t)));
    const tv = buildView(demoGraph(), typed, missingPlaces(demoGraph(), boxes(demoGraph(), typed, true)), true);
    expect(refChoices(tv, "ok", seen).filter((c) => c.ref.startsWith("merged.author")).map((c) => c.ref)).toEqual(["merged.author", "merged.author.login"]);
    // and every pick still checks clean once it's in the text
    for (const c of choices) {
      const g1 = setValue(demoGraph(), "ok", "question", `{{ ${c.ref} }}`);
      expect(engineCheck(g1, (n) => demoTypes.find((t) => t.name === n)).filter((p) => p.node === "ok" && p.severity === "error")).toEqual([]);
    }
  });
  it("a port's picker: its choices on the view, narrowed by label first, and when each was last active", () => {
    const post = viewOf(demoGraph(), true).byId.get("post")!;
    const cs = post.ins.find((p) => p.name === "channel")!.choices!;
    expect(cs.map((c) => c.label)).toEqual(["releases", "reviews", "eng", "random"]);
    expect(post.ins.find((p) => p.name === "text")!.choices).toBeUndefined();
    expect(matchChoices(cs, "").length).toBe(4);
    expect(matchChoices(cs, "#releases").length).toBe(4); // the value it holds: all of them, to pick another
    expect(matchChoices(cs, "releases").length).toBe(4); // its label, as the field shows it
    expect(matchChoices(cs, "re").map((c) => c.label)).toEqual(["releases", "reviews"]);
    expect(matchChoices(cs, "41").map((c) => c.label)).toEqual(["random"]); // by detail: "410 members"
    // by label first, then label or value, then detail alone ("random" has an e only in "members")
    expect(matchChoices(cs, "e").map((c) => c.label)).toEqual(["eng", "releases", "reviews", "random"]);
    expect(matchChoices([cs[3]!, cs[0]!], "e").map((c) => c.label)).toEqual(["releases", "random"]);
    const now = 1767225600000;
    expect([0, 59_000, 5 * 60_000, 3 * 3_600_000, 50 * 3_600_000].map((d) => ago(now - d, now))).toEqual(["just now", "just now", "5 min ago", "3 h ago", "2 d ago"]);
  });
  it("a thing's port (session, space, record) is pick or wire only; a choice with a for shows under that value alone", () => {
    const cs = [{ value: "ses_1", label: "buffaflow" }];
    expect([["session", cs], ["space", cs], ["record", cs], ["string", cs], ["list<string>", cs], [undefined, cs], ["session", []], ["session", undefined]].map(([t, c]) => pickOnly(t as string, c as typeof cs))).toEqual([true, true, true, false, false, false, false, false]);
    const cols = [{ value: "tasks", label: "Tasks", for: { port: "space", value: "sp_1" } }, { value: "notes", label: "Notes", for: { port: "space", value: "sp_2" } }, { value: "any", label: "Any" }];
    expect(choicesFor(cols, { space: "sp_1" }).map((c) => c.value)).toEqual(["tasks", "any"]);
    expect(choicesFor(cols, {}).map((c) => c.value)).toEqual(["any"]);
    expect(choicesFor(undefined, {})).toEqual([]);
    expect(marked("merged.author", "AUTH")).toEqual(["merged.", "auth", "or"]);
    expect(marked("eng", "x")).toEqual(["eng", "", ""]);
    expect(marked("eng", "")).toEqual(["eng", "", ""]);
  });
  it("finds the {{ being typed, narrows by it, and puts the pick in with its }}", () => {
    expect(openRef("Hi {{ mer", 9)).toEqual({ start: 3, query: "mer" });
    expect(openRef("{{", 2)).toEqual({ start: 0, query: "" });
    expect(openRef("Hi {{ a.b }} x", 14)).toBeUndefined();
    const cs = ["merged.author", "summary.summary", "notes.list"].map((ref): RefChoice => ({ ref, type: undefined, from: "" }));
    expect(matchRefs(cs, "sum").map((c) => c.ref)).toEqual(["summary.summary"]);
    expect(matchRefs(cs, "no").map((c) => c.ref)).toEqual(["notes.list"]);
    expect(matchRefs(cs, "t").map((c) => c.ref)).toEqual(["merged.author", "notes.list"]);
    expect(insertRef("Hi {{ mer", 9, 3, "merged.author")).toEqual({ text: "Hi {{ merged.author }}", caret: 22 });
    expect(insertRef("Hi {{ mer}} there", 9, 3, "merged.author")).toEqual({ text: "Hi {{ merged.author }} there", caret: 22 });
  });
  it("in an object or list value, a ref goes in a value at any depth, as a string where a value goes, never in a key", () => {
    const at = (t: string) => jsonSpot(t, t.indexOf("{{"));
    // text that isn't an object or list is plain text
    expect(at("Hi {{")).toBeUndefined();
    expect(at("{{")).toBeUndefined();
    // where a value goes, inside a string value, in a key
    expect(at('{"a": {{')).toEqual({ at: "value", close: "}" });
    expect(at('{"a": "x {{')).toEqual({ at: "string", close: '"}' });
    expect(at('{"{{')).toEqual({ at: "key", close: '"}' });
    expect(at('{"a": 1, {{')).toEqual({ at: "key", close: "}" });
    expect(at("[1, {{")).toEqual({ at: "value", close: "]" });
    expect(at('{"a": {"b": [{"c": {{')).toEqual({ at: "value", close: "}]}}" });
    // a quote or bracket inside a string doesn't count; an escaped quote doesn't end it
    expect(at('{"a": "] \\" {", "b": {{')).toEqual({ at: "value", close: "}" });
    // after a whole nested value, the next key
    expect(at('{"a": {"b": 1}, {{')).toEqual({ at: "key", close: "}" });

    const put = (t: string) => insertRef(t, t.length, t.indexOf("{{"), "owner.record", jsonSpot(t, t.indexOf("{{")));
    expect(put('{"who": {{own')).toEqual({ text: '{"who": "{{ owner.record }}"}', caret: 28 });
    expect(put('{"who": "Hi {{own')).toEqual({ text: '{"who": "Hi {{ owner.record }}"}', caret: 30 });
    expect(put('{"a": {"b": [{{own')).toEqual({ text: '{"a": {"b": ["{{ owner.record }}"]}}', caret: 33 });
    for (const t of ['{"who": {{own', '{"who": "Hi {{own', '{"a": {"b": [{{own']) expect(() => JSON.parse(put(t).text)).not.toThrow();
    // something after the caret: nothing is closed
    expect(insertRef('{"who": {{own, "x": 1}', 13, 8, "owner.record", jsonSpot('{"who": {{own, "x": 1}', 8)).text).toBe('{"who": "{{ owner.record }}", "x": 1}');
  });
  it("reads a typed value as JSON when it is, else as text, and shows it back the same", () => {
    expect(["5", "true", "[1]", '{"a":1}', "hello", '"5"', ""].map((t) => parseValue(t))).toEqual([5, true, [1], { a: 1 }, "hello", "5", undefined]);
    expect(parseValue("5", "string")).toBe("5");
    for (const v of [5, true, [1], { a: 1 }, "hello", "5", "null"]) expect(parseValue(showValue(v))).toEqual(v);
    expect(showValue("5", "string")).toBe("5");
  });
  it("undoes and redoes, and a move that goes nowhere isn't a step", () => {
    const g0 = demoGraph(true);
    let h = startHistory(g0);
    h = commit(h, moveNodes(h.now, new Map([["post", { x: 1, y: 2 }]])));
    h = commit(h, removeNode(h.now, "flag"));
    expect(h.past.length).toBe(2);
    h = commit(h, moveNodes(h.now, new Map([["post", { x: 1, y: 2 }], ["state", { x: 0, y: 0 }]])));
    expect(h.past.length).toBe(2);
    h = undo(h);
    expect(h.now.nodes.some((n) => n.id === "flag")).toBe(true);
    h = undo(undo(h));
    expect(h.now).toBe(g0);
    h = redo(redo(redo(h)));
    expect(h.now.nodes.some((n) => n.id === "flag")).toBe(false);
    h = commit(undo(h), addNode(undo(h).now, "flow.join", { x: 0, y: 0 }).graph);
    expect(h.future).toEqual([]);
  });
});
