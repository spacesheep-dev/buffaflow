// Where each wire runs. A data wire is one curve from pin to pin, painted under the nodes and the run-order wires
// (canvas.tsx), so it may pass behind a box. A run-order wire is one curve when its way is clear; any other keeps out
// of the boxes: it leaves to the right, runs down the gutter beside its node, crosses in a gap between rows and comes
// in from the left, with rounded corners. Wires that share a gutter or a gap each take a lane of their own. A graph in
// one column (a phone's) routes its data wires that way too: a curve over a stacked column can't be followed.
import type { VNode, VWire } from "./model.ts";

/** How far a pin's stub runs before the wire may turn. */
export const STUB = 14;
/** Between two wires side by side. */
export const LANE = 6;
/** How near a wire may pass a box. */
const CLEAR = 8;
const RADIUS = 9;
const CELL = 256;
const LANES = 6;

const r = (n: number) => Math.round(n * 10) / 10;

/** A wire's curve between two pins, as an SVG path: leaves to the right, arrives from the left. */
export function wirePath(x1: number, y1: number, x2: number, y2: number): string {
  const d = bend(x1, x2);
  return `M${r(x1)},${r(y1)}C${r(x1 + d)},${r(y1)} ${r(x2 - d)},${r(y2)} ${r(x2)},${r(y2)}`;
}
// a wire back to the left leaves and enters with a short stub and stays between its two nodes: its curve bulges at most
// a quarter of its bend past either end, so no loop out past them
const bend = (x1: number, x2: number) => (x2 < x1 ? 3 * STUB : Math.max(36, Math.min(160, (x2 - x1) / 2)));

/** Corner to corner, each corner rounded. */
export function roundedPath(points: [number, number][]): string {
  const p = points.filter((q, i) => i === 0 || q[0] !== points[i - 1]![0] || q[1] !== points[i - 1]![1]);
  // a point on the straight line between its neighbours is no corner
  for (let i = p.length - 2; i > 0; i--) {
    const [a, b, c] = [p[i - 1]!, p[i]!, p[i + 1]!];
    if ((a[0] === b[0] && b[0] === c[0]) || (a[1] === b[1] && b[1] === c[1])) p.splice(i, 1);
  }
  let d = `M${r(p[0]![0])},${r(p[0]![1])}`;
  for (let i = 1; i < p.length - 1; i++) {
    const [a, b, c] = [p[i - 1]!, p[i]!, p[i + 1]!];
    const la = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const lc = Math.hypot(c[0] - b[0], c[1] - b[1]);
    const k = Math.min(RADIUS, la / 2, lc / 2);
    const ax = b[0] + ((a[0] - b[0]) / la) * k;
    const ay = b[1] + ((a[1] - b[1]) / la) * k;
    const cx = b[0] + ((c[0] - b[0]) / lc) * k;
    const cy = b[1] + ((c[1] - b[1]) / lc) * k;
    d += `L${r(ax)},${r(ay)}Q${r(b[0])},${r(b[1])} ${r(cx)},${r(cy)}`;
  }
  const z = p[p.length - 1]!;
  return `${d}L${r(z[0])},${r(z[1])}`;
}

/** The boxes, findable by place. */
class Boxes {
  private cells = new Map<number, number[]>();
  private seen: Uint32Array;
  private stamp = 0;
  readonly nodes: VNode[];
  constructor(nodes: VNode[]) {
    this.nodes = nodes;
    this.seen = new Uint32Array(nodes.length);
    nodes.forEach((n, i) => {
      if (!Number.isFinite(n.x + n.y + n.w + n.h)) return;
      for (let cx = Math.floor((n.x - CLEAR) / CELL); cx <= Math.floor((n.x + n.w + CLEAR) / CELL); cx++)
        for (let cy = Math.floor((n.y - CLEAR) / CELL); cy <= Math.floor((n.y + n.h + CLEAR) / CELL); cy++) {
          const k = cx * 65537 + cy;
          const l = this.cells.get(k);
          if (l) l.push(i);
          else this.cells.set(k, [i]);
        }
    });
  }
  /** Whether the rectangle touches a box, each grown by `pad`. */
  hits(xa: number, ya: number, xb: number, yb: number, pad = CLEAR): number {
    const x0 = Math.min(xa, xb), x1 = Math.max(xa, xb), y0 = Math.min(ya, yb), y1 = Math.max(ya, yb);
    // a place that is no number, or a node dragged a world away: nothing to search, and no loop over empty cells
    if (!(x1 - x0 < CELL * 2048 && y1 - y0 < CELL * 2048)) return 0;
    const stamp = ++this.stamp;
    for (let cx = Math.floor(x0 / CELL); cx <= Math.floor(x1 / CELL); cx++)
      for (let cy = Math.floor(y0 / CELL); cy <= Math.floor(y1 / CELL); cy++) {
        const l = this.cells.get(cx * 65537 + cy);
        if (!l) continue;
        for (const i of l) {
          if (this.seen[i] === stamp) continue;
          this.seen[i] = stamp;
          const n = this.nodes[i]!;
          if (x1 > n.x - pad && x0 < n.x + n.w + pad && y1 > n.y - pad && y0 < n.y + n.h + pad) return 1;
        }
      }
    return 0;
  }
}

interface Run {
  a: number;
  b: number;
  key: string;
}
/** The lanes taken so far: straight runs by the line they are on, so two wires don't draw as one. */
class Taken {
  private v = new Map<number, Run[]>();
  private h = new Map<number, Run[]>();
  private over(m: Map<number, Run[]>, at: number, a: number, b: number, key: string): number {
    const l = m.get(Math.round(at));
    if (!l) return 0;
    const lo = Math.min(a, b), hi = Math.max(a, b);
    let n = 0;
    for (const s of l) if (s.key !== key && hi > s.a + 1 && lo < s.b - 1) n++;
    return n;
  }
  private add(m: Map<number, Run[]>, at: number, a: number, b: number, key: string): void {
    if (a === b) return;
    const k = Math.round(at);
    const run = { a: Math.min(a, b), b: Math.max(a, b), key };
    const l = m.get(k);
    if (l) l.push(run);
    else m.set(k, [run]);
  }
  overV = (x: number, a: number, b: number, key: string) => this.over(this.v, x, a, b, key);
  overH = (y: number, a: number, b: number, key: string) => this.over(this.h, y, a, b, key);
  addV = (x: number, a: number, b: number, key: string) => this.add(this.v, x, a, b, key);
  addH = (y: number, a: number, b: number, key: string) => this.add(this.h, y, a, b, key);
}

function clearCurve(boxes: Boxes, x1: number, y1: number, x2: number, y2: number): boolean {
  const d = bend(x1, x2);
  let px = x1 + 4, py = y1;
  for (let i = 1; i <= 12; i++) {
    const t = i / 12, u = 1 - t;
    const x = i === 12 ? x2 - 4 : u * u * u * x1 + 3 * u * u * t * (x1 + d) + 3 * u * t * t * (x2 - d) + t * t * t * x2;
    const y = u * u * u * y1 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y2;
    if (boxes.hits(px, py, x, y, 3)) return false;
    px = x;
    py = y;
  }
  return true;
}

function routeOne(w: VWire, boxes: Boxes, taken: Taken, column: boolean): string {
  const x1 = w.from.x + w.fromPort.dx, y1 = w.from.y + w.fromPort.dy;
  const x2 = w.to.x + w.toPort.dx, y2 = w.to.y + w.toPort.dy;
  if (!w.exec && !column) return wirePath(x1, y1, x2, y2);
  // a curve for a wire to a neighbour; one that would cross the canvas on a long slant goes round instead
  if (x2 - x1 >= STUB * 2 && Math.abs(y2 - y1) <= Math.max(140, (x2 - x1) * 1.2) && clearCurve(boxes, x1, y1, x2, y2)) return wirePath(x1, y1, x2, y2);

  const from = `${w.from.id}>${w.fromPort.name}`; // wires out of one pin share its lane: they are one value
  const to = `${w.to.id}<${w.toPort.name}`;
  // the gutters are a stub out from the boxes' edges, not the pins: a hexagon's pins sit inside its box, on its slanted sides
  const g1 = w.from.x + w.from.w + STUB, g2 = w.to.x - STUB;
  // the gap to cross in: level with either pin when the wire runs forward, else just above or below a box in its way
  const gaps = new Set<number>(); // boxes in a row give the same gaps
  if (g2 >= g1) gaps.add(y1).add(y2);
  const lo = Math.min(g1, g2) - CLEAR, hi = Math.max(g1, g2) + CLEAR;
  for (const n of boxes.nodes) {
    if (n.x + n.w < lo || n.x > hi) continue;
    for (let l = 0; l < 4; l++) gaps.add(n.y - CLEAR - 2 - l * LANE).add(n.y + n.h + CLEAR + 2 + l * LANE);
  }
  const ys = [...gaps];
  // as short as it can be; of two as short, the one that crosses nearer where it is going, so the long run is
  // beside the node it left
  const length = (y: number) => Math.abs(y1 - y) + Math.abs(y - y2) + Math.abs(y - y2) * 0.01;
  ys.sort((a, b) => length(a) - length(b));
  let gy = ys[0] ?? y1;
  let best = Infinity;
  for (const y of ys) {
    const base = length(y);
    if (base >= best) break;
    const blocked = (y === y1 ? 0 : boxes.hits(g1, y1, g1, y)) + boxes.hits(g1, y, g2, y) + (y === y2 ? 0 : boxes.hits(g2, y, g2, y2));
    const cost = base + blocked * 4000 + taken.overH(y, g1, g2, from) * 60;
    if (cost < best) (best = cost), (gy = y);
  }
  // a lane in each gutter
  const lane = (x: number, step: number, a: number, b: number, key: string): number => {
    if (a === b) return x;
    for (let l = 0; l < LANES; l++) {
      const at = x + l * step;
      if (!taken.overV(at, a, b, key) && !boxes.hits(at, a, at, b)) return at;
    }
    return x;
  };
  let a = lane(g1, LANE, y1, gy, from);
  let b = lane(g2, -LANE, gy, y2, to);
  if (gy === y1) a = b;
  else if (gy === y2) b = a;
  taken.addV(a, y1, gy, from);
  taken.addV(b, gy, y2, to);
  taken.addH(gy, a, b, from);
  return roundedPath([[x1, y1], [a, y1], [a, gy], [b, gy], [b, y2], [x2, y2]]);
}

/** A path for every wire, set on it as `d`. With `only`, just the wires of those nodes (while one is dragged). */
export function routeWires(nodes: VNode[], wires: VWire[], only?: (w: VWire) => boolean): void {
  const boxes = new Boxes(nodes);
  const taken = new Taken();
  const column = new Set(nodes.filter((n) => n.node).map((n) => n.x)).size === 1;
  for (const w of wires) if (!only || only(w)) w.d = routeOne(w, boxes, taken, column);
}
