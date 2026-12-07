// Left to right, by itself: for a graph nobody has arranged. Columns by how far a node is from the start over any
// wire, rows ordered so wires cross less, values pulled next to what reads them. Pure and the same every time.
import type { Graph } from "@graph-engine/core";
import { STATE, type Point, type VNode } from "./model.ts";

export const COL_GAP = 84;
export const ROW_GAP = 26;

/** A place for every box, keyed by node id. */
export function autoLayout(graph: Graph, nodes: VNode[]): Map<string, Point> {
  const ids = new Map(nodes.map((n, i) => [n.id, i]));
  const out: number[][] = nodes.map(() => []);
  const back: number[][] = nodes.map(() => []);
  for (const w of graph.wires) {
    const a = ids.get(w?.from?.node);
    const b = ids.get(w?.to?.node);
    // state is read and written everywhere: its wires say nothing about order
    if (a === undefined || b === undefined || a === b || w.from.node === STATE || w.to.node === STATE) continue;
    if (!out[a]!.includes(b)) out[a]!.push(b);
  }
  // drop the wires that close a loop, so columns are well defined
  const colour = new Uint8Array(nodes.length);
  for (let root = 0; root < nodes.length; root++) {
    if (colour[root]) continue;
    const stack: [number, number][] = [[root, 0]];
    colour[root] = 1;
    while (stack.length) {
      const top = stack[stack.length - 1]!;
      const t = out[top[0]]![top[1]];
      if (t === undefined) {
        colour[top[0]] = 2;
        stack.pop();
      } else if (colour[t] === 1) out[top[0]]!.splice(top[1], 1);
      else {
        top[1]++;
        if (!colour[t]) {
          colour[t] = 1;
          stack.push([t, 0]);
        }
      }
    }
  }
  out.forEach((l, a) => l.forEach((b) => back[b]!.push(a)));

  // columns: the longest way in
  const col = new Int32Array(nodes.length);
  const left = back.map((l) => l.length);
  const todo: number[] = [];
  left.forEach((n, i) => n === 0 && todo.push(i));
  const topo: number[] = [];
  for (let qi = 0; qi < todo.length; qi++) {
    const a = todo[qi]!;
    topo.push(a);
    for (const b of out[a]!) {
      col[b] = Math.max(col[b]!, col[a]! + 1);
      if (--left[b]! === 0) todo.push(b);
    }
  }
  // a node nothing leads to (a value, a stray node) sits just before the first thing it feeds
  for (let k = topo.length - 1; k >= 0; k--) {
    const a = topo[k]!;
    if (back[a]!.length === 0 && out[a]!.length > 0 && nodes[a]!.kind !== "event") col[a] = Math.max(0, Math.min(...out[a]!.map((b) => col[b]!)) - 1);
  }
  const stateAt = ids.get(STATE);
  if (stateAt !== undefined) col[stateAt] = 0;

  const cols: number[][] = [];
  nodes.forEach((_, i) => (cols[col[i]!] ??= []).push(i));
  for (let c = 0; c < cols.length; c++) cols[c] ??= [];

  // rows: each node at the mean row of what it is wired to, a few sweeps each way
  const row = new Float64Array(nodes.length);
  cols.forEach((l) => l.forEach((n, i) => (row[n] = i)));
  const sweep = (list: number[], near: number[][]): void => {
    const key = new Map<number, number>();
    for (const n of list) {
      const ns = near[n]!;
      key.set(n, ns.length ? ns.reduce((s, m) => s + row[m]!, 0) / ns.length : row[n]!);
    }
    list.sort((a, b) => key.get(a)! - key.get(b)! || a - b);
    list.forEach((n, i) => (row[n] = i));
  };
  for (let pass = 0; pass < 4; pass++) {
    for (let c = 1; c < cols.length; c++) sweep(cols[c]!, back);
    for (let c = cols.length - 2; c >= 0; c--) sweep(cols[c]!, out);
  }
  if (stateAt !== undefined) {
    const l = cols[0]!;
    l.splice(l.indexOf(stateAt), 1);
    l.push(stateAt); // under the start
  }

  // places: columns as wide as their widest node, each centred on the same line
  const at = new Map<string, Point>();
  let x = 0;
  for (const list of cols) {
    if (!list.length) continue;
    const width = Math.max(...list.map((n) => nodes[n]!.w));
    const height = list.reduce((s, n) => s + nodes[n]!.h, 0) + ROW_GAP * (list.length - 1);
    let y = -height / 2;
    for (const n of list) {
      at.set(nodes[n]!.id, { x, y: Math.round(y) });
      y += nodes[n]!.h + ROW_GAP;
    }
    x += width + COL_GAP;
  }
  return at;
}

/** Places for the nodes that have none: the whole layout when none do, else a row under what is placed. */
export function missingPlaces(graph: Graph, nodes: VNode[]): Map<string, Point> {
  const placed = nodes.filter((n) => n.node?.at);
  const loose = nodes.filter((n) => !n.node?.at);
  if (!loose.length) return new Map();
  if (!placed.length) return autoLayout(graph, nodes);
  const at = new Map<string, Point>();
  let x = Math.min(...placed.map((n) => n.node!.at!.x));
  const y = Math.max(...placed.map((n) => n.node!.at!.y + n.h)) + ROW_GAP * 2;
  for (const n of loose) {
    at.set(n.id, { x, y });
    x += n.w + COL_GAP / 2;
  }
  return at;
}
