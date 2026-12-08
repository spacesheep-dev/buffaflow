// A stand-in host for the `buffaflow` binary: HostService (proto/buffaflow/v1/host.proto) over Connect, answered
// from the TS CLI's fixtures files. The binary has no stand-ins of its own (every step that isn't a flow node goes
// to a host at a URL), so this is what it is tried against: `node crates/host.ts --port 7450 --workflows <dir>`
// serves every `<id>.json` graph in the folder with its `<id>.fixtures.json`, as `buffaflow dev` (TS) picks them;
// `--graph g.json --fixtures f.json` serves one.
import { createServer } from "node:http";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Graph, NodeTypeInfo, StepRequest } from "../packages/core/src/index.ts";
import { FixtureHost, mergeInfo, type Fixtures } from "../packages/cli/src/host.ts";
import { hostRoutes } from "../packages/connect/src/index.ts";
// @ts-expect-error resolved from the CLI's own dependencies: nothing is installed for crates/
import { connectNodeAdapter } from "../packages/cli/node_modules/@connectrpc/connect-node/dist/esm/index.js";

const args = process.argv.slice(2);
const flag = (k: string) => (args.includes(k) ? args[args.indexOf(k) + 1] : undefined);
const port = Number(flag("--port") ?? 7450);
const read = <T>(path: string) => JSON.parse(readFileSync(path, "utf8")) as T;

interface Served {
  graph: Graph;
  host: FixtureHost;
}
const served: Served[] = [];
const serve = (graphPath: string, fixturesPath: string | undefined) => {
  const graph = read<Graph>(graphPath);
  // A saved workflow keeps its display name beside the graph's keys.
  delete (graph as { name?: unknown }).name;
  const host = new FixtureHost(fixturesPath && existsSync(fixturesPath) ? read<Fixtures>(fixturesPath) : {});
  host.learn(graph);
  served.push({ graph, host });
};
const dir = flag("--workflows");
if (dir) for (const f of readdirSync(dir).sort()) if (f.endsWith(".json") && !f.endsWith(".fixtures.json")) serve(join(dir, f), join(dir, f.replace(/\.json$/, ".fixtures.json")));
const one = flag("--graph");
if (one) serve(one, flag("--fixtures"));
if (!served.length) served.push({ graph: { nodes: [], wires: [], version: "" }, host: new FixtureHost({}) });

/** The fixtures of the graph this step's node is from: the first graph with a node of that id and type. */
const hostFor = (req: StepRequest): FixtureHost =>
  (served.find((s) => s.graph.nodes.some((n) => n.id === req.node.id && n.type === req.node.type && (n.label ?? "") === (req.node.label ?? ""))) ??
    served.find((s) => s.graph.nodes.some((n) => n.id === req.node.id && n.type === req.node.type)) ??
    served[0]!).host;

/** A type as every served graph's host describes it, ports merged. */
const typeOf = (name: string): NodeTypeInfo | undefined => {
  let info: NodeTypeInfo | undefined;
  for (const s of served) {
    const more = s.host.nodeType(name);
    if (more) info = info ? mergeInfo(info, more) : more;
  }
  return info;
};
const everyName = (): string[] => {
  const names = new Set<string>();
  for (const s of served) {
    for (const n of s.graph.nodes) if (typeof n?.type === "string" && !n.type.startsWith("flow.")) names.add(n.type);
    for (const name of Object.keys(s.host.fixtures.nodeTypes ?? {})) names.add(name);
  }
  return [...names].sort();
};

let calls = 0;
const adapter = connectNodeAdapter({
  routes: hostRoutes({
    runStep: (req) => (calls++, hostFor(req).runStep(req)),
    nodeTypes: (names) => (names.length ? names : everyName()).map(typeOf).filter((t): t is NodeTypeInfo => !!t),
  }),
});
createServer((req, res) => {
  if (req.url === "/calls") return void res.end(String(calls));
  adapter(req, res);
}).listen(port, "127.0.0.1", () => console.log(`stand-in host on http://127.0.0.1:${port} (${served.length} graph${served.length === 1 ? "" : "s"})`));
