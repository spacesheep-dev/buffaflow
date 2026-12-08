// LibraryService (proto/graphengine/v1/library.proto) over Connect, beside the HTTP routes in server.ts: the same
// workflow folder, node types, checks and settings. A graph is proto JSON already, so it crosses with fromJson/toJson.
import { create, fromJson, toJson, type JsonObject, type JsonValue } from "@bufbuild/protobuf";
import type { IncomingMessage, ServerResponse } from "node:http";
import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError, type ConnectRouter, type Interceptor, type ServiceImpl } from "@connectrpc/connect";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import { BODY_MAX, checkGraph, errorAnswer, graphShape, type EngineApi, type Graph, type NodeTypeInfo, type SettingsView } from "@graph-engine/core";
import {
  CheckGraphResponseSchema, GetSettingsResponseSchema, GetWorkflowResponseSchema, GraphSchema, LibraryService, ListAllNodeTypesResponseSchema,
  ListWorkflowsResponseSchema, SaveWorkflowResponseSchema, type Graph as ProtoGraph,
} from "@graph-engine/proto";
import { saveWorkflow, workflowId, workflowSummaries, type Library } from "./server.ts";

/** Every LibraryService path starts with this. */
export const LIBRARY_PATH = `/${LibraryService.typeName}/`;

const iso = (ms: number) => new Date(ms).toISOString();

/** A core graph as the proto message. A graph proto JSON can't hold (a Duration of "30m") is a bad file, not a bad call. */
export function graphToProto(graph: Graph, where: string): ProtoGraph {
  try {
    return fromJson(GraphSchema, graph as unknown as JsonValue, { ignoreUnknownFields: true });
  } catch (e) {
    throw new ConnectError(`${where} isn't a graph proto JSON can read: ${(e as Error).message}`, Code.FailedPrecondition);
  }
}

/** The proto message as a core graph: proto3 JSON leaves out zeros, which core reads as missing. */
export function graphFromProto(graph: ProtoGraph | undefined): Graph {
  if (!graph) throw new ConnectError("graph: is required", Code.InvalidArgument);
  const json = toJson(GraphSchema, graph) as JsonObject;
  json.nodes ??= [];
  json.wires ??= [];
  json.version ??= "";
  for (const n of json.nodes as JsonObject[]) if (n.at) n.at = { x: 0, y: 0, ...(n.at as JsonObject) };
  return graphShape(json, "graph");
}

// Until core's wire.ts has nodeTypeToProto: a node type in proto JSON.
const KIND = { event: "NODE_KIND_EVENT", action: "NODE_KIND_ACTION", value: "NODE_KIND_VALUE", flow: "NODE_KIND_FLOW" } as const;
function nodeTypeJson(t: NodeTypeInfo): JsonObject {
  const port = (p: NodeTypeInfo["inputs"][number]): JsonObject => ({
    name: p.name,
    ...(p.execution ? { execution: true } : {}),
    ...(p.type ? { type: p.type } : {}),
    ...(p.required ? { required: true } : {}),
  });
  return {
    name: t.name,
    kind: KIND[t.kind] ?? "NODE_KIND_UNSPECIFIED",
    inputs: t.inputs.map(port),
    outputs: t.outputs.map(port),
    ...(t.timeout ? { timeout: t.timeout } : {}),
    ...(t.version ? { version: t.version } : {}),
  };
}

const CODE: Record<number, Code> = { 400: Code.InvalidArgument, 403: Code.PermissionDenied, 404: Code.NotFound, 409: Code.Aborted, 413: Code.ResourceExhausted, 429: Code.ResourceExhausted };

/** Core's errors as Connect codes, the message kept; never a stack. */
function connectError(e: unknown): ConnectError {
  if (e instanceof ConnectError) return e;
  const a = errorAnswer(e);
  if (a.status >= 500) console.error(e);
  return new ConnectError(a.message, CODE[a.status] ?? Code.Internal);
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
      listAllNodeTypes: () => fromJson(ListAllNodeTypesResponseSchema, { types: lib(s).nodeTypes().map(nodeTypeJson) }),
      listWorkflows: async (req) => {
        const list = await workflowSummaries(s.engine, lib(s), req.scope || undefined);
        return fromJson(ListWorkflowsResponseSchema, {
          workflows: list.map((w) => ({
            id: w.id,
            ...(w.name ? { name: w.name } : {}),
            nodes: w.nodes,
            updatedAt: iso(w.updatedAt),
            ...(w.lastRun ? { lastRun: { run: w.lastRun.run, status: `RUN_STATUS_${w.lastRun.status.toUpperCase()}`, startedAt: iso(w.lastRun.startedAt) } } : {}),
          })),
        });
      },
      getWorkflow: (req) => {
        const id = workflowId(req.id);
        const w = lib(s).workflows.read(id);
        if (!w) throw new ConnectError(`no workflow ${id}`, Code.NotFound);
        return create(GetWorkflowResponseSchema, { id, graph: graphToProto(w.graph, `workflows/${id}.json`), updatedAt: timestampFromMs(w.updatedAt) });
      },
      saveWorkflow: (req) => {
        const saved = saveWorkflow(lib(s), workflowId(req.id), graphFromProto(req.graph));
        return fromJson(SaveWorkflowResponseSchema, { id: saved.id, updatedAt: iso(saved.updatedAt), problems: saved.problems.map(problemJson) });
      },
      checkGraph: (req) => {
        const graph = graphFromProto(req.graph);
        return fromJson(CheckGraphResponseSchema, { problems: checkGraph(graph, lib(s).typesFor(graph)).map(problemJson) });
      },
      getSettings: () => {
        if (!s.settings) throw new ConnectError("this host has no settings to show", Code.Unimplemented);
        const { limits, telemetry } = s.settings();
        // Only these fields, by name: nothing else the host keeps (OTLP headers above all) can ride along.
        return fromJson(GetSettingsResponseSchema, {
          limits: Object.fromEntries(Object.entries(limits).map(([k, v]) => [k, { ...(v.concurrent ? { concurrent: v.concurrent } : {}), ...(v.perMinute ? { perMinute: v.perMinute } : {}) }])),
          telemetry: { ...(telemetry.endpoint ? { endpoint: telemetry.endpoint } : {}), ...(telemetry.service ? { service: telemetry.service } : {}) },
        });
      },
  };
  return (router: ConnectRouter) => router.service(LibraryService, impl);
}

function problemJson(p: { node?: string; port?: string; wire?: string; message: string; severity: "error" | "warning" }): JsonObject {
  return { ...p, severity: p.severity === "error" ? "GRAPH_PROBLEM_SEVERITY_ERROR" : "GRAPH_PROBLEM_SEVERITY_WARNING" };
}

/** A Node request handler for LibraryService, Connect protocol only (JSON and binary). */
export function libraryHandler(s: LibraryServing): (req: IncomingMessage, res: ServerResponse) => void {
  return connectNodeAdapter({
    routes: libraryRoutes(s),
    grpc: false,
    grpcWeb: false,
    readMaxBytes: BODY_MAX.graph,
    interceptors: [toConnectErrors],
  });
}
