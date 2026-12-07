// A read-only graph view: nodes with their ports, execution wires solid, data wires dashed, each node coloured by
// its state on a run. A stand-in until the editor's canvas (packages/ui/src/graph/) lands with the same props.
import type {
  Graph,
  GraphNode,
  GraphProblem,
  NodeTypeInfo,
  PortSpec,
  StepView,
} from "@graph-engine/core";
import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";

export interface GraphCanvasProps {
  graph: Graph;
  /** The host's node types, for ports and which are execution ports. [] draws ports from the wires alone. */
  types: NodeTypeInfo[];
  /** "view" and "run" never change the graph; this stand-in draws "edit" as "view". */
  mode?: "view" | "edit" | "run";
  /** Run mode: each node's state, which colours it. */
  states?: Record<string, StepView["status"]>;
  /** A node id, outlined. */
  selected?: string;
  /** undefined: the background was clicked. */
  onSelect?: (node: string | undefined) => void;
  phone?: boolean;
  onChange?: (graph: Graph) => void;
  onSave?: (graph: Graph) => Promise<GraphProblem[] | void>;
}

/** The stand-in's styles live in styles.css; the editor's canvas brings its own. */
export const graphCss = "";

const W = 196;
const HEAD = 38;
const ROW = 20;
const GAP_X = 72;
const GAP_Y = 28;
const PAD = 24;

/** Port names that carry execution when the host doesn't say. */
const EXEC_NAMES = new Set([
  "run",
  "in",
  "then",
  "failed",
  "each",
  "done",
  "timeout",
  "next",
  "yes",
  "no",
  "else",
]);

interface Port extends PortSpec {
  exec: boolean;
}
interface Box {
  node: GraphNode;
  type?: NodeTypeInfo;
  x: number;
  y: number;
  h: number;
  inputs: Port[];
  outputs: Port[];
}

export interface Layout {
  boxes: Map<string, Box>;
  width: number;
  height: number;
}

/** Ports from the node's type, plus any port a wire names that the type doesn't list. */
function ports(
  node: GraphNode,
  type: NodeTypeInfo | undefined,
  graph: Graph,
  side: "inputs" | "outputs",
): Port[] {
  const out: Port[] = (type?.[side] ?? []).map((p) => ({
    ...p,
    exec: !!p.execution,
  }));
  const seen = new Set(out.map((p) => p.name));
  for (const w of graph.wires) {
    const end = side === "inputs" ? w.to : w.from;
    if (end.node !== node.id || seen.has(end.port)) continue;
    seen.add(end.port);
    // the other end's type may know whether this wire carries execution
    const other = side === "inputs" ? w.from : w.to;
    out.push({
      name: end.port,
      exec: EXEC_NAMES.has(end.port) || EXEC_NAMES.has(other.port),
    });
  }
  // execution ports first, as the engine reads a node: how it starts, then what it takes
  return out.sort((a, b) => Number(b.exec) - Number(a.exec));
}

/** Where each node goes: its saved `at` when every node has one, else columns by distance from the event. */
export function layout(graph: Graph, types: NodeTypeInfo[]): Layout {
  const byName = new Map(types.map((t) => [t.name, t]));
  const boxes = new Map<string, Box>();
  for (const node of graph.nodes) {
    const type = byName.get(node.type);
    const inputs = ports(node, type, graph, "inputs");
    const outputs = ports(node, type, graph, "outputs");
    const h = HEAD + Math.max(inputs.length, outputs.length, 1) * ROW + 8;
    boxes.set(node.id, { node, type, x: 0, y: 0, h, inputs, outputs });
  }

  if (graph.nodes.length && graph.nodes.every((n) => n.at)) {
    const minX = Math.min(...graph.nodes.map((n) => n.at!.x));
    const minY = Math.min(...graph.nodes.map((n) => n.at!.y));
    for (const b of boxes.values()) {
      b.x = PAD + b.node.at!.x - minX;
      b.y = PAD + b.node.at!.y - minY;
    }
  } else {
    // longest path from a node with no incoming wire, so every wire goes left to right
    const into = new Map<string, string[]>();
    for (const w of graph.wires)
      if (w.from.node !== w.to.node)
        into.set(w.to.node, [...(into.get(w.to.node) ?? []), w.from.node]);
    const rank = new Map<string, number>();
    const visiting = new Set<string>();
    const rankOf = (id: string): number => {
      if (rank.has(id)) return rank.get(id)!;
      if (visiting.has(id)) return 0; // a loop: stop here
      visiting.add(id);
      const r =
        Math.max(
          -1,
          ...(into.get(id) ?? []).filter((f) => boxes.has(f)).map(rankOf),
        ) + 1;
      visiting.delete(id);
      rank.set(id, r);
      return r;
    };
    const cols: Box[][] = [];
    for (const b of boxes.values()) (cols[rankOf(b.node.id)] ??= []).push(b);
    let x = PAD;
    for (const col of cols) {
      if (!col) continue;
      let y = PAD;
      for (const b of col) {
        b.x = x;
        b.y = y;
        y += b.h + GAP_Y;
      }
      x += W + GAP_X;
    }
  }
  let width = 0;
  let height = 0;
  for (const b of boxes.values()) {
    width = Math.max(width, b.x + W + PAD);
    height = Math.max(height, b.y + b.h + PAD);
  }
  return { boxes, width, height };
}

const portY = (b: Box, i: number) => b.y + HEAD + i * ROW + ROW / 2;

const STATE: Record<StepView["status"], string> = {
  done: "s-done",
  failed: "s-failed",
  timed_out: "s-failed",
  waiting: "s-waiting",
  running: "s-running",
  not_run: "s-idle",
  skipped: "s-idle",
  cancelled: "s-idle",
};
const STATE_WORD: Record<StepView["status"], string> = {
  done: "Done",
  failed: "Failed",
  timed_out: "Timed out",
  waiting: "Waiting",
  running: "Running",
  not_run: "Not run",
  skipped: "Skipped",
  cancelled: "Stopped",
};

/** The smallest zoom "fit" goes to: below it, port labels drop under 11 px, so the graph scrolls instead. */
const MIN_FIT = 1;

export function GraphCanvas({
  graph,
  types,
  states,
  selected,
  onSelect,
  phone,
}: GraphCanvasProps) {
  const lay = useMemo(() => layout(graph, types), [graph, types]);
  const box = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState<number | "fit">("fit");
  const [fit, setFit] = useState(1);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () =>
      setFit(
        Math.max(
          MIN_FIT,
          Math.min(
            1,
            el.clientWidth / lay.width,
            (el.clientHeight || Infinity) / lay.height,
          ),
        ),
      );
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [lay.width, lay.height]);
  const scale = phone ? 1 : zoom === "fit" ? fit : zoom;
  if (!graph.nodes.length) {
    return (
      <div class="state center">
        <h3>An empty graph</h3>
        <p>This workflow has no nodes yet.</p>
      </div>
    );
  }
  const wires = graph.wires.flatMap((w, i) => {
    const a = lay.boxes.get(w.from.node);
    const b = lay.boxes.get(w.to.node);
    if (!a || !b) return [];
    const ai = a.outputs.findIndex((p) => p.name === w.from.port);
    const bi = b.inputs.findIndex((p) => p.name === w.to.port);
    const exec = a.outputs[ai]?.exec || b.inputs[bi]?.exec;
    const x1 = a.x + W;
    const y1 = portY(a, Math.max(ai, 0));
    const x2 = b.x;
    const y2 = portY(b, Math.max(bi, 0));
    const dx = Math.max(40, Math.abs(x2 - x1) / 2);
    const ran =
      states &&
      states[w.from.node] &&
      states[w.from.node] !== "not_run" &&
      states[w.to.node] &&
      states[w.to.node] !== "not_run";
    return [
      <path
        key={i}
        class={`wire${exec ? " exec" : " data"}${ran ? " ran" : ""}`}
        d={`M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`}
      />,
    ];
  });

  return (
    <div class="canvas-root">
      <div
        class="canvas"
        ref={box}
        role="group"
        aria-label="Workflow graph"
        onClick={(e) =>
          !(e.target as HTMLElement).closest(".gnode,.canvas-zoom") &&
          onSelect?.(undefined)
        }
      >
        <div
          style={{
            width: `${lay.width * scale}px`,
            height: `${lay.height * scale}px`,
          }}
        >
          <div
            class="canvas-in"
            style={{
              width: `${lay.width}px`,
              height: `${lay.height}px`,
              transform: scale === 1 ? undefined : `scale(${scale})`,
            }}
          >
            <svg width={lay.width} height={lay.height} aria-hidden="true">
              {wires}
            </svg>
            {[...lay.boxes.values()].map((b) => {
              const st = states?.[b.node.id];
              const kind =
                b.type?.kind ??
                (b.node.type.startsWith("flow.") ? "flow" : undefined);
              return (
                <button
                  key={b.node.id}
                  class={`gnode${st ? ` ${STATE[st]}` : ""}${selected === b.node.id ? " sel" : ""}${kind ? ` k-${kind}` : ""}`}
                  style={{
                    left: `${b.x}px`,
                    top: `${b.y}px`,
                    width: `${W}px`,
                    height: `${b.h}px`,
                  }}
                  onClick={() => onSelect?.(b.node.id)}
                  aria-pressed={selected === b.node.id}
                  title={`${b.node.label ?? b.node.id} · ${b.node.type}${st ? ` · ${STATE_WORD[st]}` : ""}`}
                >
                  <span class="gh">
                    {st && <span class="dot" />}
                    <b>{b.node.label ?? b.node.id}</b>
                    <span class="gt">{b.node.type}</span>
                  </span>
                  <span class="gp in">
                    {b.inputs.map((p) => (
                      <span key={p.name} class={p.exec ? "exec" : ""}>
                        <i />
                        {p.name}
                      </span>
                    ))}
                  </span>
                  <span class="gp out">
                    {b.outputs.map((p) => (
                      <span key={p.name} class={p.exec ? "exec" : ""}>
                        {p.name}
                        <i />
                      </span>
                    ))}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
      {!phone && (
        <div class="canvas-zoom">
          <button
            class="btn"
            onClick={() =>
              setZoom((z) =>
                Math.max(0.4, +((z === "fit" ? fit : z) - 0.2).toFixed(1)),
              )
            }
            aria-label="Zoom out"
          >
            −
          </button>
          <button
            class="btn"
            onClick={() => setZoom((z) => (z === "fit" ? 1 : "fit"))}
            aria-label={zoom === "fit" ? "Actual size" : "Fit"}
          >
            {zoom === "fit" ? `${Math.round(fit * 100)}%` : "Fit"}
          </button>
          <button
            class="btn"
            onClick={() =>
              setZoom((z) =>
                Math.min(1.6, +((z === "fit" ? fit : z) + 0.2).toFixed(1)),
              )
            }
            aria-label="Zoom in"
          >
            +
          </button>
        </div>
      )}
    </div>
  );
}

/** One state per node for a run: the worst of its steps (a For each's body runs once per item). */
export function nodeStates(
  steps: StepView[],
): Record<string, StepView["status"]> {
  const order: StepView["status"][] = [
    "failed",
    "timed_out",
    "waiting",
    "running",
    "done",
    "cancelled",
    "skipped",
    "not_run",
  ];
  const out: Record<string, StepView["status"]> = {};
  for (const s of steps) {
    const cur = out[s.node];
    if (!cur || order.indexOf(s.status) < order.indexOf(cur))
      out[s.node] = s.status;
  }
  return out;
}

export const GRAPH_STATE_WORD = STATE_WORD;
