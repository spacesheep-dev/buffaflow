// What the canvas draws: each node as a box with its ports at known places, each wire between two of them. Sizes are
// fixed numbers, so wires and hit tests come from this model alone and nothing is measured in the DOM.
import { routeWires } from "./route.ts";
import { EXEC_OUTS, FLOW_PORTS, isExecutionOutput, routePorts, wireName, type Graph, type GraphNode, type GraphWire, type NodeKind, type NodeTypeInfo, type PortChoice, type PortDefault, type PortFieldsFor, type PortSpec } from "@buffaflow/core";

export const NODE_W = 188;
/** The widest a node grows to fit its name (about 280 px on a 1440 screen at 100%); past that the name takes two lines, then is cut. */
export const NODE_W_MAX = 280;
/** The design's heights: a trigger or action card, a flow's hexagon, a data pill. Each grows when its ports need more. */
export const CARD_H = 56;
export const FLOW_H = 60;
export const PILL_H = 30;
/** Ports down a side, centre to centre; a card's first is 16 px down, at its run-order arrow. */
export const PORT_STEP = 15;
/** How far in from its points a hexagon's top and bottom edges start. */
export const HEX = 20;
export const STATE = "state";

export interface Point {
  x: number;
  y: number;
}

export interface VPort {
  name: string;
  side: "in" | "out";
  exec: boolean;
  type: string | undefined;
  required: boolean;
  /** Centre of its pin, from the node's top left. */
  dx: number;
  dy: number;
  /** A "+" that makes a new port when a wire lands on it (a Join's inputs, a Parallel's outputs, free values). */
  add: boolean;
  wired: boolean;
  /** An action's or trigger's `failed`: drawn apart from `then`, and shown only once `then` is wired (`armed`) and the
   *  node is hovered or picked, or when it is wired itself (graph.css). */
  fail?: boolean;
  armed?: boolean;
  /** An input's picker: the values its type offers (PortSpec.choices). */
  choices?: PortChoice[];
  /** What it is, in a line (PortSpec.description). */
  description?: string;
  /** A message's fields, from its proto (PortSpec.fields). */
  fields?: PortSpec[];
  /** The node's own setting (PortSpec.setting): a picked or typed value, never a wire, so it has no dot. */
  setting?: boolean;
  /** What the step uses when it's left empty (PortSpec.default): shown in the empty field, greyed. */
  default?: PortDefault;
  /** A record port's fields under an input's value (PortSpec.fieldsFor): the {{ list's paths into it. */
  fieldsFor?: PortFieldsFor[];
}

export interface VNode {
  id: string;
  /** Unset for the state node. */
  node: GraphNode | undefined;
  type: string;
  kind: NodeKind | "state";
  flow: string | undefined;
  known: boolean;
  /** Its type's NodeTypeInfo.effect and .group: the header marks a type that changes things. */
  effect: NodeTypeInfo["effect"];
  group: string | undefined;
  title: string;
  x: number;
  y: number;
  w: number;
  h: number;
  ins: VPort[];
  outs: VPort[];
  /** Its settings: inputs that take a value but no wire, listed in the panel and never drawn on the canvas. */
  settings: VPort[];
}

export interface VWire {
  /** Its place in graph.wires. */
  index: number;
  name: string;
  from: VNode;
  fromPort: VPort;
  to: VNode;
  toPort: VPort;
  exec: boolean;
  side: boolean;
  type: string | undefined;
  /** Its path on the canvas (route.ts). */
  d: string;
}

export interface View {
  nodes: VNode[];
  byId: Map<string, VNode>;
  wires: VWire[];
  bounds: { x: number; y: number; w: number; h: number };
}

export type TypeLookup = (name: string) => NodeTypeInfo | undefined;

export function typeLookup(types: NodeTypeInfo[]): TypeLookup {
  const m = new Map(types.map((t) => [t.name, t]));
  return (name) => m.get(name);
}

/** "spacesheep.record.set" -> "Record set"; "flow.for_each" -> "For each". */
export function typeTitle(type: string): string {
  const parts = String(type).split(".");
  const words = (parts.length > 1 ? parts.slice(1) : parts).join(" ").replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * At most how wide a text is drawn, in px: a guess from its letters that errs on the wide side. A label is only
 * clipped (and ends in …) when it may not fit: a clip on every label of 500 nodes is 3,500 clips for Chromium to
 * sort on each frame of a pan, 9 ms of the 20 it took (scripts/graph-trace.ts).
 */
export const textWidth = (text: string, px: number, mono = false): number => {
  let em = 0;
  for (const ch of text) em += mono ? 0.62 : ch > "\u024f" ? 1.1 : /[MW@%mw]/.test(ch) ? 1 : /[A-Z0-9_#&]/.test(ch) ? 0.75 : 0.62;
  return em * px;
};
/**
 * About how wide a title is drawn, in px, for sizing its node: closer than textWidth (narrow letters count as narrow),
 * a little wide for DM Sans and the system fonts. A node sized from it that turns out short only wraps its name,
 * because textWidth still decides which names are clipped.
 */
export const fitWidth = (text: string, px: number): number => {
  let em = 0;
  for (const ch of text) em += ch > "\u024f" ? 1.1 : /[MW@%mw]/.test(ch) ? 0.95 : /[ ijlI.,:;'!|/()\-frt]/.test(ch) ? 0.4 : /[A-Z0-9_#&]/.test(ch) ? 0.75 : 0.6;
  return em * px + 4;
};
/** A card's room besides its title: borders, padding, the icon tile and its gap. A flow's: its points and its icon. */
export const CARD_CHROME = 4 + 10 + 40 + 8 + 12;
export const FLOW_CHROME = 2 * 30 + 16 + 6;
/** The pen for a type that changes things (.fx) and the gap before it. */
export const FX_ROOM = 13 + 8;
/** A title's size (.gn-h b, bold: sized as a px larger) and a data pill's (mono). */
export const TITLE_PX = 14;
export const PILL_PX = 12;

/** What a data pill says: its name, and its one output when it has one and says more ("Format · text", "State · last_notes").
 *  A value node whose output only repeats its name ("Collection" giving `collection`, a resource's `boardId`) says its name. */
const bare = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "").replace(/id$/, "");
export const pillText = (n: Pick<VNode, "title" | "outs">): string => {
  const o = n.outs.filter((p) => !p.exec && !p.add);
  return o.length === 1 && bare(o[0]!.name) !== bare(n.title) ? `${n.title} · ${o[0]!.name}` : n.title;
};

/** How wide a node is drawn: wide enough for its name on one line, within NODE_W (a flow's 150, a pill's 100) and NODE_W_MAX. Whole grid steps of 4. */
export function nodeWidth(n: Pick<VNode, "kind" | "title" | "effect" | "outs">): number {
  const pill = n.kind === "value" || n.kind === "state";
  const want = pill ? textWidth(pillText(n), PILL_PX, true) + 2 * 10 + 3 + 16 + 6 : fitWidth(n.title, TITLE_PX + 1) + (n.kind === "flow" ? FLOW_CHROME : CARD_CHROME) + (n.effect === "changes" ? FX_ROOM : 0);
  return Math.min(NODE_W_MAX, Math.max(pill ? 100 : n.kind === "flow" ? 150 : NODE_W, Math.ceil(want / 4) * 4));
}

/** Does this graph draw a state node: it has fields, or a wire touches state. */
export function hasState(graph: Graph): boolean {
  return (graph.state?.length ?? 0) > 0 || graph.wires.some((w) => w.from?.node === STATE || w.to?.node === STATE);
}

/** A graph's nodes by id and wires by end, so each node finds its own without reading them all. */
export interface GraphIndex {
  nodes: Map<string, GraphNode>;
  from: Map<string, GraphWire[]>;
  to: Map<string, GraphWire[]>;
}
export function indexGraph(graph: Graph): GraphIndex {
  const ix: GraphIndex = { nodes: new Map(), from: new Map(), to: new Map() };
  for (const n of graph.nodes) if (typeof n?.id === "string" && !ix.nodes.has(n.id)) ix.nodes.set(n.id, n);
  const push = (m: Map<string, GraphWire[]>, k: string, w: GraphWire) => {
    const l = m.get(k);
    if (l) l.push(w);
    else m.set(k, [w]);
  };
  for (const w of graph.wires) {
    if (typeof w?.from?.node !== "string" || typeof w.to?.node !== "string" || typeof w.from.port !== "string" || typeof w.to.port !== "string") continue;
    push(ix.from, w.from.node, w);
    push(ix.to, w.to.node, w);
  }
  return ix;
}

/** The ports a node shows: its type's, the ones its wires and values use, and in edit mode the "+" ones. */
export function nodePorts(node: GraphNode, graph: Graph, lookup: TypeLookup, edit: boolean, ix: GraphIndex = indexGraph(graph)): { ins: VPort[]; outs: VPort[]; settings: VPort[]; kind: NodeKind; known: boolean } {
  const flow = FLOW_PORTS[node.type];
  const info = flow ? undefined : lookup(node.type);
  const known = !!flow || (!!info && info.kind !== "flow");
  const kind: NodeKind = flow ? "flow" : known ? info!.kind : "action";
  const ins: VPort[] = [];
  const outs: VPort[] = [];
  const settings: VPort[] = [];
  const port = (list: VPort[], side: "in" | "out", name: string, exec: boolean, spec?: PortSpec, add = false): VPort => {
    let p = list.find((x) => x.name === name && !x.add);
    if (!p || add) {
      p = { name, side, exec, type: spec?.type, required: !!spec?.required, dx: 0, dy: 0, add, wired: false };
      if (spec?.choices?.length) p.choices = spec.choices;
      if (spec?.description) p.description = spec.description;
      if (spec?.fields?.length) p.fields = spec.fields;
      if (spec?.fieldsFor?.length) p.fieldsFor = spec.fieldsFor;
      if (spec?.setting) p.setting = true;
      if (spec?.default) p.default = spec.default;
      list.push(p);
    }
    return p;
  };
  // a setting takes a value, never a wire: it has no dot, so it isn't one of the ports
  for (const i of (flow ?? (known ? info : undefined))?.inputs ?? []) port(i.setting && !i.execution ? settings : ins, "in", i.name, !!i.execution, i);
  if (flow?.kind === "router") for (const r of routePorts(node)) port(outs, "out", r, true);
  // an action or a trigger goes on at "then" or "failed", nothing else: another way out its type lists shows only when
  // a wire uses it (the engine's check says it's wrong). Every action can fail; a trigger only if its type says so
  for (const o of (flow ?? (known ? info : undefined))?.outputs ?? []) if (flow || !o.execution || EXEC_OUTS.includes(o.name)) port(outs, "out", o.name, !!o.execution, o);
  if (!flow && kind !== "value") port(outs, "out", "then", true);
  if (!flow && kind === "action") port(outs, "out", "failed", true);
  for (const name of Object.keys(node.values ?? {})) {
    if (flow && (name === "routes" || name === "mode" || name === "concurrency")) continue; // settings, not inputs
    if (settings.some((p) => p.name === name)) continue;
    port(ins, "in", name, false);
  }
  for (const w of ix.from.get(node.id) ?? []) {
    port(outs, "out", w.from.port, isExecutionOutput(node, known ? info : undefined, w.from.port)).wired = true;
  }
  for (const w of ix.to.get(node.id) ?? []) {
    const src = ix.nodes.get(w.from.node);
    const exec = !!src && isExecutionOutput(src, FLOW_PORTS[src.type] ? undefined : lookup(src.type), w.from.port);
    const had = ins.find((x) => x.name === w.to.port && !x.add);
    // a port the type lists keeps its kind; one only wires name is whatever its first wire is. A wire into a setting
    // (saved before it was one) still shows, at a dot of its own, so the check's problem on it can be seen and the wire removed.
    if (had) had.wired = true;
    else port(ins, "in", w.to.port, exec, settings.find((x) => x.name === w.to.port && !exec)).wired = true;
  }
  const failed = flow ? undefined : outs.find((o) => o.exec && o.name === "failed");
  if (failed) Object.assign(failed, { fail: true, armed: outs.some((o) => o.exec && o.name === "then" && o.wired) });
  if (edit) {
    if (flow?.anyIn) port(ins, "in", "+", true, undefined, true);
    if (flow?.anyOut) port(outs, "out", "+", true, undefined, true);
    // a type that doesn't list its values (the test types) takes and gives values at ports of any name
    const lists = (l: PortSpec[] | undefined) => (l ?? []).some((p) => !p.execution);
    if (!flow && kind !== "event" && !lists(info?.inputs)) port(ins, "in", "+", false, undefined, true);
    if (!flow && !lists(info?.outputs)) port(outs, "out", "+", false, undefined, true);
  }
  return { ins: order(ins), outs: order(outs), settings, kind, known };
}

/** Execution ports first (an action's `failed` last of them), then values, then the "+" ones: stable otherwise. */
function order(ports: VPort[]): VPort[] {
  const rank = (p: VPort) => (p.add ? 2 : p.fail ? 0.5 : p.exec ? 0 : 1);
  return ports.map((p, i) => [p, i] as const).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([p]) => p);
}

/**
 * A node's size and its ports' places. A card's ports go down from its run-order arrow, 16 px down; a hexagon's and a
 * pill's sit about its middle, a hexagon's on its slanted sides.
 */
function place(n: VNode): void {
  n.w = nodeWidth(n);
  const most = Math.max(n.ins.length, n.outs.length, 1);
  const card = n.kind === "event" || n.kind === "action";
  n.h = card ? Math.max(CARD_H, 11 + PORT_STEP * most) : n.kind === "flow" ? Math.max(FLOW_H, 10 + PORT_STEP * most) : Math.max(PILL_H, 2 + PORT_STEP * most);
  const side = (list: VPort[], edge: number, inward: number) =>
    list.forEach((p, i) => {
      p.dy = card ? 16 + i * PORT_STEP : n.h / 2 + (i - (list.length - 1) / 2) * PORT_STEP;
      p.dx = edge + (n.kind === "flow" ? (inward * HEX * Math.abs(p.dy - n.h / 2)) / (n.h / 2) : 0);
    });
  side(n.ins, 0, 1);
  side(n.outs, n.w, -1);
}

/** A node's box and ports, at 0,0: what the layout needs before anything has a place. */
export function nodeBox(node: GraphNode, graph: Graph, lookup: TypeLookup, edit: boolean, ix?: GraphIndex): VNode {
  const { ins, outs, settings, kind, known } = nodePorts(node, graph, lookup, edit, ix);
  const info = known && kind !== "flow" ? lookup(node.type) : undefined;
  const v: VNode = {
    id: node.id, node, type: node.type, kind, flow: FLOW_PORTS[node.type]?.kind, known, effect: info?.effect, group: info?.group,
    title: node.label || info?.title || typeTitle(node.type), x: 0, y: 0, w: NODE_W, h: 0, ins, outs, settings,
  };
  place(v);
  return v;
}

function stateBox(graph: Graph): VNode {
  const p = (name: string, side: "in" | "out", type: string | undefined): VPort => ({ name, side, exec: false, type, required: false, dx: 0, dy: 0, add: false, wired: false });
  const ins: VPort[] = [];
  const outs: VPort[] = [];
  for (const f of graph.state ?? []) {
    ins.push(p(`set ${f.name}`, "in", f.type));
    outs.push(p(f.name, "out", f.type));
  }
  for (const w of graph.wires) {
    if (w?.to?.node === STATE && !ins.some((x) => x.name === w.to.port)) ins.push(p(w.to.port, "in", undefined));
    if (w?.from?.node === STATE && !outs.some((x) => x.name === w.from.port)) outs.push(p(w.from.port, "out", undefined));
  }
  const v: VNode = { id: STATE, node: undefined, type: "state", kind: "state", flow: undefined, known: true, effect: undefined, group: undefined, title: "State", x: 0, y: 0, w: NODE_W, h: 0, ins, outs, settings: [] };
  place(v);
  return v;
}

/** Every box, unplaced: real nodes in graph order, then the state node when the graph has one. */
export function boxes(graph: Graph, lookup: TypeLookup, edit: boolean): VNode[] {
  const out: VNode[] = [];
  const ix = indexGraph(graph);
  for (const node of ix.nodes.values()) if (node.id !== STATE) out.push(nodeBox(node, graph, lookup, edit, ix));
  if (hasState(graph)) out.push(stateBox(graph));
  return out;
}

/** The whole picture. `at` gives each node's place (a node's own `at` wins). */
export function buildView(graph: Graph, lookup: TypeLookup, at: Map<string, Point>, edit: boolean): View {
  const nodes = boxes(graph, lookup, edit);
  const byId = new Map<string, VNode>();
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const n of nodes) {
    const p = n.node?.at ?? at.get(n.id) ?? { x: 0, y: 0 };
    n.x = p.x;
    n.y = p.y;
    byId.set(n.id, n);
    x0 = Math.min(x0, n.x);
    y0 = Math.min(y0, n.y);
    x1 = Math.max(x1, n.x + n.w);
    y1 = Math.max(y1, n.y + n.h);
  }
  const wires: VWire[] = [];
  graph.wires.forEach((w, index) => {
    const from = byId.get(w?.from?.node);
    const to = byId.get(w?.to?.node);
    if (!from || !to) return;
    const fromPort = from.outs.find((p) => p.name === w.from.port && !p.add);
    const toPort = to.ins.find((p) => p.name === w.to.port && !p.add);
    if (!fromPort || !toPort) return;
    fromPort.wired = toPort.wired = true;
    wires.push({ index, name: wireName(w), from, fromPort, to, toPort, exec: fromPort.exec, side: w.side === true, type: fromPort.type ?? toPort.type, d: "" });
  });
  routeWires(nodes, wires);
  const bounds = nodes.length ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : { x: 0, y: 0, w: 0, h: 0 };
  return { nodes, byId, wires, bounds };
}

/** The same picture with some nodes moved: only they and their wires are new objects, so the rest isn't redrawn. */
export function moveView(view: View, to: Map<string, Point>): View {
  if (!to.size) return view;
  const byId = new Map<string, VNode>();
  const nodes = view.nodes.map((n) => {
    const p = to.get(n.id);
    const m = p ? { ...n, x: p.x, y: p.y } : n;
    byId.set(m.id, m);
    return m;
  });
  const wires = view.wires.map((w) => (to.has(w.from.id) || to.has(w.to.id) ? { ...w, from: byId.get(w.from.id)!, to: byId.get(w.to.id)! } : w));
  // only the moved nodes' wires find a new way while they move; the rest wait for the drop
  routeWires(nodes, wires, (w) => to.has(w.from.id) || to.has(w.to.id));
  return { nodes, byId, wires, bounds: view.bounds };
}

/** A type as people read it: a proto message's package comes off ("acme.v1.Ticket" → "Ticket", "list<acme.v1.Ticket>" →
 *  "list<Ticket>"), and a named string is its name ("string<collection>" → "collection", a resource's
 *  "string<acme.dev/Ticket>" → "Ticket"; it still wires as a string). */
export const shortType = (type: string | undefined): string | undefined =>
  type?.replace(/\bstring<(?:[\w.-]+\/)?(\w+)>/g, "$1").replace(/(?:\w+\.)+(?=\w)/g, "");

/** A port's hover text: `name · type`, then what it is, then a message's fields, `name · type · what it is` a line. */
export function portTitle(q: Pick<VPort, "name" | "exec" | "type" | "description" | "fields">): string {
  const said = (p: { name: string; type?: string | undefined; description?: string | undefined }) => [p.name, shortType(p.type), p.description].filter(Boolean).join(" · ");
  const head = q.exec ? `${q.name} · ${q.name === "failed" ? "runs if it fails" : "runs next"}` : said({ name: q.name, type: q.type });
  return [head, q.description, ...(q.fields ?? []).map((f) => `  ${said(f)}`)].filter(Boolean).join("\n");
}

/** One colour per kind of value, the same everywhere: the class that sets a data wire's and pin's colour. */
export function typeClass(type: string | undefined): string {
  const t = (type ?? "").split("<")[0]!.toLowerCase();
  switch (t) {
    case "":
    case "any":
    case "json":
      return "t-any";
    case "string":
    case "text":
      return "t-text";
    case "number":
    case "int":
    case "integer":
    case "float":
      return "t-num";
    case "boolean":
    case "bool":
      return "t-bool";
    case "list":
    case "array":
      return "t-list";
    case "object":
    case "record":
    case "map":
      return "t-obj";
    default: {
      let h = 0;
      for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) >>> 0;
      return `t-x${h % 3}`;
    }
  }
}

export { wirePath } from "./route.ts";
