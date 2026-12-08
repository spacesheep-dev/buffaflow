// LibraryService (proto/buffaflow/v1/library.proto) over Connect, mounted beside EngineService in server.ts: the same
// workflow folder, node types, checks and settings as the HTTP routes. Graphs and node types cross with core's mappers (wire.ts).
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type ConnectRouter, type Interceptor, type ServiceImpl } from "@connectrpc/connect";
import { connectError } from "@buffaflow/connect";
import {
  BODY_MAX, checkGraph, graphFromProto, graphShape, graphToProto, nodeTypeToProto, runStatusToProto, timeToProto,
  type EngineApi, type Graph, type GraphProblem, type SettingsView,
} from "@buffaflow/core";
import {
  ArchiveWorkflowResponseSchema, CheckGraphResponseSchema, GraphProblemSeverity, GetSettingsResponseSchema, GetWorkflowResponseSchema, GraphSchema, LibraryService, ListAllNodeTypesResponseSchema,
  ListWorkflowsResponseSchema, SaveWorkflowResponseSchema, type Graph as ProtoGraph,
} from "@buffaflow/proto";
import { archiveWorkflow, saveWorkflow, workflowId, workflowName, workflowSummaries, type Library } from "./server.ts";

/** A saved graph as the proto message. One the mapping can't read (a timeout of "soon") is a bad file, not a bad call. */
function savedGraph(graph: Graph, where: string): ProtoGraph {
  try {
    return graphToProto(graph);
  } catch (e) {
    throw new ConnectError(`${where} isn't a graph the protos can carry: ${(e as Error).message}`, Code.FailedPrecondition);
  }
}

/** A graph from a call, checked for shape as the HTTP routes check it. */
function graphIn(graph: ProtoGraph | undefined): Graph {
  if (!graph) throw new ConnectError("graph: is required", Code.InvalidArgument);
  return graphShape(graphFromProto(graph), "graph");
}

/** Core's errors (400s with a status, ConflictError) as their Connect codes. */
const toConnectErrors: Interceptor = (next) => async (req) => {
  try {
    return await next(req);
  } catch (e) {
    throw connectError(e);
  }
};

export interface LibraryServing {
  engine: EngineApi;
  library?: Library;
  settings?: () => SettingsView;
}

function lib(s: LibraryServing): Library {
  if (!s.library) throw new ConnectError("this host keeps no workflows", Code.Unimplemented);
  return s.library;
}

export function libraryRoutes(s: LibraryServing) {
  const impl: ServiceImpl<typeof LibraryService> = {
      listAllNodeTypes: () => create(ListAllNodeTypesResponseSchema, { types: lib(s).nodeTypes().map(nodeTypeToProto) }),
      listWorkflows: async (req) => {
        const list = await workflowSummaries(s.engine, lib(s), req.scope || undefined, req.includeArchived);
        return create(ListWorkflowsResponseSchema, {
          workflows: list.map((w) => ({
            id: w.id,
            name: w.name ?? "",
            nodes: w.nodes,
            updatedAt: timeToProto(w.updatedAt),
            ...(w.archivedAt ? { archivedAt: timeToProto(w.archivedAt) } : {}),
            ...(w.lastRun ? { lastRun: { run: w.lastRun.run, status: runStatusToProto(w.lastRun.status), startedAt: timeToProto(w.lastRun.startedAt) } } : {}),
          })),
        });
      },
      getWorkflow: (req) => {
        const id = workflowId(req.id);
        const w = lib(s).workflows.read(id);
        if (!w) throw new ConnectError(`no workflow ${id}`, Code.NotFound);
        return create(GetWorkflowResponseSchema, { id, graph: savedGraph(w.graph, `workflows/${id}.json`), updatedAt: timeToProto(w.updatedAt), name: w.name ?? "", ...(w.archivedAt ? { archivedAt: timeToProto(w.archivedAt) } : {}) });
      },
      archiveWorkflow: (req) => {
        const r = archiveWorkflow(lib(s), workflowId(req.workflow), req.archived);
        return create(ArchiveWorkflowResponseSchema, { id: r.id, ...(r.archivedAt ? { archivedAt: timeToProto(r.archivedAt) } : {}) });
      },
      saveWorkflow: (req) => {
        const saved = saveWorkflow(lib(s), workflowId(req.id), graphIn(req.graph), workflowName(req.name));
        return create(SaveWorkflowResponseSchema, { id: saved.id, updatedAt: timeToProto(saved.updatedAt), problems: saved.problems.map(problemToProto) });
      },
      checkGraph: (req) => {
        const graph = graphIn(req.graph);
        return create(CheckGraphResponseSchema, { problems: checkGraph(graph, lib(s).typesFor(graph)).map(problemToProto) });
      },
      getSettings: () => {
        if (!s.settings) throw new ConnectError("this host has no settings to show", Code.Unimplemented);
        const { limits, telemetry } = s.settings();
        // Only these fields, by name: nothing else the host keeps (OTLP headers above all) can ride along.
        return create(GetSettingsResponseSchema, {
          limits: Object.fromEntries(Object.entries(limits).map(([k, v]) => [k, { concurrent: v.concurrent ?? 0, perMinute: v.perMinute ?? 0 }])),
          telemetry: { endpoint: telemetry.endpoint ?? "", service: telemetry.service ?? "" },
        });
      },
  };
  // Core's errors leave as their Connect codes; a graph may be as big as the HTTP routes take.
  return (router: ConnectRouter) => router.service(LibraryService, impl, { interceptors: [toConnectErrors], readMaxBytes: BODY_MAX.graph });
}

function problemToProto(p: GraphProblem) {
  return { node: p.node ?? "", port: p.port ?? "", wire: p.wire ?? "", message: p.message, severity: p.severity === "error" ? GraphProblemSeverity.ERROR : GraphProblemSeverity.WARNING };
}
