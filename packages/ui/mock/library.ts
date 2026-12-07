// The mock's library: node types for the fixture graphs' types, the workflows (the fixture graphs with data wires),
// and settings. Served as /v1/node-types, /v1/workflows, /v1/workflows/:id and /v1/settings.
import { FLOW_NODE_TYPES } from "../../core/src/check.ts";
import type { Graph, GraphWire, NodeTypeInfo, PortSpec, SettingsView } from "../../core/src/contract.ts";
import { graphs } from "./fixtures.ts";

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
  { name: "trigger", kind: "event", inputs: [], outputs: [ex("then"), d("pr", "object"), d("repo", "string"), d("dry_run", "boolean"), d("limit", "number")], version: "2" },
  action("record.get", [d("id", "string", true)], [d("record", "object")], "10s", "3"),
  action("record.set", [d("id", "string"), d("fields", "object", true)], [d("record", "object")], "10s", "3"),
  action("record.list", [d("query", "string")], [d("records", "array")], "30s", "2"),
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
  action("post", [d("channel", "string", true), d("text", "string", true)], [d("post", "string")], "15s", "5"),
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

const NAMES: Record<string, string> = {
  releaseNotes: "Release notes",
  invoice: "Invoice totals",
  digest: "Weekly digest",
  handoff: "Build hand-off",
  onboard: "Onboard new member",
  triage: "Triage new issue",
  moveCard: "Move card on merge",
  reminder: "Daily stand-up reminder",
};
const IDS: Record<string, string> = {
  releaseNotes: "release-notes",
  invoice: "invoice-totals",
  digest: "weekly-digest",
  handoff: "build-handoff",
  onboard: "onboard",
  triage: "triage",
  moveCard: "move-card",
  reminder: "standup-reminder",
};

export interface MockWorkflow {
  id: string;
  name: string;
  graph: Graph;
  updatedAt: number;
}

export function workflows(now: number): MockWorkflow[] {
  return Object.entries(graphs).map(([key, g], i) => {
    const wires: GraphWire[] = [...g.wires, ...(dataWires[key] ?? []).map(([a, ap, b, bp]) => ({ from: { node: a, port: ap }, to: { node: b, port: bp } }))];
    const nodes = g.nodes.map((n) => (n.type === "ask" ? { ...n, values: { question: "Post these notes?", ...n.values } } : n));
    return { id: IDS[key] ?? key, name: NAMES[key] ?? key, graph: { ...g, nodes, wires }, updatedAt: now - (i * 7 + 3) * 3600e3 };
  });
}

/** The workflow a run belongs to: its id, or the name the fixtures use. */
export const workflowOf = (all: MockWorkflow[], w: string) => all.find((x) => x.id === w || x.name === w);

export const settings: SettingsView = {
  limits: { model: { concurrent: 4, perMinute: 60 }, github: { perMinute: 30 }, machine: { concurrent: 1 } },
  telemetry: { endpoint: "http://localhost:4318", service: "graph-engine-dev" },
};
