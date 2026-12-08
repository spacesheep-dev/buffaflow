// A stand-in for Spacesheep's Worker in `wrangler dev --local`, for the runs UI: wrangler serves the built UI from
// [assets], and every other request (the UI's Connect calls) is proxied to the engine's Engine entrypoint, with
// ListRuns and StartRun pinned to one scope, as Spacesheep pins a page's runs to its space. GraphSteps answers each
// step as `graph-engine dev` does for the seed workflows: the CLI's FixtureHost, one per workflow. Not deployed.
import { WorkerEntrypoint } from "cloudflare:workers";
import type { Graph, GraphNode, NodeTypeInfo, StepRequest, StepResult } from "@graph-engine/core";
import { FixtureHost, mergeInfo, type Fixtures } from "../../../cli/src/host.ts";

import approval from "../../../ui/scripts/real/approval.json";
import approvalFx from "../../../ui/scripts/real/approval.fixtures.json";
import invoice from "../../../ui/scripts/real/invoice.json";
import invoiceFx from "../../../ui/scripts/real/invoice.fixtures.json";
import onboard from "../../../ui/scripts/real/onboard.json";
import onboardFx from "../../../ui/scripts/real/onboard.fixtures.json";
import release from "../../../ui/scripts/real/release.json";
import releaseFx from "../../../ui/scripts/real/release.fixtures.json";
import triage from "../../../ui/scripts/real/triage.json";
import triageFx from "../../../ui/scripts/real/triage.fixtures.json";

/** The one scope every run here is in: the space the page belongs to. */
const SCOPE = "space_ui";

const SEED: Array<[Graph, Fixtures]> = [
  [approval as unknown as Graph, approvalFx as Fixtures],
  [invoice as unknown as Graph, invoiceFx as Fixtures],
  [onboard as unknown as Graph, onboardFx as Fixtures],
  [release as unknown as Graph, releaseFx as Fixtures],
  [triage as unknown as Graph, triageFx as Fixtures],
];
// One host per workflow, each having learned its graph (the node types it uses and the ports its answers show).
const hosts = SEED.map(([graph, fx]) => {
  const host = new FixtureHost(fx);
  host.learn(graph);
  return { graph, host };
});

/** The workflow a step is from: the one whose graph has this very node (two graphs may share an id, as "ask"). */
function hostOf(node: GraphNode): FixtureHost {
  const same = (a: GraphNode) => JSON.stringify(a) === JSON.stringify(node);
  const h = hosts.find((x) => x.graph.nodes.some(same)) ?? hosts.find((x) => x.graph.nodes.some((n) => n.id === node.id && n.type === node.type));
  if (!h) throw new Error(`no seed workflow has node ${node.id} (${node.type})`);
  return h.host;
}

export class GraphSteps extends WorkerEntrypoint {
  async nodeTypes(names: string[]): Promise<NodeTypeInfo[]> {
    const out: NodeTypeInfo[] = [];
    for (const name of names) {
      let info: NodeTypeInfo | undefined;
      for (const { host } of hosts) {
        const more = host.nodeType(name);
        if (more) info = info ? mergeInfo(info, more) : more;
      }
      if (info) out.push(info);
    }
    return out;
  }

  async run(req: StepRequest): Promise<StepResult> {
    return hostOf(req.node).runStep(req);
  }
}

interface UiEnv {
  ENGINE: Fetcher;
}

/** These calls carry a scope; the page's own is used whatever the browser sent. */
const SCOPED = new Set(["/graphengine.v1.EngineService/ListRuns", "/graphengine.v1.EngineService/StartRun"]);

export default {
  async fetch(req: Request, env: UiEnv): Promise<Response> {
    const path = new URL(req.url).pathname;
    if (!SCOPED.has(path)) return env.ENGINE.fetch(req);
    if (!(req.headers.get("content-type") ?? "").startsWith("application/json")) {
      return Response.json({ code: "invalid_argument", message: "this stand-in pins the scope in proto JSON only" }, { status: 400 });
    }
    const body = (await req.json()) as Record<string, unknown>;
    const headers = new Headers(req.headers);
    headers.delete("content-length"); // the body changed
    return env.ENGINE.fetch(new Request(req.url, { method: "POST", headers, body: JSON.stringify({ ...body, scope: SCOPE }), signal: req.signal }));
  },
} satisfies ExportedHandler<UiEnv>;
