// The mock's library: node types for the fixture graphs' types, the workflows (the fixture graphs with data wires),
// and settings. Served as /v1/node-types, /v1/workflows, /v1/workflows/:id and /v1/settings.
import { FLOW_NODE_TYPES } from "../../core/src/check.ts";
import type { Graph, GraphWire, Json, NodeTypeInfo, PortSpec, SettingsView } from "../../core/src/contract.ts";
import type { MockRun } from "./derive.ts";
import { graphs, Journal, runId } from "./fixtures.ts";

const ex = (name: string): PortSpec => ({ name, execution: true });
const d = (name: string, type: string, required = false): PortSpec => ({ name, type, ...(required ? { required } : {}) });
const action = (name: string, inputs: PortSpec[], outputs: PortSpec[], timeout?: string, version = "1"): NodeTypeInfo => ({
  name,
  kind: "action",
  inputs: [ex("run"), ...inputs],
  outputs: [ex("then"), ex("failed"), ...outputs],
  ...(timeout ? { timeout } : {}),
  version,
});

export const nodeTypes: NodeTypeInfo[] = [
  { name: "trigger", kind: "event", inputs: [], outputs: [ex("then"), d("pr", "object"), d("repo", "string"), d("dry_run", "boolean"), d("limit", "number")], version: "2", contained: true },
  // one integration's types, each saying whether it reads or changes things (NodeTypeInfo.group and .effect)
  // titled, as Spacesheep's host sends them (NodeTypeInfo.title); the rest have none, so both show
  { ...action("record.get", [d("id", "string", true)], [d("record", "object")], "10s", "3"), group: "Records", effect: "reads", title: "Get a record" },
  { ...action("record.set", [d("id", "string"), d("fields", "object", true)], [d("record", "object")], "10s", "3"), group: "Records", effect: "changes", title: "Change a record's fields" },
  { ...action("record.list", [d("query", "string")], [d("records", "array")], "30s", "2"), group: "Records", effect: "reads", title: "Find records that match a query" },
  action("github", [d("repo", "string", true), d("action", "string", true)], [d("result", "object"), d("commits", "array")], "30s", "4"),
  action("model", [d("prompt", "string", true), d("text", "string")], [d("text", "string"), d("tokens", "number")], "60s", "7"),
  {
    name: "ask",
    kind: "action",
    inputs: [ex("run"), d("question", "string", true), d("to", "string")],
    outputs: [ex("then"), ex("yes"), ex("no"), ex("timeout"), ex("failed"), d("answer", "object")],
    timeout: "2d",
    version: "2",
  },
  // Spacesheep's ask (sshost's shared/graph-host.ts): no choices, the answer is free, sent as {key, to, answer}
  {
    name: "spacesheep.ask",
    kind: "action",
    title: "Ask a person",
    inputs: [ex("in"), d("question", "string", true), d("to", "string"), d("timeout", "string")],
    outputs: [ex("then"), ex("timeout"), ex("failed"), { name: "answer" }],
    timeout: "10s",
    mayWait: [{ on: "answer", timeout: "604800s" }],
    version: "1",
  },
  // an ask whose answer is an object: answered with JSON
  {
    name: "ask.form",
    kind: "action",
    title: "Ask for details",
    inputs: [ex("run"), d("question", "string", true), d("to", "string")],
    outputs: [ex("then"), ex("timeout"), ex("failed"), d("answer", "object")],
    timeout: "1d",
    version: "1",
  },
  // `as`: a "choice" port, pick one (PROJ-90); no fixture sets it
  action(
    "post",
    [d("channel", "string", true), d("text", "string", true), { ...d("as", "choice"), choices: [{ value: "bot", label: "Release bot" }, { value: "james", label: "James" }] }],
    [d("post", "string")],
    "15s",
    "5",
  ),
  action("http", [d("url", "string", true), d("method", "string")], [d("status", "number"), d("body", "object")], "30s", "1"),
  { name: "code", kind: "value", inputs: [d("items", "array")], outputs: [d("value", "number")], version: "1" },
  action("box", [d("template", "string", true), d("data", "object")], [d("file", "string")], "5m", "2"),
  action("mail", [d("to", "string", true), d("body", "string", true)], [d("id", "string")], "30s", "1"),
  action("machine", [d("brief", "string", true)], [d("report", "string")], "2h", "1"),
  ...FLOW_NODE_TYPES,
];

/** Data wires for the fixture graphs, so the graph view shows both kinds. */
const dataWires: Record<string, Array<[string, string, string, string]>> = {
  releaseNotes: [
    ["pr_merged", "pr", "get_pr", "id"],
    ["pr_merged", "repo", "list_commits", "repo"],
    ["list_commits", "commits", "each_commit", "items"],
    ["each_commit", "item", "summarise", "text"],
    ["summarise", "text", "draft", "text"],
    ["draft", "text", "post", "text"],
  ],
  invoice: [
    ["fetch", "body", "total", "items"],
    ["total", "value", "write", "fields"],
  ],
  digest: [
    ["collect", "records", "render", "data"],
    ["render", "file", "send", "body"],
  ],
  onboard: [["ask_intro", "answer", "make_profile", "fields"]],
  triage: [
    ["classify", "text", "label", "action"],
    ["assign", "record", "notify", "channel"],
  ],
};

const n = (id: string, type: string, label: string, values?: Record<string, Json>) => ({ id, type, label, ...(values ? { values } : {}) });
const chain = (nodes: ReturnType<typeof n>[], data: Array<[string, string, string, string]>): Graph => ({
  nodes,
  wires: [
    ...nodes.slice(1).map((to, i) => ({ from: { node: nodes[i]!.id, port: "then" }, to: { node: to.id, port: "run" } })),
    ...data.map(([a, ap, b, bp]) => ({ from: { node: a, port: ap }, to: { node: b, port: bp } })),
  ],
  version: "v1",
});

/** More workflows, so Waiting on you has an ask with choices, one without (Spacesheep's), one answered with JSON, and an event wait. */
const extra = {
  blogPost: chain(
    [n("asked", "trigger", "Draft requested"), n("draft", "model", "Draft the post"), n("approve", "ask", "Approve the post?", { question: "Publish this draft?" }), n("publish", "post", "Publish")],
    [
      ["asked", "repo", "draft", "prompt"],
      ["draft", "text", "approve", "question"],
      ["draft", "text", "publish", "text"],
    ],
  ),
  shareNotes: chain(
    [n("merged", "trigger", "Release merged"), n("draft", "model", "Draft the notes"), n("post_ok", "spacesheep.ask", "Post the notes?", { question: "Post the release notes to the team?" }), n("post", "post", "Post to #releases")],
    [["draft", "text", "post", "text"]],
  ),
  expense: chain([n("filed", "trigger", "Trip filed"), n("costs", "ask.form", "Trip costs", { question: "What did the trip cost, by category?" }), n("save", "record.set", "Save the claim")], [["costs", "answer", "save", "fields"]]),
  deploy: chain([n("tagged", "trigger", "Release tagged"), n("wait_ci", "flow.wait", "Wait for CI"), n("deploy", "http", "Deploy")], [["tagged", "repo", "deploy", "url"]]),
};

export function extraRuns(now: number): MockRun[] {
  const a = new Journal(runId(now - 50 * 60e3));
  const t0 = now - 50 * 60e3;
  a.start(t0, extra.blogPost, { repo: "aurelio-labs/blog" });
  a.step("asked", t0, 10, {}, { repo: "aurelio-labs/blog" }, ["draft"]);
  a.step("draft", t0 + 20, 18_000, { prompt: "aurelio-labs/blog" }, { text: "Graph workflows, in one Worker", tokens: 812 }, ["approve"]);
  a.started("approve", t0 + 18_100, { question: "Publish this draft?" });
  a.wait("approve", t0 + 18_400, { on: "answer", match: { name: "answer", where: { ask: "ask_7Q2" } }, timeout: "2d" }, t0 + 18_400 + 2 * 86400e3);
  const b = new Journal(runId(now - 12 * 60e3));
  const t1 = now - 12 * 60e3;
  b.start(t1, extra.deploy, { repo: "spacesheep-dev/buffaflow" });
  b.step("tagged", t1, 10, {}, { repo: "spacesheep-dev/buffaflow" }, ["wait_ci"]);
  b.started("wait_ci", t1 + 20, {});
  b.wait("wait_ci", t1 + 40, { on: "event", match: { name: "github.check.completed", where: { conclusion: "success" } }, timeout: "1h" }, t1 + 40 + 3600e3);
  const c = new Journal(runId(now - 3 * 3600e3));
  const t2 = now - 3 * 3600e3;
  c.start(t2, extra.shareNotes, { repo: "spacesheep-dev/spacesheep" });
  c.step("merged", t2, 10, {}, { repo: "spacesheep-dev/spacesheep" }, ["draft"]);
  c.step("draft", t2 + 20, 14_000, { prompt: "spacesheep-dev/spacesheep" }, { text: "## Faster boards\n…", tokens: 640 }, ["post_ok"]);
  c.started("post_ok", t2 + 14_100, { question: "Post the release notes to the team?" });
  c.wait("post_ok", t2 + 14_300, { on: "answer", match: { name: "answer", where: { key: `${c.run}/post_ok`, to: "james" } }, timeout: "604800s" }, t2 + 14_300 + 7 * 86400e3);
  const e = new Journal(runId(now - 5 * 3600e3));
  const t3 = now - 5 * 3600e3;
  e.start(t3, extra.expense, { trip: "Berlin" });
  e.step("filed", t3, 10, {}, { trip: "Berlin" }, ["costs"]);
  e.started("costs", t3 + 30, { question: "What did the trip cost, by category?", to: "James" });
  e.wait("costs", t3 + 200, { on: "answer", match: { name: "answer", where: { ask: "ask_9F3" } }, timeout: "1d" }, t3 + 200 + 86400e3);
  return [
    { workflow: "Share release notes", entries: c.entries },
    { workflow: "Expense claim", entries: e.entries },
    { workflow: "Publish blog post", entries: a.entries },
    { workflow: "Deploy on tag", entries: b.entries },
  ];
}

/** `n` more runs parked on an ask, a second apart: a long Waiting on you (MOCK_WAITING, for scripts/waiting-calls.ts). */
export function manyWaiting(now: number, n: number): MockRun[] {
  return Array.from({ length: n }, (_, i) => {
    const t = now - 6 * 3600e3 - i * 1000;
    const j = new Journal(runId(t));
    j.start(t, extra.blogPost, { repo: `aurelio-labs/blog-${i}` });
    j.step("asked", t, 10, {}, { repo: `aurelio-labs/blog-${i}` }, ["draft"]);
    j.step("draft", t + 20, 400, { prompt: `aurelio-labs/blog-${i}` }, { text: `Draft ${i}`, tokens: 100 + i }, ["approve"]);
    j.started("approve", t + 500, { question: `Publish draft ${i}?` });
    j.wait("approve", t + 600, { on: "answer", match: { name: "answer", where: { ask: `ask_many_${i}` } }, timeout: "2d" }, t + 600 + 2 * 86400e3);
    return { workflow: "Publish blog post", entries: j.entries };
  });
}

const NAMES: Record<string, string> = {
  blogPost: "Publish blog post",
  deploy: "Deploy on tag",
  shareNotes: "Share release notes",
  expense: "Expense claim",
  releaseNotes: "Release notes",
  invoice: "Invoice totals",
  digest: "Weekly digest",
  handoff: "Hand off to Solid",
  onboard: "Onboard new member",
  triage: "Triage new issue",
  moveCard: "PR merged → move card",
  reminder: "Daily reminder",
};
/** A run's `workflow` is the workflow's id: the fixtures' runs use the names, so here the names are the ids. */
export interface MockWorkflow {
  id: string;
  /** Its display name (GetWorkflowResponse.name), set by a save that gives one. */
  name?: string;
  graph: Graph;
  updatedAt: number;
  /** Who its runs run as (WorkflowSummary.runsAs): set on Release notes only. */
  runsAs?: string;
  /** When it was archived (ArchiveWorkflow). Unset: it isn't. */
  archivedAt?: number;
}

export function workflows(now: number): MockWorkflow[] {
  return Object.entries({ ...graphs, ...extra } as Record<string, Graph>).map(([key, g], i) => {
    const wires: GraphWire[] = [...g.wires, ...(dataWires[key] ?? []).map(([a, ap, b, bp]) => ({ from: { node: a, port: ap }, to: { node: b, port: bp } }))];
    const nodes = g.nodes.map((n) => (n.type === "ask" ? { ...n, values: { question: "Post these notes?", ...n.values } } : n));
    const id = NAMES[key] ?? key;
    return { id, graph: { ...g, nodes, wires }, updatedAt: now - (i * 7 + 3) * 3600e3, ...(id === "Release notes" ? { runsAs: "Release bot" } : {}) };
  });
}


export const settings: SettingsView = {
  limits: { model: { concurrent: 4, perMinute: 60 }, github: { perMinute: 30 }, machine: { concurrent: 1 } },
  telemetry: { endpoint: "http://localhost:4318", service: "buffaflow-dev" },
};
