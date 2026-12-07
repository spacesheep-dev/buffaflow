// Graphs for the canvas's own page, its stills, its tests and its speed test. Not shipped in the element.
import type { Graph, GraphNode, GraphWire, NodeTypeInfo, StepView } from "@graph-engine/core";

const ex = (...names: string[]) => names.map((name) => ({ name, execution: true }));

/** A few typed node types, as a host would list them. */
export const demoTypes: NodeTypeInfo[] = [
  { name: "github.pr.merged", kind: "event", inputs: [], outputs: [...ex("then"), { name: "title", type: "string" }, { name: "files", type: "list" }, { name: "author", type: "object" }] },
  { name: "ai.summarise", kind: "action", inputs: [...ex("run"), { name: "text", type: "string", required: true }, { name: "words", type: "number" }], outputs: [...ex("then", "failed"), { name: "summary", type: "string" }], timeout: "120s" },
  { name: "ai.review_file", kind: "action", inputs: [...ex("run"), { name: "file", type: "object", required: true }], outputs: [...ex("then", "failed"), { name: "risk", type: "number" }, { name: "note", type: "string" }] },
  { name: "people.ask", kind: "action", inputs: [...ex("run"), { name: "question", type: "string", required: true }, { name: "who", type: "object" }], outputs: [...ex("yes", "no", "timeout", "failed"), { name: "answer", type: "string" }] },
  { name: "slack.post", kind: "action", inputs: [...ex("run"), { name: "channel", type: "string", required: true }, { name: "text", type: "string", required: true }], outputs: [...ex("then", "failed"), { name: "sent", type: "boolean" }] },
  { name: "text.format", kind: "value", inputs: [{ name: "template", type: "string" }, { name: "notes", type: "list" }, { name: "summary", type: "string" }], outputs: [{ name: "text", type: "string" }] },
  { name: "records.find", kind: "value", inputs: [{ name: "query", type: "string" }], outputs: [{ name: "record", type: "object" }] },
];

const n = (id: string, type: string, more: Partial<GraphNode> = {}): GraphNode => ({ id, type, ...more });
const w = (from: string, to: string, more: Partial<GraphWire> = {}): GraphWire => {
  const [fn, fp] = from.split(".") as [string, string];
  const [tn, tp] = to.split(/\.(.*)/) as [string, string];
  return { from: { node: fn, port: fp }, to: { node: tn, port: tp }, ...more };
};

/** "Release notes": every kind of node and wire in one graph a person can read. */
export function demoGraph(placed = false): Graph {
  const g: Graph = {
    version: "3",
    state: [{ name: "last_notes", type: "string", scope: "GRAPH_STATE_SCOPE_EVERY_RUN" }],
    nodes: [
      n("merged", "github.pr.merged", { label: "PR merged" }),
      n("summary", "ai.summarise", { values: { words: 120 }, retry: { maxAttempts: 3 } }),
      n("files", "flow.for_each", { label: "Each file", values: { concurrency: 4 } }),
      n("review", "ai.review_file"),
      n("risky", "flow.router", { label: "Risky?", values: { routes: [{ port: "high", when: { gte: 7 } }] } }),
      n("flag", "slack.post", { label: "Flag it", values: { channel: "#reviews", text: "Look at {{ file }}" } }),
      n("notes", "flow.collect"),
      n("draft", "text.format", { values: { template: "## {{ summary }}" } }),
      n("ok", "people.ask", { label: "Ask the author", values: { question: "Post these notes?" }, timeout: "2d" }),
      n("post", "slack.post", { label: "Post notes", values: { channel: "#releases" } }),
      n("owner", "records.find", { values: { query: "team lead" } }),
    ],
    wires: [
      w("merged.then", "summary.run"),
      w("merged.title", "summary.text"),
      w("summary.then", "files.run"),
      w("merged.files", "files.items"),
      w("files.each", "review.run"),
      w("files.item", "review.file"),
      w("review.then", "risky.run"),
      w("review.risk", "risky.value"),
      w("risky.high", "flag.run", { side: true }),
      w("risky.else", "notes.run"),
      w("risky.high", "notes.run"),
      w("review.note", "notes.value"),
      w("notes.then", "ok.run"),
      w("notes.list", "draft.notes"),
      w("summary.summary", "draft.summary"),
      w("merged.author", "ok.who"),
      w("ok.yes", "post.run"),
      w("draft.text", "post.text"),
      w("draft.text", "state.set last_notes"),
    ],
  };
  if (placed) g.nodes.forEach((node, i) => (node.at = { x: (i % 4) * 280, y: Math.floor(i / 4) * 220 }));
  return g;
}

export const demoStates: Record<string, StepView["status"]> = {
  merged: "done", summary: "done", files: "done", review: "done", risky: "done", flag: "failed", notes: "done", draft: "done", ok: "waiting", post: "not_run", owner: "not_run",
};

/** A big graph for the speed test: `count` nodes in rows of chained actions off one event, with value wires across. */
export function gridGraph(count: number): Graph {
  const nodes: GraphNode[] = [n("start", "github.pr.merged"), n("fan", "flow.parallel")];
  const wires: GraphWire[] = [w("start.then", "fan.run")];
  const rows = Math.max(1, Math.round(Math.sqrt(count / 2.5)));
  let made = 2;
  for (let r = 0; made < count; r++) {
    let prev = "fan";
    let prevPort = `r${r % rows}_${Math.floor(r / rows)}`;
    for (let c = 0; c < Math.ceil((count - 2) / rows) && made < count; c++, made++) {
      const id = `n${r}_${c}`;
      nodes.push(n(id, c % 5 === 4 ? "slack.post" : "ai.summarise", c % 5 === 4 ? { values: { channel: "#x" } } : {}));
      wires.push(w(`${prev}.${prevPort}`, `${id}.run`));
      if (prev !== "fan") wires.push(w(`${prev}.${prev.endsWith("4") || nodes.at(-2)!.type === "slack.post" ? "sent" : "summary"}`, `${id}.text`));
      else wires.push(w("start.title", `${id}.text`));
      prev = id;
      prevPort = "then";
    }
    if (r >= rows - 1) break;
  }
  return { version: "1", nodes, wires };
}
