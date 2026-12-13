// The graph canvas: one component for looking at a graph (view), changing it (edit) and watching a run on it (run).
// A shape per kind of node (trigger pill, action card, flow hexagon, data pill), each an icon and a title; run-order
// wires thick and ink, data wires thinner and blue (graph.css).
// Panning and zooming only change one transform, written straight to the DOM: nothing is rendered again, which is
// what keeps 500 nodes at 60 frames a second (scripts/graph-bench.ts measures it).
import { FLOW_NODE_TYPES, syncRefInputs, type Graph, type GraphProblem, type NodeTypeInfo, type StepView } from "@buffaflow/core";
import { lazy, memo, Suspense } from "preact/compat";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { stateClass } from "../model.ts";
import { useGraphCheck, type CheckGraph } from "./check.ts";
import { addNode, canConnect, commit, connect, moveNodes, redo, removeNode, removeWire, startHistory, undo, type End, type History, type Seen } from "./edit.ts";
import { missingPlaces, type Room } from "./layout.ts";
import { boxes, buildView, CARD_CHROME, FLOW_CHROME, FX_ROOM, HEX, hasState, moveView, NODE_W, pillText, portTitle, shortType, STATE, textWidth, TITLE_PX, typeClass, typeLookup, typeTitle, wirePath, type Point, type View, type VNode, type VPort, type VWire } from "./model.ts";
import { EffectMark } from "./effect.tsx";
import { NodeMark } from "./marks.tsx";
import type { Selected } from "./panel.tsx";

// The inspector is edit mode's: a run's graph never opens it, so it is its own chunk.
const Inspector = lazy(() => import("./panel.tsx").then((m) => ({ default: m.Inspector })));

export type GraphMode = "view" | "edit" | "run";

/** The drag data type of a node type dragged onto the canvas in edit mode: its value is the type's name. */
export const NODE_TYPE_DRAG = "application/x-buffaflow-node-type";

export interface GraphCanvasProps {
  graph: Graph;
  /** The host's node types (LibraryService's ListAllNodeTypes). The flow types are built in. */
  types: NodeTypeInfo[];
  /** Default "view". View and run never change the graph. */
  mode?: GraphMode;
  /** Run mode: node id -> status. A For each's node takes the worst of its iterations. */
  states?: Record<string, StepView["status"]>;
  selected?: string;
  /** undefined: the background was clicked. */
  onSelect?: (node: string | undefined) => void;
  /** A phone looks and doesn't edit: "edit" falls back to "view". */
  phone?: boolean;
  /** Edit mode: every change, positions too. */
  onChange?: (graph: Graph) => void;
  /** Edit mode: the Save button and ⌘S. Rejecting shows the error and keeps the changes unsaved. */
  onSave?: (graph: Graph) => Promise<GraphProblem[] | void>;
  /** Edit mode: the graph was never saved (a new workflow), so Save is on before any change. */
  unsaved?: boolean;
  /**
   * A phone given "edit": the height the canvas needs to show the whole graph when it opened it whole (as wide as
   * the box lets it be), so the box around it can be that tall and no taller. undefined when it opened readable.
   */
  onWhole?: (height: number | undefined) => void;
  /** Edit mode: what the workflow's last run gave (seenPaths), so a {{ ref can offer keys its types don't name. */
  seen?: Seen;
  /** Edit mode: the engine's check of the graph (CheckGraph). Unset: no problems are shown. */
  check?: CheckGraph;
  /** Edit mode: each answer of `check`. */
  onProblems?: (problems: GraphProblem[]) => void;
}

const EMPTY: View = { nodes: [], byId: new Map(), wires: [], bounds: { x: 0, y: 0, w: 0, h: 0 } };
/** Port labels are 11.5 px at 100%: the canvas never opens a graph smaller than this, it starts at the start. */
const READABLE_K = 0.96;
const MIN_K = 0.08;
const MAX_K = 2.5;
const GRID = 20;
const SNAP_PX = 26;
/** The grid's layer is this much bigger than the canvas each way: more than its largest cell. */
const GRID_PAD = 64;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const portKey = (p: VPort) => `${p.side}|${p.add ? "+add" : p.name}`;

interface NodeProblems {
  errors: number;
  warnings: number;
  text: string;
  ports: Map<string, GraphProblem["severity"]>;
}

type Gesture =
  | { kind: "pan"; sx: number; sy: number; ox: number; oy: number; moved: boolean; tap?: string | undefined }
  | { kind: "node"; id: string; sx: number; sy: number; ox: number; oy: number; moved: boolean; at: Point }
  | { kind: "link"; from: End; cands: { end: End; x: number; y: number; ok: boolean }[]; snap: End | undefined }
  | { kind: "pinch"; d: number; k: number }
  | { kind: "mini" };

interface Link {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  exec: boolean;
  type: string | undefined;
  from: string; // "<node>|<port key>"
  snap: string | undefined;
}

export function GraphCanvas(p: GraphCanvasProps) {
  const mode: GraphMode = p.phone && p.mode === "edit" ? "view" : (p.mode ?? "view");
  const edit = mode === "edit";
  const lookup = useMemo(() => typeLookup(p.types), [p.types]);

  // ---- the graph: the prop, and in edit mode its undo history. Nodes without a place get one once the canvas
  // knows its size (below), written into the graph so that what is saved is what was seen. ----
  const [room, setRoom] = useState<Room | null>(null);
  const [hist, setHist] = useState<History>(() => startHistory(p.graph));
  const [savedGraph, setSavedGraph] = useState<Graph | null>(p.unsaved ? null : hist.now);
  const histRef = useRef(hist);
  histRef.current = hist;
  const ours = useRef<Graph>(p.graph); // the prop we last saw, or the change we last sent up
  const goHome = useRef(true); // show the graph from its start, once it has places
  const placed = useRef<Graph | null>(null);
  useEffect(() => {
    if (p.graph === ours.current) return;
    ours.current = p.graph;
    setHist(startHistory(p.graph));
    setSavedGraph(p.graph);
    moved.current = false;
    goHome.current = true;
  }, [p.graph]);
  const graph = hist.now;

  const [sel, setSel] = useState<Selected>(p.selected ? { node: p.selected } : {});
  // the node under the pointer: its data wires come forward, as the selected node's do
  const [hot, setHot] = useState<string>();
  const selRef = useRef(sel);
  selRef.current = sel;
  useEffect(() => {
    if (p.selected !== selRef.current.node) setSel(p.selected ? { node: p.selected } : {});
  }, [p.selected]);
  const select = (s: Selected) => {
    if (s.node !== selRef.current.node) p.onSelect?.(s.node);
    setSel(s);
  };

  const setGraph = (h: History, s?: Selected) => {
    if (h === histRef.current) return;
    histRef.current = h;
    ours.current = h.now;
    setHist(h);
    if (s) select(s);
    p.onChange?.(h.now);
  };
  const change = (g: Graph, s?: Selected) => setGraph(commit(histRef.current, g), s);

  // ---- the picture ----
  const [statePos, setStatePos] = useState<Point | undefined>();
  const [dragAt, setDragAt] = useState<Map<string, Point> | null>(null);
  useLayoutEffect(() => {
    if (!room) return;
    const g = hist.now;
    const next = moveNodes(g, missingPlaces(g, boxes(g, lookup, edit), room));
    if (next === g) return void (placed.current = g);
    const h = { ...histRef.current, now: next };
    histRef.current = h;
    setHist(h);
    if (savedGraph === g) setSavedGraph(next);
  }, [room, hist.now, lookup, edit]);
  const at = useMemo(() => {
    const m = hasState(graph) ? missingPlaces(graph, boxes(graph, lookup, edit)) : new Map<string, Point>();
    for (const k of [...m.keys()]) if (k !== STATE) m.delete(k);
    if (statePos) m.set(STATE, statePos);
    return m;
  }, [graph, lookup, edit, statePos]);
  const still = useMemo(() => buildView(graph, lookup, at, edit), [graph, lookup, at, edit]);
  const ready = room !== null && graph.nodes.every((n) => n?.at || typeof n?.id !== "string");
  const view = useMemo(() => (!ready ? EMPTY : dragAt ? moveView(still, dragAt) : still), [still, dragAt, ready]);
  const viewRef = useRef(view);
  viewRef.current = view;

  /** Edit mode's side panel is open: something that is still in the graph is selected. */
  const side = edit && (sel.node !== undefined || sel.wire !== undefined) && (sel.wire !== undefined ? still.wires.some((w) => w.index === sel.wire) : still.byId.has(sel.node!));

  const checked = useGraphCheck(graph, edit ? p.check : undefined);
  const problems = checked.problems;
  useEffect(() => p.onProblems?.(problems), [problems]);
  const { byNode, byWire } = useMemo(() => {
    const byNode = new Map<string, NodeProblems>();
    const byWire = new Map<string, GraphProblem["severity"]>();
    for (const pr of problems) {
      if (pr.wire && (pr.severity === "error" || !byWire.has(pr.wire))) byWire.set(pr.wire, pr.severity);
      if (!pr.node) continue;
      let n = byNode.get(pr.node);
      if (!n) byNode.set(pr.node, (n = { errors: 0, warnings: 0, text: "", ports: new Map() }));
      if (pr.severity === "error") n.errors++;
      else n.warnings++;
      n.text += (n.text ? "\n" : "") + pr.message;
      if (pr.port && (pr.severity === "error" || !n.ports.has(pr.port))) n.ports.set(pr.port, pr.severity);
    }
    return { byNode, byWire };
  }, [problems]);
  const errorCount = problems.filter((x) => x.severity === "error").length;

  // ---- the transform: kept out of render ----
  const root = useRef<HTMLDivElement>(null);
  const world = useRef<HTMLDivElement>(null);
  const pct = useRef<HTMLSpanElement>(null);
  const mini = useRef<HTMLCanvasElement>(null);
  const miniV = useRef<HTMLDivElement>(null);
  const miniMap = useRef({ s: 1, ox: 0, oy: 0 });
  const miniBox = useRef({ l: 0, t: 0, r: 0, b: 0 }); // where the map sits in the canvas
  const mapBtn = useRef<HTMLButtonElement>(null);
  /** The map button's answer, once it has been pressed. Until then: closed on a phone, and on a desktop open unless it would cover a node. */
  const [mapAsk, setMapAsk] = useState<boolean | undefined>();
  const mapRef = useRef(mapAsk);
  mapRef.current = mapAsk;
  const phoneRef = useRef(p.phone);
  phoneRef.current = p.phone;
  const tf = useRef({ x: 0, y: 0, k: 1 });
  const grid = useRef<HTMLDivElement>(null);
  const scaled = useRef<HTMLDivElement>(null);
  const wrote = useRef({ k: 0, g: 0, pct: "", mini: "" }); // what paint() last wrote, so it writes only what changed
  const moved = useRef(false); // has the person panned or zoomed: then a resize leaves the view alone
  const settle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const paint = useCallback(() => {
    const t = tf.current;
    const el = root.current;
    if (!el || !world.current || !scaled.current) return;
    // A pan must change the world's place and nothing else, or Chromium paints every node again and sorts them all
    // into layers again: 19 ms a frame with 500 nodes in view (scripts/graph-trace.ts shows it).
    // - The zoom is on a box inside the world. On the world itself, Chromium measures how far the view has moved
    //   in the graph's own pixels: zoomed out to 11%, a 55 px pan counts as 500, "far enough" to paint again.
    // - The grid is a layer of its own that slides by one cell, and the rest is written only when it changes.
    const w = wrote.current;
    world.current.style.transform = `translate3d(${t.x}px,${t.y}px,0)`;
    if (t.k !== w.k) scaled.current.style.transform = `scale(${(w.k = t.k)})`;
    const g = GRID * t.k * (t.k < 0.5 ? 4 : 1);
    if (grid.current) {
      if (g !== w.g) grid.current.style.backgroundSize = `${(w.g = g)}px ${g}px`;
      const mod = (v: number) => (((v + GRID_PAD) % g) + g) % g;
      grid.current.style.transform = `translate3d(${mod(t.x)}px,${mod(t.y)}px,0)`;
    }
    const zoom = `${Math.round(t.k * 100)}%`;
    if (pct.current && zoom !== w.pct) pct.current.textContent = w.pct = zoom;
    // the map is for finding your way: with the whole graph in view it only covers nodes
    const b = viewRef.current.bounds;
    const allIn = b.x * t.k + t.x >= 0 && b.y * t.k + t.y >= 0 && (b.x + b.w) * t.k + t.x <= el.clientWidth && (b.y + b.h) * t.k + t.y <= el.clientHeight;
    if (allIn !== el.classList.contains("all-in")) el.classList.toggle("all-in", allIn);
    // and over a node it is in the way: there it waits behind the Map button
    const mb = miniBox.current;
    let covers = false;
    if (!allIn && mapRef.current === undefined)
      for (const n of viewRef.current.nodes) {
        const x = n.x * t.k + t.x;
        const y = n.y * t.k + t.y;
        if (x < mb.r && y < mb.b && x + n.w * t.k > mb.l && y + n.h * t.k > mb.t) {
          covers = true;
          break;
        }
      }
    // and over a wire too: a map sitting on a run's wires hides where they go
    if (!allIn && mapRef.current === undefined && !covers) {
      const box = { l: (mb.l - t.x) / t.k, t: (mb.t - t.y) / t.k, r: (mb.r - t.x) / t.k, b: (mb.b - t.y) / t.k };
      covers = wiresUnder(viewRef.current, box);
    }
    if (covers !== el.classList.contains("covers")) el.classList.toggle("covers", covers);
    const open = mapRef.current ?? (!phoneRef.current && !covers);
    if (mapBtn.current && mapBtn.current.getAttribute("aria-pressed") !== String(open)) mapBtn.current.setAttribute("aria-pressed", String(open));
    // where the view is on the map: only while the map shows
    const v = miniV.current;
    if (v && open && !allIn) {
      const m = miniMap.current;
      v.style.transform = `translate(${(-t.x / t.k - m.ox) * m.s}px,${(-t.y / t.k - m.oy) * m.s}px)`;
      const size = `${(el.clientWidth / t.k) * m.s}px|${(el.clientHeight / t.k) * m.s}px`;
      if (size !== w.mini) [v.style.width, v.style.height] = (w.mini = size).split("|") as [string, string];
    }
  }, []);
  /**
   * A layer of its own while it moves (no repaint per frame), given back after, so text is sharp at any zoom.
   */
  const moving = useCallback(() => {
    const el = root.current;
    if (!el) return;
    el.classList.add("moving");
    clearTimeout(settle.current);
    settle.current = setTimeout(() => el.classList.remove("moving"), 180);
  }, []);
  const zoomAt = useCallback((px: number, py: number, k: number) => {
    const t = tf.current;
    const nk = clamp(k, MIN_K, MAX_K);
    t.x = px - ((px - t.x) * nk) / t.k;
    t.y = py - ((py - t.y) * nk) / t.k;
    t.k = nk;
    moved.current = true;
    moving();
    paint();
  }, []);
  const padOf = (el: HTMLElement) => (el.clientWidth < 600 ? 24 : 64);
  const widthOf = (el: HTMLElement) => Math.max(el.clientWidth - (el.classList.contains("has-side") ? 320 : 0), 120);
  /** Nodes keep clear of the toolbar (edit) and of the strip the zoom buttons and legend sit in. */
  const topOf = (el: HTMLElement) => (el.classList.contains("edit") ? 48 : 0);
  const heightOf = (el: HTMLElement) => Math.max(el.clientHeight - topOf(el) - (el.clientWidth < 600 ? 64 : 52), 120);
  /** Above and below, where the wires that go round a row run. */
  const PAD_Y = 30;
  /** The whole graph in view, however small that makes it: the Fit button and F. */
  /** A phone that was given "edit" can only look: the graph opens whole, and is whole again when the phone is turned. */
  const wholeRef = useRef(false);
  wholeRef.current = !!p.phone && p.mode === "edit";
  const lastW = useRef(0);
  const onWhole = useRef(p.onWhole);
  onWhole.current = p.onWhole;
  const fit = useCallback(() => {
    const el = root.current;
    if (!el || !el.clientWidth) return;
    const b = viewRef.current.bounds;
    const w = widthOf(el);
    const h = heightOf(el);
    const pad = padOf(el);
    const k = clamp(Math.min((w - pad * 2) / Math.max(b.w, 1), (h - PAD_Y * 2) / Math.max(b.h, 1)), MIN_K, 1.15);
    tf.current = { k, x: (w - b.w * k) / 2 - b.x * k, y: topOf(el) + (h - b.h * k) / 2 - b.y * k };
    paint();
  }, []);
  /**
   * How a graph opens: as big as fits, but never so small that port labels can't be read. A graph that doesn't
   * fit at that size fills the width (or the height) if it can, starts at its start (the event node in view),
   * and is panned, not shrunk.
   */
  const home = useCallback(() => {
    const el = root.current;
    if (!el || !el.clientWidth) return;
    const v = viewRef.current;
    const b = v.bounds;
    const w = widthOf(el);
    const h = heightOf(el);
    // a phone's look at a workflow placed on a wider screen: readable, its steps would be cut at the side with
    // nothing to say so, so it opens whole, as the Fit button gives it. One laid out for this screen (a single
    // column) fits the width and opens readable at its start, as below.
    if (wholeRef.current && b.w * READABLE_K > w - 48 + 0.5) {
      // what the graph takes at the size its width allows, with the strips heightOf leaves clear: the box follows
      const kw = clamp((w - padOf(el) * 2) / Math.max(b.w, 1), MIN_K, 1.15);
      onWhole.current?.(Math.ceil(b.h * kw + PAD_Y * 2 + topOf(el) + (el.clientWidth < 600 ? 64 : 52)) + 2);
      return fit();
    }
    if (wholeRef.current) onWhole.current?.(undefined);
    // the margin gives way before the size does: a graph that fits readable within a narrow margin (the side panel
    // open beside three columns) is shown whole, not panned with a column under the panel
    const pad = b.w * READABLE_K <= w - 48 ? Math.min(padOf(el), Math.max(24, (w - b.w * READABLE_K) / 2)) : padOf(el);
    const cap = el.clientWidth < 600 ? 1 : 1.15; // a phone's one column at 100%: two nodes or more on the screen
    const kw = (w - pad * 2) / Math.max(b.w, 1);
    const kh = (h - PAD_Y * 2) / Math.max(b.h, 1);
    let k = Math.min(kw, kh, cap);
    if (k < READABLE_K) {
      // it will be panned. One long way only (a phone's single column): fill the other way. Else just readable.
      const long = 1.5;
      k = kw >= READABLE_K && kh < READABLE_K / long ? Math.min(kw, cap) : kh >= READABLE_K && kw < READABLE_K / long ? Math.min(kh, cap) : READABLE_K;
    }
    const first = v.nodes.find((n) => n.kind === "event") ?? v.nodes[0];
    const along = (size: number, room: number, lo: number, at: number, pad: number) => {
      if (size * k <= room - pad * 2 + 0.5) return (room - size * k) / 2 - lo * k; // fits: centred
      // doesn't: the start in view, a third of the way in, without showing empty space before the graph
      return clamp(room / 3 - at * k, room - pad - (lo + size) * k, pad - lo * k);
    };
    // a phone's box is short: a graph taller than it starts with its first step's top under the usual pad, so the
    // step's title says what is being looked at (a third of the way in, a tall first step's title is above the box)
    const tall = b.h * k > h - PAD_Y * 2 + 0.5;
    const y = phoneRef.current && first && tall ? PAD_Y - first.y * k : along(b.h, h, b.y, first ? first.y + first.h / 2 : 0, PAD_Y);
    tf.current = { k, x: along(b.w, w, b.x, first ? first.x + first.w / 2 : 0, pad), y: topOf(el) + y };
    paint();
  }, []);
  /** A node in the middle of what can be seen: left of the side panel, below the toolbar, above the zoom strip. */
  const centre = (n: VNode) => {
    const el = root.current!;
    const t = tf.current;
    // in edit mode a centred node is being picked, so the side panel is open or about to be
    t.x = (edit ? Math.max(el.clientWidth - 320, 120) : widthOf(el)) / 2 - (n.x + n.w / 2) * t.k;
    t.y = topOf(el) + heightOf(el) / 2 - (n.y + n.h / 2) * t.k;
    moved.current = true;
    paint();
  };
  /** The least pan that brings a node out from under the side panel (or off the left edge). */
  const reveal = (n: VNode) => {
    const el = root.current!;
    const t = tf.current;
    const w = widthOf(el);
    const l = n.x * t.k + t.x;
    const r = (n.x + n.w) * t.k + t.x;
    const dx = r > w - 16 ? Math.max(w - 16 - r, 16 - l) : l < 16 ? 16 - l : 0;
    if (!dx) return;
    t.x += dx;
    paint();
  };
  const toWorld = (cx: number, cy: number): Point => {
    const r = root.current!.getBoundingClientRect();
    const t = tf.current;
    return { x: (cx - r.left - t.x) / t.k, y: (cy - r.top - t.y) / t.k };
  };

  const placeMini = () => {
    const m = mini.current?.parentElement;
    if (m) miniBox.current = { l: m.offsetLeft, t: m.offsetTop, r: m.offsetLeft + m.offsetWidth, b: m.offsetTop + m.offsetHeight };
  };
  // the size it has: for the first layout, and to keep the graph in view until the person moves it
  useLayoutEffect(() => {
    const el = root.current!;
    const measure = () => {
      if (!el.clientWidth || !el.clientHeight) return;
      placeMini();
      const pad = padOf(el);
      setRoom((r) => r ?? { w: (widthOf(el) - pad * 2) / READABLE_K, h: (heightOf(el) - PAD_Y * 2) / READABLE_K });
      // a turned phone (its width changes) shows the whole graph again, wherever it had been moved to
      if (wholeRef.current && lastW.current && lastW.current !== el.clientWidth) moved.current = false;
      lastW.current = el.clientWidth;
      if (moved.current) paint();
      else home();
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (goHome.current && ready && placed.current === graph) {
      goHome.current = false;
      home();
    }
  });
  useLayoutEffect(() => {
    if (!ready) return;
    if (!moved.current) home();
    const n = side && sel.node !== undefined ? viewRef.current.byId.get(sel.node) : undefined;
    if (n) reveal(n);
  }, [side, sel.node]);

  // the minimap: every node as a dot of its colour
  const miniSig = useRef<unknown[]>([]);
  useLayoutEffect(() => {
    const c = mini.current;
    const el = root.current;
    if (!c || !el) return;
    placeMini();
    const theme = (el.closest("[data-theme]") as HTMLElement | null)?.dataset.theme;
    const sig = [view, p.states, theme, c.clientWidth];
    if (sig.every((v, i) => v === miniSig.current[i])) return paint();
    miniSig.current = sig;
    const dpr = Math.min(globalThis.devicePixelRatio || 1, 2);
    const W = c.clientWidth;
    const H = c.clientHeight;
    c.width = W * dpr;
    c.height = H * dpr;
    const b = view.bounds;
    const s = Math.min((W - 12) / Math.max(b.w, 1), (H - 12) / Math.max(b.h, 1), 0.25);
    const m = (miniMap.current = { s, ox: b.x - (W / s - b.w) / 2, oy: b.y - (H / s - b.h) / 2 });
    const ctx = c.getContext("2d");
    if (!ctx) return;
    const css = getComputedStyle(el);
    const colour = (name: string) => css.getPropertyValue(name).trim() || "#888";
    const fill: Record<string, string> = { "s-done": colour("--ok"), "s-failed": colour("--bad"), "s-waiting": colour("--warn"), "s-running": colour("--brand"), "s-idle": colour("--idle") };
    const plain = colour("--border-strong");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    for (const n of view.nodes) {
      const st = mode === "run" ? p.states?.[n.id] : undefined;
      ctx.fillStyle = mode === "run" ? fill[stateClass(st ?? "not_run")]! : byNode.get(n.id)?.errors ? fill["s-failed"]! : n.id === sel.node ? fill["s-running"]! : plain;
      ctx.fillRect((n.x - m.ox) * s, (n.y - m.oy) * s, Math.max(n.w * s, 2), Math.max(n.h * s, 2));
    }
    paint();
  });

  // ---- pointer: pan, pinch, drag a node, drag a wire ----
  const gesture = useRef<Gesture | null>(null);
  const pointers = useRef(new Map<number, Point>());
  const [link, setLink] = useState<Link | null>(null);
  const [can, setCan] = useState<Set<string> | null>(null);
  const raf = useRef(0);
  const frame = (fn: () => void) => {
    cancelAnimationFrame(raf.current);
    raf.current = requestAnimationFrame(fn);
  };

  const onDown = (e: PointerEvent) => {
    const t = e.target as Element;
    if (t.closest(".gc-bar,.gc-zoom,.gc-pop,.gc-side,.gc-legend")) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const el = root.current!;
    el.focus({ preventScroll: true });
    setPop(null);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    el.setPointerCapture(e.pointerId);
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()] as [Point, Point];
      gesture.current = { kind: "pinch", d: Math.hypot(a.x - b.x, a.y - b.y), k: tf.current.k };
      setDragAt(null);
      setLink(null);
      setCan(null);
      return;
    }
    if (t.closest(".gc-mini")) {
      gesture.current = { kind: "mini" };
      miniTo(e.clientX, e.clientY);
      return;
    }
    const v = viewRef.current;
    const nodeEl = t.closest("[data-node]") as HTMLElement | null;
    const node = nodeEl ? v.byId.get(nodeEl.dataset.node!) : undefined;
    const portEl = edit ? (t.closest("[data-port]") as HTMLElement | null) : null;
    const wireEl = t.closest("[data-wire]") as HTMLElement | null;
    if (node && portEl) {
      const port = [...node.ins, ...node.outs].find((q) => portKey(q) === portEl.dataset.port);
      if (port) return startLink({ node, port });
    }
    if (node && edit) {
      select({ node: node.id });
      gesture.current = { kind: "node", id: node.id, sx: e.clientX, sy: e.clientY, ox: node.x, oy: node.y, moved: false, at: { x: node.x, y: node.y } };
      return;
    }
    if (wireEl && edit) {
      select({ wire: Number(wireEl.dataset.wire) });
      gesture.current = null;
      return;
    }
    // looking, not editing: a drag pans from anywhere, nodes included (on a phone they fill the screen); a tap picks
    gesture.current = { kind: "pan", sx: e.clientX, sy: e.clientY, ox: tf.current.x, oy: tf.current.y, moved: false, tap: node?.id };
  };

  const startLink = (from: End) => {
    const v = viewRef.current;
    const g = histRef.current.now;
    const out = from.port.side === "out";
    // every port on the other side, and whether the wire may land there: the nearest one decides, so a wire
    // let go on a port it can't take never slips to the port beside it
    const cands: { end: End; x: number; y: number; ok: boolean }[] = [];
    const keys = new Set<string>();
    for (const node of v.nodes) {
      for (const port of out ? node.ins : node.outs) {
        const end = { node, port };
        const ok = canConnect(v, g, out ? from : end, out ? end : from) === undefined;
        cands.push({ end, x: node.x + port.dx, y: node.y + port.dy, ok });
        if (ok) keys.add(`${node.id}|${portKey(port)}`);
      }
    }
    gesture.current = { kind: "link", from, cands, snap: undefined };
    setCan(keys);
    const x = from.node.x + from.port.dx;
    const y = from.node.y + from.port.dy;
    setLink({ x1: x, y1: y, x2: x, y2: y, exec: from.port.exec, type: from.port.type, from: `${from.node.id}|${portKey(from.port)}`, snap: undefined });
  };

  const miniTo = (cx: number, cy: number) => {
    const r = mini.current!.getBoundingClientRect();
    const m = miniMap.current;
    const el = root.current!;
    const t = tf.current;
    t.x = el.clientWidth / 2 - ((cx - r.left) / m.s + m.ox) * t.k;
    t.y = el.clientHeight / 2 - ((cy - r.top) / m.s + m.oy) * t.k;
    moved.current = true;
    moving();
    paint();
  };

  const onMove = (e: PointerEvent) => {
    const g = gesture.current;
    if (!pointers.current.has(e.pointerId) || !g) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (g.kind === "pinch") {
      const [a, b] = [...pointers.current.values()] as [Point, Point];
      if (!b) return;
      const r = root.current!.getBoundingClientRect();
      zoomAt((a.x + b.x) / 2 - r.left, (a.y + b.y) / 2 - r.top, (g.k * Math.hypot(a.x - b.x, a.y - b.y)) / Math.max(g.d, 1));
    } else if (g.kind === "mini") miniTo(e.clientX, e.clientY);
    else if (g.kind === "pan") {
      if (!g.moved && Math.hypot(e.clientX - g.sx, e.clientY - g.sy) < 3) return;
      if (!g.moved) root.current!.classList.add("panning");
      g.moved = moved.current = true;
      tf.current.x = g.ox + e.clientX - g.sx;
      tf.current.y = g.oy + e.clientY - g.sy;
      moving();
      paint();
    } else if (g.kind === "node") {
      if (!g.moved && Math.hypot(e.clientX - g.sx, e.clientY - g.sy) < 3) return;
      // every wire is redrawn while a node moves: past a few hundred, smooth dashes cost more than a frame, so they are drawn plain until it lands
      if (!g.moved && view.wires.length > 200) root.current!.classList.add("dragging");
      g.moved = true;
      g.at = { x: Math.round(g.ox + (e.clientX - g.sx) / tf.current.k), y: Math.round(g.oy + (e.clientY - g.sy) / tf.current.k) };
      frame(() => setDragAt(new Map([[g.id, g.at]])));
    } else {
      const w = toWorld(e.clientX, e.clientY);
      const reach = SNAP_PX / tf.current.k;
      let best: (typeof g.cands)[number] | undefined;
      let bestD = reach;
      for (const c of g.cands) {
        const d = Math.hypot(c.x - w.x, c.y - w.y);
        if (d < bestD) (bestD = d), (best = c);
      }
      if (best && !best.ok) best = undefined;
      else if (!best) {
        // anywhere else on a node that has one place for it will do
        const over = viewRef.current.nodes.find((n) => w.x >= n.x && w.x <= n.x + n.w && w.y >= n.y && w.y <= n.y + n.h);
        const on = over ? g.cands.filter((c) => c.ok && c.end.node.id === over.id) : [];
        if (on.length === 1) best = on[0];
      }
      g.snap = best?.end;
      const x = best ? best.x : w.x;
      const y = best ? best.y : w.y;
      const snap = best ? `${best.end.node.id}|${portKey(best.end.port)}` : undefined;
      frame(() => setLink((l) => (l ? { ...l, x2: x, y2: y, snap } : l)));
    }
  };

  const onUp = (e: PointerEvent) => {
    if (!pointers.current.delete(e.pointerId)) return;
    const g = gesture.current;
    if (g?.kind === "pinch") {
      if (pointers.current.size === 0) gesture.current = null;
      return;
    }
    gesture.current = null;
    cancelAnimationFrame(raf.current);
    root.current!.classList.remove("panning", "dragging");
    if (!g) return;
    if (g.kind === "pan" && !g.moved && e.type === "pointerup") select(g.tap ? { node: g.tap } : {});
    else if (g.kind === "node") {
      setDragAt(null);
      if (!g.moved || e.type !== "pointerup") return;
      if (g.id === STATE) setStatePos(g.at);
      else change(moveNodes(histRef.current.now, new Map([[g.id, g.at]])));
    } else if (g.kind === "link") {
      setLink(null);
      setCan(null);
      if (!g.snap || e.type !== "pointerup") return;
      const out = g.from.port.side === "out";
      const next = connect(histRef.current.now, out ? g.from : g.snap, out ? g.snap : g.from);
      change(next, { wire: next.wires.length - 1 });
    }
  };

  // wheel: two fingers pan, pinch or ⌘-wheel zooms. Not passive, so the page behind doesn't scroll.
  useEffect(() => {
    const el = root.current!;
    const onWheel = (e: WheelEvent) => {
      if ((e.target as Element).closest(".gc-pop,.gc-side")) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) zoomAt(e.clientX - r.left, e.clientY - r.top, tf.current.k * Math.exp(-e.deltaY * 0.01));
      else {
        tf.current.x -= e.deltaX;
        tf.current.y -= e.deltaY;
        moved.current = true;
        moving();
        paint();
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  // ---- keys ----
  const [pop, setPop] = useState<"add" | "problems" | null>(null);
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState<"idle" | "saving" | "failed">("idle");
  const [saveError, setSaveError] = useState("");
  const dirty = graph !== savedGraph;

  const save = async () => {
    if (!edit || !p.onSave || saving === "saving") return;
    // A graph from before refs were wired (or edited elsewhere) gets its ref inputs and their wires as it's saved.
    const g = syncRefInputs(histRef.current.now);
    if (g !== histRef.current.now) change(g);
    setSaving("saving");
    try {
      await p.onSave(g);
      setSavedGraph(g);
      setSaving("idle");
    } catch (err) {
      setSaveError((err as Error).message || "It didn't save");
      setSaving("failed");
    }
  };
  const remove = () => {
    const s = selRef.current;
    const g = histRef.current.now;
    if (s.wire !== undefined) change(removeWire(g, s.wire), {});
    else if (s.node !== undefined && s.node !== STATE) change(removeNode(g, s.node), {});
  };
  const zoomBy = (f: number) => {
    const el = root.current!;
    zoomAt(el.clientWidth / 2, el.clientHeight / 2, tf.current.k * f);
  };

  const onKey = (e: KeyboardEvent) => {
    const t = e.target as HTMLElement;
    const cmd = e.metaKey || e.ctrlKey;
    const key = e.key;
    const done = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    if (key === "Escape" && pop) return done(), setPop(null), root.current!.focus({ preventScroll: true });
    if (t.closest("input,textarea,select")) {
      if (cmd && key.toLowerCase() === "s" && edit) done(), (t as HTMLInputElement).blur(), void Promise.resolve().then(save);
      return;
    }
    if (cmd && key.toLowerCase() === "z" && edit) return done(), setGraph(e.shiftKey ? redo(histRef.current) : undo(histRef.current), {});
    if (cmd && key.toLowerCase() === "y" && edit) return done(), setGraph(redo(histRef.current), {});
    if (cmd && key.toLowerCase() === "s" && edit) return done(), void save();
    if (cmd) return;
    if ((key === "Delete" || key === "Backspace") && edit) return done(), remove();
    if (key === "Escape") {
      if (selRef.current.node !== undefined || selRef.current.wire !== undefined) return done(), select({});
      return;
    }
    if (key === "f" || key === "0") return done(), fit();
    if (key === "+" || key === "=") return done(), zoomBy(1.25);
    if (key === "-" || key === "_") return done(), zoomBy(0.8);
    if (key === "n" && edit) return done(), setPop("add");
    const arrow = ({ ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] } as Record<string, number[]>)[key];
    if (!arrow) return;
    done();
    const [dx, dy] = arrow as [number, number];
    const n = selRef.current.node !== undefined ? viewRef.current.byId.get(selRef.current.node) : undefined;
    if (edit && n) {
      // arrows move the selected node: a grid step, or one pixel with Shift
      const step = e.shiftKey ? 1 : GRID;
      const to = { x: n.x + dx * step, y: n.y + dy * step };
      if (n.id === STATE) setStatePos(to);
      else change(moveNodes(histRef.current.now, new Map([[n.id, to]])));
    } else if (n && !edit) {
      // looking: arrows step to the nearest node that way
      let best: VNode | undefined;
      let bestD = Infinity;
      for (const m of viewRef.current.nodes) {
        const ax = m.x + m.w / 2 - (n.x + n.w / 2);
        const ay = m.y + m.h / 2 - (n.y + n.h / 2);
        const along = ax * dx + ay * dy;
        const across = Math.abs(ax * dy) + Math.abs(ay * dx);
        if (m === n || along <= 0) continue;
        const d = along + across * 2;
        if (d < bestD) (bestD = d), (best = m);
      }
      if (best) {
        select({ node: best.id });
        centre(best);
      }
    } else {
      tf.current.x -= dx * 60;
      tf.current.y -= dy * 60;
      moved.current = true;
      paint();
    }
  };

  // ---- the add-node list ----
  const palette = useMemo(() => {
    const seen = new Set<string>();
    const all = [...FLOW_NODE_TYPES, ...p.types.filter((t) => t.kind !== "flow")].filter((t) => !seen.has(t.name) && seen.add(t.name));
    const q = query.trim().toLowerCase();
    const hit = all.filter((t) => !q || t.name.toLowerCase().includes(q) || (t.title ?? typeTitle(t.name)).toLowerCase().includes(q));
    const groups = new Map<string, NodeTypeInfo[]>();
    for (const t of hit) {
      const g = t.group ?? (t.kind === "flow" ? "Flow" : t.name.includes(".") ? t.name.split(".")[0]! : "Other");
      groups.set(g, [...(groups.get(g) ?? []), t]);
    }
    return [...groups];
  }, [p.types, query]);
  /** A node of type `t`, in the middle of the view, or where it was dropped (client px). */
  const add = (t: NodeTypeInfo, drop?: { x: number; y: number }) => {
    const el = root.current!;
    const box = el.getBoundingClientRect();
    const c = toWorld(drop?.x ?? box.left + el.clientWidth / 2, drop?.y ?? box.top + el.clientHeight / 2);
    const at = { x: Math.round((c.x - NODE_W / 2) / GRID) * GRID, y: Math.round((c.y - (drop ? 17 : 40)) / GRID) * GRID };
    while (viewRef.current.nodes.some((n) => Math.abs(n.x - at.x) < 12 && Math.abs(n.y - at.y) < 12)) (at.x += GRID), (at.y += GRID);
    const r = addNode(histRef.current.now, t, at);
    change(r.graph, { node: r.id });
    setPop(null);
    setQuery("");
    el.focus({ preventScroll: true });
  };
  // A node type dragged in from outside (the editor's list of types: NODE_TYPE_DRAG), dropped where it lands.
  const dragType = (e: DragEvent): boolean => edit && !!e.dataTransfer?.types.includes(NODE_TYPE_DRAG);
  const onDragOver = (e: DragEvent) => {
    if (!dragType(e)) return;
    e.preventDefault();
    e.dataTransfer!.dropEffect = "copy";
  };
  const onDrop = (e: DragEvent) => {
    if (!dragType(e)) return;
    e.preventDefault();
    const name = e.dataTransfer!.getData(NODE_TYPE_DRAG);
    const t = FLOW_NODE_TYPES.find((x) => x.name === name) ?? p.types.find((x) => x.name === name);
    if (t) add(t, { x: e.clientX, y: e.clientY });
  };
  const addField = () => {
    const g = histRef.current.now;
    const fields = g.state ?? [];
    change({ ...g, state: [...fields, { name: `field_${fields.length + 1}`, type: "string" }] }, { node: STATE });
    setPop(null);
  };

  const cls = `gc ${mode}${p.phone ? " phone" : ""}${mapAsk ? " map-on" : mapAsk === false || p.phone ? " no-map" : ""}${link ? " linking" : ""}${side ? " has-side" : ""}`;

  return (
    <div
      ref={root}
      class={cls}
      tabIndex={0}
      role="application"
      aria-label={edit ? "Graph editor" : "Graph"}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerOver={(e) => setHot((e.target as Element).closest<HTMLElement>("[data-node]")?.dataset.node)}
      onPointerLeave={() => setHot(undefined)}
      onPointerUp={onUp}
      onPointerCancel={onUp}
      onKeyDown={onKey}
      onDragOver={onDragOver}
      onDrop={onDrop}
    >
      <div class="gc-grid" ref={grid} />
      <div class="gc-world" ref={world}>
        <div class="gc-scale" ref={scaled}>
        <Wires view={view} sel={sel.wire} hot={hot} selNode={sel.node} edit={edit} byWire={byWire} states={mode === "run" ? p.states : undefined} />
        {link && (
          <svg class="gc-wires">
            <path class={`gw temp ${link.exec ? "exec" : `data ${typeClass(link.type)}`}${link.snap ? "" : " no"}`} d={wirePath(link.x1, link.y1, link.x2, link.y2)} />
          </svg>
        )}
        {view.nodes.map((n) => (
          <NodeBox
            key={n.id}
            n={n}
            sel={sel.node === n.id}
            status={mode === "run" ? stateClass(p.states?.[n.id] ?? "not_run") : ""}
            prob={byNode.get(n.id)}
            can={can}
            src={link && link.from.startsWith(n.id + "|") ? link.from : undefined}
            snap={link?.snap?.startsWith(n.id + "|") ? link.snap : undefined}
          />
        ))}
        </div>
      </div>
      {ready && view.nodes.length === 0 && <div class="gc-empty">{edit ? "Nothing here yet. Add a node to start: every graph begins with one event." : "This graph has no nodes."}</div>}

      {edit && (
        <div class="gc-bar">
          <button class="btn" onClick={() => setPop(pop === "add" ? null : "add")} aria-expanded={pop === "add"}>
            + Node <kbd>N</kbd>
          </button>
          <button class="btn" disabled={!hist.past.length} onClick={() => setGraph(undo(histRef.current), {})} title="Undo (⌘Z)">
            Undo
          </button>
          <button class="btn" disabled={!hist.future.length} onClick={() => setGraph(redo(histRef.current), {})} title="Redo (⇧⌘Z)">
            Redo
          </button>
          <button class={`btn${errorCount ? " has-bad" : problems.length || checked.failed ? " has-warn" : ""}`} onClick={() => setPop(pop === "problems" ? null : "problems")} aria-expanded={pop === "problems"}>
            {problems.length ? `${problems.length} problem${problems.length === 1 ? "" : "s"}` : checked.failed ? "Can't check" : "No problems"}
          </button>
          {p.onSave && (
            <button class="btn primary" disabled={!dirty || saving === "saving"} onClick={() => void save()}>
              {saving === "saving" ? "Saving…" : "Save"} <kbd>⌘S</kbd>
            </button>
          )}
          {p.onSave && <span class={`note${saving === "failed" ? " bad" : ""}`} role="status">{saving === "failed" ? `Not saved: ${saveError}` : dirty ? "Unsaved changes" : "Saved"}</span>}
        </div>
      )}
      {edit && pop === "add" && (
        <div class="gc-pop" onKeyDown={(e) => e.key !== "Escape" && e.stopPropagation()}>
          <input type="text" placeholder="Find a node type" aria-label="Find a node type" value={query} onInput={(e) => setQuery((e.currentTarget as HTMLInputElement).value)} ref={(el) => el?.focus()} />
          <div class="items">
            {palette.map(([group, list]) => (
              <div key={group}>
                <div class="grp">{group}</div>
                {list.map((t) => (
                  <button key={t.name} class={`it two k-${t.kind}`} onClick={() => add(t)}>
                    <span class="tt">
                      <span class="tl">
                        {t.title ?? typeTitle(t.name)}
                        <EffectMark t={t} />
                      </span>
                      <span class="mono">{t.name}</span>
                    </span>
                  </button>
                ))}
              </div>
            ))}
            {(!query.trim() || "state field".includes(query.trim().toLowerCase())) && (
              <div>
                <div class="grp">State</div>
                <button class="it k-state" onClick={addField}>
                  State field
                  <span class="mono">kept by the run</span>
                </button>
              </div>
            )}
            {palette.length === 0 && query.trim() && <div class="none">No node type matches “{query.trim()}”.</div>}
          </div>
        </div>
      )}
      {edit && pop === "problems" && (
        <div class="gc-pop">
          <div class="items">
            {checked.failed && (
              <div class="none">
                Can't check right now{problems.length ? ": these are from the last check" : ""}.{" "}
                <button class="btn" onClick={checked.retry}>
                  Retry
                </button>
              </div>
            )}
            {problems.length === 0 && !checked.failed && <div class="none">Nothing is wrong with this graph.</div>}
            {problems.map((pr, i) => (
              <button
                key={i}
                class="it prob"
                onClick={() => {
                  const w = pr.wire ? still.wires.find((x) => x.name === pr.wire) : undefined;
                  const n = pr.node ? still.byId.get(pr.node) : w?.to;
                  if (n) centre(n);
                  select(pr.node && n ? { node: n.id } : w ? { wire: w.index } : {});
                  setPop(null);
                  // the list goes, so the keyboard goes back to the canvas, as Esc does
                  root.current!.focus({ preventScroll: true });
                }}
              >
                <span class={`dot ${pr.severity === "error" ? "s-failed" : "s-waiting"}`} />
                <span>{pr.message}</span>
              </button>
            ))}
          </div>
        </div>
      )}
      {side && (
        <Suspense fallback={null}>
          <Inspector graph={graph} view={still} sel={sel} lookup={lookup} problems={problems} seen={p.seen} apply={change} close={() => select({})} />
        </Suspense>
      )}

      <div class="gc-legend">
        <span>
          <svg width="22" height="6">
            <path d="M1 3H21" class="gw exec" />
          </svg>
          runs next
        </span>
        <span>
          <svg width="22" height="6">
            <path d="M1 3H21" class="gw data" />
          </svg>
          value
        </span>
        {view.wires.some((w) => w.side) && (
          <span>
            <svg width="22" height="6">
              <path d="M1 3H21" class="gw exec side" />
            </svg>
            side step, may fail alone
          </span>
        )}
        {view.nodes.some((n) => n.effect === "changes") && (
          <span>
            <EffectMark t={{ effect: "changes" }} />
            changes things
          </span>
        )}
      </div>
      <div class="gc-zoom">
        <button class="btn" onClick={() => zoomBy(0.8)} aria-label="Zoom out">
          −
        </button>
        <span class="pct" ref={pct}>
          100%
        </span>
        <button class="btn" onClick={() => zoomBy(1.25)} aria-label="Zoom in">
          +
        </button>
        <button class="btn" onClick={fit} title="Fit (F)">
          Fit
        </button>
        <button class="btn map" ref={mapBtn} onClick={(e) => setMapAsk((e.currentTarget as HTMLElement).getAttribute("aria-pressed") !== "true")} title="A small map of the whole graph">
          Map
        </button>
      </div>
      <div class="gc-mini" aria-hidden="true">
        <canvas ref={mini} />
        <div class="gc-mini-v" ref={miniV} />
      </div>
    </div>
  );
}

const Wires = memo(function Wires({ view, sel, hot, selNode, edit, byWire, states }: { view: View; sel: number | undefined; hot: string | undefined; selNode: string | undefined; edit: boolean; byWire: Map<string, GraphProblem["severity"]>; states: GraphCanvasProps["states"] }) {
  const ran = (w: VWire) => !!states && w.exec && states[w.from.id] === "done" && !!states[w.to.id] && states[w.to.id] !== "not_run";
  return (
    <svg class="gc-wires">
      {/* data wires first, so they paint under the run-order wires (and, as the svg comes first, under every node) */}
      {[...view.wires.filter((w) => !w.exec), ...view.wires.filter((w) => w.exec)].map((w) => {
        const d = w.d;
        const cls = `gw ${w.exec ? "exec" : `data ${typeClass(w.type)}`}${w.side ? " side" : ""}${w.exec && w.fromPort.fail ? " fail" : ""}${ran(w) ? " ran" : ""}${byWire.get(w.name) === "error" ? " bad" : ""}${sel === w.index ? " sel" : ""}${[w.from.id, w.to.id].some((id) => id === hot || id === selNode) ? " hot" : ""}`;
        return edit ? (
          <g key={w.index}>
            <path class="gw-hit" d={d} data-wire={w.index} />
            <path class={cls} d={d} />
          </g>
        ) : (
          <path key={w.index} class={cls} d={d} />
        );
      })}
    </svg>
  );
});

interface NodeBoxProps {
  n: VNode;
  sel: boolean;
  status: string;
  prob: NodeProblems | undefined;
  can: Set<string> | null;
  src: string | undefined;
  snap: string | undefined;
}

/**
 * Each wire's route as its points, and its bounds. Once per layout. A route that goes round (M, L, Q) is its corners and
 * control points; a curve (wirePath's one C) is points along it: a data wire's control points reach far past it.
 */
type WireGeo = { pts: number[]; l: number; t: number; r: number; b: number };
const geoCache = new WeakMap<View, WireGeo[]>();
const wireGeo = (v: View): WireGeo[] => {
  let g = geoCache.get(v);
  if (g) return g;
  g = v.wires.map((w) => {
    let pts = (w.d.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
    if (w.d.includes("C")) {
      const [x0, y0, x1, y1, x2, y2, x3, y3] = pts as [number, number, number, number, number, number, number, number];
      pts = [];
      for (let t = 0; t <= 1.001; t += 1 / 16) {
        const u = 1 - t;
        pts.push(u * u * u * x0 + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3, u * u * u * y0 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3);
      }
    }
    let [l, t, r, b] = [Infinity, Infinity, -Infinity, -Infinity];
    for (let i = 0; i + 1 < pts.length; i += 2) {
      l = Math.min(l, pts[i]!);
      r = Math.max(r, pts[i]!);
      t = Math.min(t, pts[i + 1]!);
      b = Math.max(b, pts[i + 1]!);
    }
    return { pts, l, t, r, b };
  });
  geoCache.set(v, g);
  return g;
};
/**
 * Whether any wire runs under a box, in the graph's own pixels. Its route is taken as straight lines between its
 * points (wireGeo): a little wide on a corner, within a pixel or so on a curve.
 */
const wiresUnder = (v: View, box: { l: number; t: number; r: number; b: number }): boolean => {
  for (const g of wireGeo(v)) {
    if (g.r < box.l || g.l > box.r || g.b < box.t || g.t > box.b) continue;
    for (let i = 0; i + 3 < g.pts.length; i += 2) {
      const [x1, y1, x2, y2] = [g.pts[i]!, g.pts[i + 1]!, g.pts[i + 2]!, g.pts[i + 3]!];
      if (Math.max(x1, x2) >= box.l && Math.min(x1, x2) <= box.r && Math.max(y1, y2) >= box.t && Math.min(y1, y2) <= box.b) return true;
    }
  }
  return false;
};

const NodeBox = memo(function NodeBox({ n, sel, status, prob, can, src, snap }: NodeBoxProps) {
  // a port is its pin on the node's edge; a data port's `name · type` label sits beside it, outside the node: graph.css shows them
  const port = (q: VPort) => {
    const key = portKey(q);
    const full = `${n.id}|${key}`;
    const sev = prob?.ports.get(q.name);
    const cls = `gp ${q.side} ${q.exec ? "exec" : `data ${typeClass(q.type)}`}${q.wired ? " wired" : ""}${q.add ? " add" : ""}${q.required ? " req" : ""}${q.fail ? ` fail${q.armed ? " armed" : ""}` : ""}${sev === "error" ? " badp" : sev ? " warnp" : ""}${can?.has(full) ? " can" : ""}${src === full ? " src" : ""}${snap === full ? " snap" : ""}`;
    // a data port's label says the rest on hover (what it is, a message's fields); an execution port has none but failed's
    const [, ...about] = q.add ? [] : portTitle(q).split("\n");
    const title = q.add ? (q.exec ? "Drop a wire here for a new path" : "Drag for a new value port") : q.exec ? portTitle(q) : undefined;
    return (
      <div key={key} class={cls} data-port={key} style={{ left: `${q.dx}px`, top: `${q.dy}px` }} title={title}>
        <i class="pin" />
        {q.fail && <span>failed</span>}
        {!q.exec && (
          <span>
            {q.add ? "+" : q.name}
            {q.type && <em> · {shortType(q.type)}</em>}
            {about.length > 0 && <small>{about.join("\n")}</small>}
          </span>
        )}
      </div>
    );
  };
  // a name too long for two lines at NODE_W_MAX is cut, its whole name on hover and in the panel; a pill's on one line
  const pill = n.kind === "value" || n.kind === "state";
  const text = pill ? pillText(n) : n.title;
  const room = n.w - (n.kind === "flow" ? FLOW_CHROME : CARD_CHROME) - (n.effect === "changes" ? FX_ROOM : 0);
  const cut = pill ? textWidth(text, 12, true) > n.w - 45 : textWidth(text, TITLE_PX) > room * (n.kind === "flow" ? 1 : 2) ? "cut" : undefined;
  const cls = `gn k-${n.kind}${n.known ? "" : " unknown"}${sel ? " sel" : ""}${status ? ` ${status}` : ""}${prob ? (prob.errors ? " bad" : " warn") : ""}`;
  const hex = (o: number) => `${HEX - o / 2},${-o} ${n.w - HEX + o / 2},${-o} ${n.w + o},${n.h / 2} ${n.w - HEX + o / 2},${n.h + o} ${HEX - o / 2},${n.h + o} ${-o},${n.h / 2}`;
  return (
    <div class={cls} data-node={n.id} style={{ left: `${n.x}px`, top: `${n.y}px`, width: `${n.w}px`, height: `${n.h}px` }} title={prob?.text ?? (n.kind === "state" ? undefined : `${n.id} · ${n.type}`)}>
      {n.kind === "flow" && (
        <svg class="gn-hex" aria-hidden="true">
          <polygon points={hex(-1)} />
          {sel && <polygon class="ring" points={hex(6)} />}
        </svg>
      )}
      {status && <span class="dot" />}
      <div class="gn-h">
        <NodeMark n={n} />
        <b class={cut ? "cut" : undefined} title={cut ? text : undefined}>
          {text}
        </b>
        <EffectMark t={n} />
      </div>
      {n.ins.map(port)}
      {n.outs.map(port)}
      {prob && <span class={`gn-b${prob.errors ? "" : " w"}`}>{prob.errors + prob.warnings}</span>}
    </div>
  );
});
