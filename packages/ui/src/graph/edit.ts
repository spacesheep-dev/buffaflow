// What editing does to a graph, as pure functions: each takes a graph and gives a new one, so undo is a list of
// graphs. And the one rule the canvas needs while a wire is dragged: may it land here.
import { FLOW_PORTS, syncRefInputs, typesFit, type Graph, type GraphNode, type GraphWire, type JournalEntry, type Json, type NodeTypeInfo, type PortChoice, type PortFieldsFor } from "@buffaflow/core";
import { shortType, STATE, type Point, type View, type VNode, type VPort, type VWire } from "./model.ts";

const ID = /^[a-z][a-z0-9_]{0,31}$/;

/** A fresh node id from the type's last word: "router", "router_2". */
export function newId(graph: Graph, type: string): string {
  let base = (type.split(".").pop() ?? "node").toLowerCase().replace(/[^a-z0-9_]/g, "_").replace(/^[^a-z]+/, "").slice(0, 26) || "node";
  if (base === STATE) base = "node";
  const taken = new Set(graph.nodes.map((n) => n.id));
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}_${i}`)) return `${base}_${i}`;
}

export function addNode(graph: Graph, type: NodeTypeInfo | string, at: Point): { graph: Graph; id: string } {
  const name = typeof type === "string" ? type : type.name;
  const id = newId(graph, name);
  const node: GraphNode = { id, type: name, at: { x: Math.round(at.x), y: Math.round(at.y) } };
  return { graph: { ...graph, nodes: [...graph.nodes, node] }, id };
}

/** Without the node and every wire that touched it. */
export function removeNode(graph: Graph, id: string): Graph {
  return { ...graph, nodes: graph.nodes.filter((n) => n.id !== id), wires: graph.wires.filter((w) => w.from.node !== id && w.to.node !== id) };
}

export function removeWire(graph: Graph, index: number): Graph {
  return { ...graph, wires: graph.wires.filter((_, i) => i !== index) };
}

export function patchNode(graph: Graph, id: string, patch: Partial<GraphNode>): Graph {
  return {
    ...graph,
    nodes: graph.nodes.map((n) => {
      if (n.id !== id) return n;
      const next: GraphNode = { ...n, ...patch };
      for (const k of Object.keys(patch) as (keyof GraphNode)[]) if (patch[k] === undefined) delete next[k];
      return next;
    }),
  };
}

/**
 * Set a typed-in input; undefined takes it away. A {{ node.port }} typed into text gives the node a ref input and a
 * wire from node.port; taking the ref out takes them away (syncRefInputs).
 */
export function setValue(graph: Graph, id: string, port: string, value: Json | undefined): Graph {
  const node = graph.nodes.find((n) => n.id === id);
  if (!node) return graph;
  const values = { ...(node.values ?? {}) };
  if (value === undefined) delete values[port];
  else values[port] = value;
  return syncRefInputs(patchNode(graph, id, { values: Object.keys(values).length ? values : undefined }));
}

export function patchWire(graph: Graph, index: number, patch: Partial<GraphWire>): Graph {
  return {
    ...graph,
    wires: graph.wires.map((w, i) => {
      if (i !== index) return w;
      const next: GraphWire = { ...w, ...patch };
      if (patch.side === false) delete next.side;
      if ("default" in patch && patch.default === undefined) delete next.default;
      return next;
    }),
  };
}

/** Move nodes to new places (whole pixels). Ids that aren't nodes (the state node) are skipped. */
export function moveNodes(graph: Graph, to: Map<string, Point>): Graph {
  let changed = false;
  const nodes = graph.nodes.map((n) => {
    const p = to.get(n.id);
    if (!p || (n.at && n.at.x === Math.round(p.x) && n.at.y === Math.round(p.y))) return n;
    changed = true;
    return { ...n, at: { x: Math.round(p.x), y: Math.round(p.y) } };
  });
  return changed ? { ...graph, nodes } : graph;
}

/** Rename a node: its id and every wire end. Undefined when the new id can't be used. */
export function renameNode(graph: Graph, id: string, to: string): Graph | undefined {
  if (id === to) return graph;
  if (!ID.test(to) || to === STATE || graph.nodes.some((n) => n.id === to)) return undefined;
  const end = (p: GraphWire["from"]) => (p.node === id ? { ...p, node: to } : p);
  return { ...graph, nodes: graph.nodes.map((n) => (n.id === id ? { ...n, id: to } : n)), wires: graph.wires.map((w) => ({ ...w, from: end(w.from), to: end(w.to) })) };
}

export interface End {
  node: VNode;
  port: VPort;
}

/** A name for the port a "+" makes: a, b, c… not yet used on that side of the node. */
export function freePort(node: VNode, side: "in" | "out"): string {
  const used = new Set((side === "in" ? [...node.ins, ...node.settings] : node.outs).filter((p) => !p.add).map((p) => p.name));
  if (node.node) for (const k of Object.keys(node.node.values ?? {})) used.add(k);
  for (let i = 0; ; i++) {
    const name = i < 26 ? String.fromCharCode(97 + i) : `p${i}`;
    if (!used.has(name)) return name;
  }
}

/**
 * May a wire go from this output to this input? Undefined when it may, else why not, in a few words.
 * The rules `compile` fails on (an execution wire into a value or the event, a loop, a second wire setting a state
 * field) and the ones that only make sense: execution to execution, a value to a value of a type that fits.
 */
export function canConnect(view: View, graph: Graph, from: End, to: End): string | undefined {
  if (from.port.side !== "out" || to.port.side !== "in") return "from an output to an input";
  if (from.node === to.node) return "a node can't wire to itself";
  if (from.port.exec) {
    if (to.node.kind === "value" || to.node.kind === "event" || to.node.kind === "state") return "only an action or flow node can be started";
    if (!to.port.exec) return "an execution wire starts a node: drop it on an execution input";
    if (reaches(view, to.node.id, from.node.id)) return "that would make a loop";
  } else {
    if (to.port.exec) return "a value can't start a node";
    if (to.port.setting) return "a setting takes a value, not a wire";
    if (!typesFit(from.port.type, to.port.type)) return `${shortType(from.port.type)} doesn't fit ${shortType(to.port.type)}`;
    if (from.node.kind === "state" && to.node.kind === "state") return "state can't wire to state";
    if (to.node.kind === "state" && graph.wires.some((w) => w.to.node === STATE && w.to.port === to.port.name)) return "one wire sets a state field";
  }
  if (!from.port.add && !to.port.add && graph.wires.some((w) => w.from.node === from.node.id && w.from.port === from.port.name && w.to.node === to.node.id && w.to.port === to.port.name)) {
    return "already wired";
  }
  return undefined;
}

/** Can `to` be reached from `from` over execution wires? */
function reaches(view: View, from: string, to: string): boolean {
  const seen = new Set<string>([from]);
  const todo = [from];
  while (todo.length) {
    const n = todo.pop()!;
    if (n === to) return true;
    for (const w of view.wires) {
      if (w.exec && w.from.id === n && !seen.has(w.to.id)) {
        seen.add(w.to.id);
        todo.push(w.to.id);
      }
    }
  }
  return false;
}

/** Add the wire. A "+" end gets a new port name. */
export function connect(graph: Graph, from: End, to: End): Graph {
  const wire: GraphWire = {
    from: { node: from.node.id, port: from.port.add ? freePort(from.node, "out") : from.port.name },
    to: { node: to.node.id, port: to.port.add ? freePort(to.node, "in") : to.port.name },
  };
  return { ...graph, wires: [...graph.wires, wire] };
}

/** What a typed-in value means: JSON when it reads as JSON (5, true, [1], {"a":1}, "x"), else the text itself. */
export function parseValue(text: string, type?: string): Json | undefined {
  if (text === "") return undefined;
  if (type === "string" || type === "text") return text;
  try {
    return JSON.parse(text) as Json;
  } catch {
    return text;
  }
}

/** The text that parseValue turns back into this value. */
export function showValue(v: Json | undefined, type?: string): string {
  if (v === undefined) return "";
  if (typeof v !== "string") return JSON.stringify(v);
  if (type === "string" || type === "text") return v;
  try {
    JSON.parse(v);
    return JSON.stringify(v); // "5" the text, not 5 the number
  } catch {
    return v;
  }
}

/** The settings a flow node keeps in `values`, which aren't inputs. */
export const flowSettings = (type: string): string[] => {
  const k = FLOW_PORTS[type]?.kind;
  return k === "router" ? ["routes"] : k === "join" ? ["mode"] : k === "for_each" ? ["concurrency"] : [];
};

// ---------- undo ----------

export interface History {
  past: Graph[];
  now: Graph;
  future: Graph[];
}
const KEEP = 200;
export const startHistory = (graph: Graph): History => ({ past: [], now: graph, future: [] });
export function commit(h: History, graph: Graph): History {
  if (graph === h.now) return h;
  return { past: [...h.past.slice(-KEEP + 1), h.now], now: graph, future: [] };
}
export function undo(h: History): History {
  const prev = h.past.at(-1);
  return prev ? { past: h.past.slice(0, -1), now: prev, future: [h.now, ...h.future] } : h;
}
export function redo(h: History): History {
  const next = h.future[0];
  return next ? { past: [...h.past, h.now], now: next, future: h.future.slice(1) } : h;
}

// ---- {{ refs: what a text field may read, and typing one ----

export interface RefChoice {
  /** "find.record": what goes between the braces. */
  ref: string;
  type: string | undefined;
  /** The node's title, to say where it comes from. */
  from: string;
  /** A key seen in the node's output in the last run, not one its type names: a later run may not have it. */
  seen?: boolean;
}

/** What a run's nodes gave: node id -> output port -> each path seen inside the port's value -> its type. */
export type Seen = Map<string, Map<string, Map<string, string>>>;

const SEEN_DEPTH = 2;
const SEEN_MAX = 40;
const kindOf = (v: Json): string | undefined => (v === null ? undefined : Array.isArray(v) ? "list" : typeof v === "object" ? "object" : typeof v);

/**
 * The keys inside each node's record-shaped outputs in a run's journal, two levels deep and at most 40 a port, so the
 * {{ list can offer `moved.after.title` when `after`'s type names no fields. Keys that can't be a path (a dot, a space,
 * a brace) are left out; outputs kept as a blob aren't read.
 */
export function seenPaths(events: readonly JournalEntry[]): Seen {
  const nodeOf = new Map<string, string>();
  const out: Seen = new Map();
  for (const e of events) {
    if (e.type === "step_started") nodeOf.set(e.step, e.node);
    if (e.type !== "step_done" || typeof (e.outputs as { blob?: unknown }).blob === "string") continue;
    const node = nodeOf.get(e.step);
    if (!node) continue;
    const ports = out.get(node) ?? out.set(node, new Map()).get(node)!;
    for (const [port, v] of Object.entries(e.outputs as Record<string, Json>)) {
      if (kindOf(v) !== "object") continue;
      const paths = ports.get(port) ?? ports.set(port, new Map()).get(port)!;
      const walk = (o: Record<string, Json>, prefix: string, depth: number) => {
        for (const [k, x] of Object.entries(o)) {
          if (paths.size >= SEEN_MAX) return;
          const t = kindOf(x);
          if (!/^[^.\s{}]+$/.test(k) || !t) continue;
          if (!paths.has(prefix + k)) paths.set(prefix + k, t);
          if (t === "object" && depth < SEEN_DEPTH) walk(x as Record<string, Json>, `${prefix}${k}.`, depth + 1);
        }
      };
      walk(v as Record<string, Json>, "", 1);
    }
  }
  return out;
}

/**
 * The outputs a {{ ref }} in `id`'s text may read: the data outputs of every node that runs before it (upstream over
 * execution wires), of value nodes (they run when read), and state fields. Only these pass the check, so a pick never
 * fails it. Nearest node first, each node's outputs as it shows them. A port whose type names its fields offers them as
 * paths; else one whose fieldsFor fits its node's `known` values (a record under a picked collection) offers those;
 * else the keys seen in the `last` run's output, if any.
 */
export function refChoices(view: View, id: string, last?: Seen, known?: (node: string) => Record<string, Json>): RefChoice[] {
  const back = new Map<string, string[]>();
  for (const w of view.wires) if (w.exec) (back.get(w.to.id) ?? back.set(w.to.id, []).get(w.to.id)!).push(w.from.id);
  const order: string[] = [];
  const seen = new Set([id]);
  for (let todo = [id]; todo.length; ) {
    const next: string[] = [];
    for (const n of todo) for (const f of back.get(n) ?? []) if (!seen.has(f)) seen.add(f), order.push(f), next.push(f);
    todo = next;
  }
  for (const v of view.nodes) if (v.kind === "value" && v.id !== id && !seen.has(v.id)) order.push(v.id);
  // What runs inside a For each has a value only inside it, as do its item and index: offer those to its body alone.
  const bodies = view.nodes.filter((v) => v.flow === "for_each").map((v) => ({ f: v.id, body: bodyOf(view, v.id) }));
  const out: RefChoice[] = [];
  for (const n of order) {
    const v = view.byId.get(n);
    if (bodies.some((b) => b.body.has(n) && !b.body.has(id))) continue;
    const iter = bodies.some((b) => b.f === n && !b.body.has(id));
    for (const p of v?.outs ?? []) {
      if (p.exec || p.add || (iter && (p.name === "item" || p.name === "index"))) continue;
      out.push({ ref: `${n}.${p.name}`, type: p.type, from: v!.title });
      // a record-shaped port whose type lists its fields: each field is a path into it
      const typed = typeFields(p.type);
      const fields = typed.length ? typed : p.fieldsFor && known ? fieldsFor(p.fieldsFor, known(n)) : [];
      for (const f of fields) out.push({ ref: `${n}.${p.name}.${f.name}`, type: f.type, from: v!.title });
      if (!fields.length) for (const [path, type] of last?.get(n)?.get(p.name) ?? []) out.push({ ref: `${n}.${p.name}.${path}`, type, from: v!.title, seen: true });
    }
  }
  const state = view.byId.get(STATE);
  for (const p of state?.outs ?? []) if (!p.exec && !p.add) out.push({ ref: `${STATE}.${p.name}`, type: p.type, from: "State" });
  return out;
}

/** The fields an `object<title:string,status:string>` type lists (none for any other type). */
export function typeFields(type: string | undefined): { name: string; type: string | undefined }[] {
  const m = /^object<(.*)>$/.exec(type ?? "");
  if (!m) return [];
  const out: { name: string; type: string | undefined }[] = [];
  let depth = 0;
  let part = "";
  for (const ch of `${m[1]},`) {
    if (ch === "," && depth === 0) {
      const [name, ...t] = part.split(":");
      if (name!.trim()) out.push({ name: name!.trim(), type: t.join(":").trim() || undefined });
      part = "";
      continue;
    }
    if (ch === "<") depth++;
    else if (ch === ">") depth--;
    part += ch;
  }
  return out;
}

/**
 * The nodes in For each `f`'s body: reached from its "each" without leaving through its Collect. The Collect itself
 * isn't: what it gives is read after the loop.
 */
function bodyOf(view: View, f: string): Set<string> {
  const out = new Map<string, VWire[]>();
  for (const w of view.wires) if (w.exec) (out.get(w.from.id) ?? out.set(w.from.id, []).get(w.from.id)!).push(w);
  const body = new Set<string>();
  const seen = new Set<string>();
  const todo: [string, number][] = (out.get(f) ?? []).filter((w) => w.fromPort.name === "each").map((w) => [w.to.id, 0]);
  while (todo.length) {
    const [n, depth] = todo.pop()!;
    if (seen.has(`${n}:${depth}`)) continue;
    seen.add(`${n}:${depth}`);
    const v = view.byId.get(n);
    if (!(v?.flow === "collect" && depth === 0)) body.add(n);
    for (const w of out.get(n) ?? []) {
      // a nested For each's each goes one body deeper; a Collect's then comes one out (out of f's at depth 0)
      const d = v?.flow === "for_each" && w.fromPort.name === "each" ? depth + 1 : v?.flow === "collect" && w.fromPort.name === "then" ? depth - 1 : depth;
      if (d >= 0) todo.push([w.to.id, d]);
    }
  }
  return body;
}

/** The ref being typed at `caret`: an open {{ with no }} yet, and what's after it. */
export function openRef(text: string, caret: number): { start: number; query: string } | undefined {
  const m = /\{\{\s*([^{}\s]*)$/.exec(text.slice(0, caret));
  return m ? { start: m.index, query: m[1]! } : undefined;
}

/** Choices that fit what's typed: those starting with it first, then those containing it. */
/** What a {{ ref list row shows: typed up to a dot ({{ moved.record.), only what's left to pick (.state, .assignees),
 *  not the part already written, again on every row (James, ch_90837 [95039]). */
export function refTail(ref: string, query: string): string {
  const stem = query.includes(".") ? query.slice(0, query.lastIndexOf(".")) : "";
  return stem && ref.startsWith(`${stem}.`) ? ref.slice(stem.length) : ref;
}

export function matchRefs(choices: RefChoice[], query: string): RefChoice[] {
  const q = query.toLowerCase();
  if (!q) return choices;
  const starts = choices.filter((c) => c.ref.toLowerCase().startsWith(q));
  return [...starts, ...choices.filter((c) => !starts.includes(c) && c.ref.toLowerCase().includes(q))];
}

/**
 * Put `{{ ref }}` where the open {{ is, keeping a }} already typed after the caret. Gives the text and the new caret.
 * In an object or list value (`json`), a ref where a value goes is put in as a JSON string, `"{{ ref }}"`, and with
 * nothing after the caret the text is closed (the string, then each object and list), so it is a whole value at once.
 */
export function insertRef(text: string, caret: number, start: number, ref: string, json?: JsonSpot): { text: string; caret: number } {
  const rest = text.slice(caret).replace(/^[^{}\s]*\s*\}\}/, "");
  const put = json?.at === "value" ? `"{{ ${ref} }}"` : `{{ ${ref} }}`;
  const close = json && !rest.trim() ? json.close : "";
  return { text: text.slice(0, start) + put + close + rest, caret: start + put.length };
}

/** Where a place in an object or list value's JSON text is: a key, inside a string value, or where a value goes. */
export interface JsonSpot {
  at: "key" | "string" | "value";
  /** What closes the text from there: the open string's quote, then each open object and list, innermost first. */
  close: string;
}

/**
 * Where `pos` is in JSON text that is being typed (it need not be whole yet): undefined for text that isn't an
 * object or list (it doesn't start with { or [). A ref goes in a value at any depth, never in a key: the engine
 * fills a value's strings and never its keys.
 */
export function jsonSpot(text: string, pos: number): JsonSpot | undefined {
  const t = text.slice(0, pos);
  if (!/^\s*[[{]/.test(t)) return undefined;
  const open: string[] = [];
  let str: false | "key" | "string" = false;
  let esc = false;
  let key = false; // the next thing in the object is a key
  for (const c of t) {
    if (str) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') str = false;
    } else if (c === '"') str = key ? "key" : "string";
    else if (c === "{") open.push("}"), (key = true);
    else if (c === "[") open.push("]"), (key = false);
    else if (c === "}" || c === "]") open.pop(), (key = false);
    else if (c === ":") key = false;
    else if (c === ",") key = open.at(-1) === "}";
  }
  const close = [...open].reverse().join("");
  if (str) return { at: str, close: `"${close}` };
  return { at: key ? "key" : "value", close };
}

// ---- a port's picker: the values its type offers ----

/**
 * The choices the text in the field narrows to: labels that start with it, then labels or values that have it, then
 * those whose detail alone has it. Text that is a choice's value or label (or none) shows them all.
 */
export function matchChoices(choices: PortChoice[], text: string): PortChoice[] {
  const t = text.trim();
  const q = t.toLowerCase();
  if (!q || choices.some((c) => c.value === t || c.label === t)) return choices;
  const has = (x: string | undefined) => !!x && x.toLowerCase().includes(q);
  const starts = choices.filter((c) => c.label.toLowerCase().startsWith(q));
  const named = choices.filter((c) => !starts.includes(c) && (has(c.label) || has(c.value)));
  return [...starts, ...named, ...choices.filter((c) => !starts.includes(c) && !named.includes(c) && has(c.detail))];
}

/** "just now", "5 min ago", "3 h ago", "2 d ago". */
export function ago(at: number, now: number): string {
  const s = Math.max(0, now - at) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

/** A port's name for a pattern variable, as Connect's JSON names a field (contract.rs json_name): "pull_request" → "pullRequest". */
const jsonName = (v: string) => v.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

/**
 * The full name a resource's value node makes from its values, as the engine does (contract.rs Resource.name_from): its
 * own (an id, or already its full name) under its parents (each an id or a full name). Undefined: one is missing.
 */
export function resourceName(pattern: string, values: Record<string, Json>): string | undefined {
  const parts = pattern.split("/");
  const varOf = (p: string) => (p.startsWith("{") && p.endsWith("}") ? p.slice(1, -1) : undefined);
  const vars = parts.map(varOf).filter((v): v is string => !!v);
  const parse = (upTo: number, name: string): Map<string, string> | undefined => {
    const want = parts.slice(0, upTo), got = name.split("/");
    if (want.length !== got.length) return undefined;
    const out = new Map<string, string>();
    for (const [i, p] of want.entries()) {
      const v = varOf(p);
      if (v && got[i]) out.set(v, got[i]!);
      else if (v || p !== got[i]) return undefined;
    }
    return out;
  };
  const text = (v: string) => (typeof values[jsonName(v)] === "string" && (values[jsonName(v)] as string).trim()) || undefined;
  const own = vars.at(-1);
  const given = own && text(own);
  if (!own || !given) return undefined;
  if (parse(parts.length, given)) return given;
  const known = new Map<string, string>();
  for (const v of vars.slice(0, -1)) {
    const t = text(v);
    if (!t) continue;
    const all = parse(parts.indexOf(`{${v}}`) + 1, t);
    if (all) for (const [k, x] of all) known.set(k, x);
    else known.set(v, t);
  }
  known.set(own, given);
  const filled = parts.map((p) => {
    const v = varOf(p);
    const x = v ? known.get(v) : p;
    return x && !(v && x.includes("/")) ? x : undefined;
  });
  return filled.every((x) => x !== undefined) ? filled.join("/") : undefined;
}

/**
 * A node's values as its pickers know them, each wired input read through its wire when the editor can know what the
 * wire will carry: a resource's value node gives its full name, made from its pattern and its own values (a Column
 * under a wired Board, in turn), and a value node's own setting gives its value (a Space node's space). So a Collection
 * whose space is wired from a Space node offers that space's collections. A wire from anything else is known only when
 * the run fills it in, so that input has no value here.
 */
export function knownValues(graph: Graph, id: string, lookup: (type: string) => NodeTypeInfo | undefined, seen: Set<string> = new Set()): Record<string, Json> {
  const node = graph.nodes.find((n) => n.id === id);
  const out: Record<string, Json> = { ...(node?.values ?? {}) };
  if (seen.has(id)) return out;
  seen.add(id);
  for (const w of graph.wires) {
    if (w?.to?.node !== id || typeof w.to.port !== "string") continue;
    const src = graph.nodes.find((n) => n.id === w.from?.node);
    const type = src && src.id !== id ? lookup(src.type) : undefined;
    let v: Json | undefined;
    if (type?.kind === "value" && type.resource && type.outputs.some((o) => o.name === w.from.port && !o.execution)) v = resourceName(type.resource.pattern, knownValues(graph, src!.id, lookup, new Set(seen)));
    else if (type?.kind === "value" && type.inputs.some((p) => p.setting && !p.execution && p.name === w.from.port)) v = src!.values?.[w.from.port];
    if (typeof v === "string" && v.trim() && !v.includes("{{")) out[w.to.port] = v.trim();
    else delete out[w.to.port];
  }
  return out;
}

/**
 * The choices on offer now: those with no `for`, and those whose `for` input holds its value. A value that is an id
 * where the choice names a full name ("b1" for "boards/b1") holds it too: a resource's input takes either.
 */
export function choicesFor(choices: PortChoice[] | undefined, values: Record<string, Json> | undefined): PortChoice[] {
  return (choices ?? []).filter((c) => !c.for || holds(values?.[c.for.port], c.for.value));
}
const holds = (v: Json | undefined, want: string) => v === want || (typeof v === "string" && !!v && !v.includes("/") && want.endsWith(`/${v}`));

/** A port's fields now (PortSpec.fieldsFor): the first entry whose input holds its value, as choicesFor reads `for`. */
export function fieldsFor(list: PortFieldsFor[] | undefined, values: Record<string, Json> | undefined): { name: string; type: string | undefined }[] {
  return (list ?? []).find((f) => holds(values?.[f.for.port], f.for.value))?.fields.map((f) => ({ name: f.name, type: f.type })) ?? [];
}

const PLAIN = new Set(["", "string", "number", "boolean", "list", "object", "json", "any"]);
/** A port that holds a thing (a session, a space, a record): pick one or wire one, never type it. Plain types with choices take typed text too. */
export const pickOnly = (type: string | undefined, choices: PortChoice[] | undefined): boolean => !!choices?.length && !PLAIN.has((type ?? "").split("<")[0]!);

/** `text` split around the first place `query` is in it (any case), for bolding the match. */
export function marked(text: string, query: string): [string, string, string] {
  const i = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1;
  return i < 0 ? [text, "", ""] : [text.slice(0, i), text.slice(i, i + query.length), text.slice(i + query.length)];
}

/**
 * What an empty field says. A required one asks for a value; one whose step fills a default (PortSpec.default) shows that
 * default greyed, as the value it will use ("primary · default"), so nothing a node does is hidden; else "no value".
 */
export const emptySays = (p: { required: boolean; default?: { label: string } }, needs: string): string => (p.required ? needs : p.default?.label ? `${p.default.label}${DEFAULT_MARK}` : "no value");
export const DEFAULT_MARK = " · default";
export const usesDefault = (placeholder: string) => placeholder.endsWith(DEFAULT_MARK);
