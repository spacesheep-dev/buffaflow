// Graphs for the canvas's own page, its stills, its tests and its speed test. Not shipped in the element.
import type { Graph, GraphNode, GraphWire, NodeTypeInfo, StepView } from "@buffaflow/core";
import type { Seen } from "./edit.ts";

const ex = (...names: string[]) => names.map((name) => ({ name, execution: true }));

/** A few typed node types, as a host would list them. */
/** The channels a host would offer for slack.post's channel: its picker. */
const NOW = Date.now();
const CHANNELS = [
  { value: "#releases", label: "releases", detail: "Acme · 214 members", at: NOW - 5 * 60_000 },
  { value: "#reviews", label: "reviews", detail: "Acme · 38 members", at: NOW - 2 * 3_600_000 },
  { value: "#eng", label: "eng", detail: "Acme · 120 members", at: NOW - 26 * 3_600_000 },
  { value: "#random", label: "random", detail: "Acme · 410 members" },
];
/** The sessions a host would offer for a session port: pick one or wire one, never type an id. */
const SESSIONS = [
  { value: "ses_01J8Z4", label: "buffaflow", detail: "Claude Code on mac-m4", at: NOW - 2 * 60_000 },
  { value: "ses_01J8Y1", label: "loupe", detail: "Claude Code on mac-m4", at: NOW - 40 * 60_000 },
  { value: "ses_01J7QX", label: "release-notes", detail: "Claude Code on nixos", at: NOW - 3 * 86_400_000 },
];

export const demoTypes: NodeTypeInfo[] = [
  { name: "github.pr.merged", kind: "event", group: "GitHub", inputs: [], outputs: [...ex("then"), { name: "title", type: "string" }, { name: "files", type: "list" }, { name: "author", type: "object" }] },
  { name: "ai.summarise", kind: "action", inputs: [...ex("run"), { name: "text", type: "string", required: true }, { name: "words", type: "number" }], outputs: [...ex("then", "failed"), { name: "summary", type: "string" }], timeout: "120s" },
  { name: "ai.review_file", kind: "action", inputs: [...ex("run"), { name: "file", type: "object", required: true }], outputs: [...ex("then", "failed"), { name: "risk", type: "number" }, { name: "note", type: "string" }] },
  { name: "people.ask", kind: "action", inputs: [...ex("run"), { name: "question", type: "string", required: true }, { name: "who", type: "object" }, { name: "reply_in", type: "session", choices: SESSIONS }], outputs: [...ex("then", "failed"), { name: "answer", type: "string" }] },
  { name: "slack.post", kind: "action", group: "Slack", effect: "changes", inputs: [...ex("run"), { name: "channel", type: "string", required: true, choices: CHANNELS }, { name: "text", type: "string", required: true }], outputs: [...ex("then", "failed"), { name: "sent", type: "boolean" }] },
  { name: "text.format", kind: "value", inputs: [{ name: "template", type: "string" }, { name: "notes", type: "list" }, { name: "summary", type: "string" }], outputs: [{ name: "text", type: "string" }] },
  { name: "records.find", kind: "value", effect: "reads", inputs: [{ name: "query", type: "string" }], outputs: [{ name: "record", type: "object" }] },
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
      w("ok.then", "post.run"),
      w("draft.text", "post.text"),
      w("draft.text", "state.set last_notes"),
    ],
  };
  if (placed) g.nodes.forEach((node, i) => (node.at = { x: (i % 4) * 280, y: Math.floor(i / 4) * 220 }));
  return g;
}

/** The same graph with names people write (Spacesheep's catalog): some fit once their node grows, one is cut. */
export function longNamesGraph(): Graph {
  const g = demoGraph();
  const names: Record<string, string> = {
    merged: "A pull request is merged",
    summary: "Summarise what changed",
    review: "Comment on the pull request",
    flag: "Send the digest to the team",
    ok: "Ask the author whether the release notes can go to the whole team",
    post: "Post the notes?",
  };
  g.nodes.forEach((node) => names[node.id] && (node.label = names[node.id]));
  return g;
}

/** What the demo's "last run" saw in the trigger's author, untyped (`object`): the {{ list offers these keys. */
export const demoSeen = (): Seen => new Map([["merged", new Map([["author", new Map([["login", "string"], ["name", "string"], ["teams", "list"]])]])]]);

export const demoStates: Record<string, StepView["status"]> = {
  merged: "done", summary: "done", files: "done", review: "done", risky: "done", flag: "failed", notes: "done", draft: "done", ok: "waiting", post: "not_run", owner: "not_run",
};

/** A big graph for the speed test: `count` nodes in rows of chained actions off one event, with value wires across. */
export function gridGraph(count: number): Graph {
  const nodes: GraphNode[] = [n("start", "github.pr.merged"), n("fan", "flow.parallel")];
  const wires: GraphWire[] = [w("start.then", "fan.run")];
  const rows = Math.max(1, Math.round(Math.sqrt(count * 1.3)));
  let made = 2;
  for (let r = 0; made < count; r++) {
    let prev = "fan";
    let prevPort = `r${r % rows}_${Math.floor(r / rows)}`;
    for (let c = 0; c < Math.ceil((count - 2) / rows) && made < count; c++, made++) {
      const id = `n${r}_${c}`;
      nodes.push(n(id, c % 5 === 4 ? "slack.post" : "ai.summarise", c % 5 === 4 ? { values: { channel: "#x" } } : {}));
      wires.push(w(`${prev}.${prevPort}`, `${id}.run`));
      wires.push(w(nodes.at(-2)!.type === "ai.summarise" ? `${prev}.summary` : "start.title", `${id}.text`));
      prev = id;
      prevPort = "then";
    }
    if (r >= rows - 1) break;
  }
  return { version: "1", nodes, wires };
}

/** Value nodes whose own value is a setting, as Spacesheep lists them: a Space, a Collection under it (its collections
 *  offered under the space it's in), and a step that takes a collection. For the stills of settings and their pickers. */
const SPACE = "string<acme.dev/Space>", COLLECTION = "string<acme.dev/Collection>";
const SPACES = [
  { value: "spaces/s1", label: "Projects", detail: "You", at: NOW - 3 * 60_000 },
  { value: "spaces/s2", label: "Hiring", detail: "You", at: NOW - 5 * 3_600_000 },
];
const COLLECTIONS = [
  ...["tasks", "milestones", "notes"].map((c) => ({ value: `spaces/s1/collections/${c}`, label: c, detail: "Projects", for: { port: "space", value: "spaces/s1" } })),
  ...["candidates", "roles"].map((c) => ({ value: `spaces/s2/collections/${c}`, label: c, detail: "Hiring", for: { port: "space", value: "spaces/s2" } })),
];
export const valueTypes: NodeTypeInfo[] = [
  { name: "acme.record.changed", kind: "event", title: "Record changed", inputs: [{ name: "collection", type: COLLECTION, required: true, choices: COLLECTIONS.map(({ for: _, ...c }) => c) }], outputs: [...ex("then"), { name: "record", type: "record" }] },
  { name: "acme.space", kind: "value", title: "Space", inputs: [{ name: "space", type: SPACE, required: true, setting: true, description: "A space you can edit: pick one.", choices: SPACES }], outputs: [{ name: "space", type: SPACE }] },
  { name: "acme.collection", kind: "value", title: "Collection", inputs: [{ name: "space", type: SPACE, description: "The space the collection is in: pick one, or wire it.", choices: SPACES }, { name: "collection", type: COLLECTION, required: true, setting: true, description: "One of the space's collections: pick one, or type a new one.", choices: COLLECTIONS }], outputs: [{ name: "collection", type: COLLECTION }] },
  { name: "acme.record.list", kind: "action", title: "List records", inputs: [...ex("run"), { name: "collection", type: COLLECTION, required: true, choices: COLLECTIONS.map(({ for: _, ...c }) => c) }], outputs: [...ex("then", "failed"), { name: "records", type: "list<record>" }] },
];
export function valuesGraph(): Graph {
  return {
    version: "1",
    nodes: [
      { id: "changed", type: "acme.record.changed", values: { collection: "spaces/s1/collections/tasks" }, at: { x: 40, y: 40 } },
      { id: "space", type: "acme.space", values: { space: "spaces/s1" }, at: { x: 40, y: 240 } },
      { id: "collection", type: "acme.collection", values: { collection: "spaces/s1/collections/milestones" }, at: { x: 300, y: 240 } },
      { id: "list", type: "acme.record.list", at: { x: 560, y: 60 } },
    ],
    wires: [
      { from: { node: "changed", port: "then" }, to: { node: "list", port: "run" } },
      { from: { node: "space", port: "space" }, to: { node: "collection", port: "space" } },
      { from: { node: "collection", port: "collection" }, to: { node: "list", port: "collection" } },
    ],
  };
}
