// The library's calls (workflows, node types, settings) over Connect: LibraryService in proto/buffaflow/v1/library.proto.
// The protos are the wire; the screens get the contract's types, converted here once with core's mappers.
import { createClient } from "@connectrpc/connect";
import { graphFromProto, graphToProto, nodeTypeFromProto, runStatusFromProto, timeFromProto, type Graph, type GraphProblem, type NodeTypeInfo, type SettingsView, type WorkflowSummary } from "@buffaflow/core";
import { GraphProblemSeverity, LibraryService, type GraphProblem as ProtoProblem } from "@buffaflow/proto";
import { ApiError, type WorkflowDetail } from "./api.ts";
import { callAs, transportTo } from "./connect-base.ts";

export interface LibraryCalls {
  /** The live workflows; with includeArchived, the archived ones too (each with its archivedAt). */
  listWorkflows(includeArchived?: boolean): Promise<WorkflowSummary[]>;
  /** Archive (true) or restore (false). Archiving again keeps the first time; restoring one that isn't archived is fine. */
  archiveWorkflow(id: string, archived: boolean): Promise<{ id: string; archivedAt?: number }>;
  getWorkflow(id: string): Promise<WorkflowDetail>;
  /** Saved even with problems: they come back with it. No name (or an empty one) keeps the name it has. */
  saveWorkflow(id: string, graph: Graph, name?: string): Promise<{ updatedAt: number; problems: GraphProblem[] }>;
  /** The engine's problems with a graph, against the host's node types: what the editor shows as it is changed. */
  checkGraph(graph: Graph): Promise<GraphProblem[]>;
  /** undefined: the host keeps no library (the Worker), so the graph is drawn from its wires alone. */
  nodeTypes(): Promise<NodeTypeInfo[] | undefined>;
  /** undefined: the host has no settings to show. */
  settings(): Promise<SettingsView | undefined>;
}

export function libraryOverConnect(base: string): LibraryCalls {
  const lib = createClient(LibraryService, transportTo(base));
  const call = <T>(name: string, fn: () => Promise<T>): Promise<T> => callAs(`${LibraryService.typeName}/${name}`, fn);
  const absent = async <T>(name: string, fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await call(name, fn);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return undefined;
      throw e;
    }
  };

  return {
    listWorkflows: (includeArchived = false) =>
      call("ListWorkflows", async () =>
        (await lib.listWorkflows({ includeArchived })).workflows.map((w) => {
          const s: WorkflowSummary = { id: w.id, nodes: w.nodes, updatedAt: w.updatedAt ? timeFromProto(w.updatedAt) : 0 };
          if (w.name) s.name = w.name;
          if (w.archivedAt) s.archivedAt = timeFromProto(w.archivedAt);
          if (w.runsAs) s.runsAs = w.runsAs;
          if (w.lastRun) s.lastRun = { run: w.lastRun.run, status: runStatusFromProto(w.lastRun.status), startedAt: w.lastRun.startedAt ? timeFromProto(w.lastRun.startedAt) : 0 };
          return s;
        }),
      ),
    getWorkflow: (id) =>
      call("GetWorkflow", async () => {
        const r = await lib.getWorkflow({ id });
        return { id: r.id, ...(r.name ? { name: r.name } : {}), graph: graphFromProto(r.graph), updatedAt: r.updatedAt ? timeFromProto(r.updatedAt) : 0, ...(r.runsAs ? { runsAs: r.runsAs } : {}), ...(r.archivedAt ? { archivedAt: timeFromProto(r.archivedAt) } : {}) };
      }),
    archiveWorkflow: (id, archived) =>
      call("ArchiveWorkflow", async () => {
        const r = await lib.archiveWorkflow({ workflow: id, archived });
        return { id: r.id, ...(r.archivedAt ? { archivedAt: timeFromProto(r.archivedAt) } : {}) };
      }),
    saveWorkflow: (id, graph, name) =>
      call("SaveWorkflow", async () => {
        const r = await lib.saveWorkflow({ id, graph: graphToProto(graph), name: name ?? "" });
        return { updatedAt: r.updatedAt ? timeFromProto(r.updatedAt) : Date.now(), problems: r.problems.map(problemIn) };
      }),
    checkGraph: (graph) => call("CheckGraph", async () => (await lib.checkGraph({ graph: graphToProto(graph) })).problems.map(problemIn)),
    nodeTypes: () => absent("ListAllNodeTypes", async () => (await lib.listAllNodeTypes({})).types.map(nodeTypeFromProto)),
    settings: () =>
      absent("GetSettings", async () => {
        const r = await lib.getSettings({});
        const limits: SettingsView["limits"] = {};
        for (const [k, v] of Object.entries(r.limits)) limits[k] = { ...(v.concurrent ? { concurrent: v.concurrent } : {}), ...(v.perMinute ? { perMinute: v.perMinute } : {}) };
        return { limits, telemetry: { ...(r.telemetry?.endpoint ? { endpoint: r.telemetry.endpoint } : {}), ...(r.telemetry?.service ? { service: r.telemetry.service } : {}) } };
      }),
  };
}

function problemIn(p: ProtoProblem): GraphProblem {
  return {
    ...(p.node ? { node: p.node } : {}),
    ...(p.port ? { port: p.port } : {}),
    ...(p.wire ? { wire: p.wire } : {}),
    message: p.message,
    severity: p.severity === GraphProblemSeverity.WARNING ? "warning" : "error",
  };
}
