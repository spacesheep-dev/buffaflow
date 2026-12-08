// The mock's LibraryService over Connect, as `buffaflow dev` serves it, with the same /x/<flags> states as the
// mock's HTTP routes: fail, fail-list, fail-run, empty, no-library (a host that keeps no graphs, as the Worker).
import type { IncomingMessage, ServerResponse } from "node:http";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, createContextKey, createContextValues, type ServiceImpl } from "@connectrpc/connect";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import { LibraryService } from "@buffaflow/proto";
import { ArchiveWorkflowResponseSchema, GetSettingsResponseSchema, GetWorkflowResponseSchema, GraphProblemSeverity, ListAllNodeTypesResponseSchema, ListWorkflowsResponseSchema, SaveWorkflowResponseSchema } from "@buffaflow/proto";
import type { RunIndexRow } from "../../core/src/contract.ts";
import { checkGraph } from "../../core/src/check.ts";
import { graphFromProto, graphToProto, nodeTypeToProto, runStatusToProto, timeToProto } from "../../core/src/wire.ts";
import { nodeTypes, settings, type MockWorkflow } from "./library.ts";

export const LIBRARY_PATH = `/${LibraryService.typeName}/`;

const FLAGS = createContextKey<Set<string>>(new Set());
const flagsOf = new WeakMap<IncomingMessage, Set<string>>();

export function mockLibrary(library: MockWorkflow[], newestRun: (workflow: string) => RunIndexRow | undefined) {
  // Saving keeps the graph in memory, checked against the mock's node types, as `buffaflow dev` does on disk.
  const impl: Partial<ServiceImpl<typeof LibraryService>> = {
    listAllNodeTypes: (_, ctx) => {
      const flags = gate(ctx.values.get(FLAGS), "fail-list");
      return create(ListAllNodeTypesResponseSchema, { types: flags.has("empty") ? [] : nodeTypes.map(nodeTypeToProto) });
    },
    listWorkflows: (req, ctx) => {
      const flags = gate(ctx.values.get(FLAGS), "fail-list");
      if (flags.has("empty")) return create(ListWorkflowsResponseSchema, {});
      // archived ones only when asked, as `buffaflow dev` lists them
      return create(ListWorkflowsResponseSchema, {
        workflows: library.filter((w) => req.includeArchived || !w.archivedAt).map((w) => {
          const last = newestRun(w.id);
          return {
            id: w.id,
            name: w.name ?? "",
            nodes: w.graph.nodes.length,
            updatedAt: timeToProto(w.updatedAt),
            runsAs: w.runsAs ?? "",
            ...(w.archivedAt ? { archivedAt: timeToProto(w.archivedAt) } : {}),
            ...(last ? { lastRun: { run: last.run, status: runStatusToProto(last.status), startedAt: timeToProto(last.startedAt) } } : {}),
          };
        }),
      });
    },
    getWorkflow: (req, ctx) => {
      const flags = gate(ctx.values.get(FLAGS));
      const w = flags.has("empty") ? undefined : library.find((x) => x.id === req.id);
      if (!w) throw new ConnectError(`no workflow ${req.id}`, Code.NotFound);
      if (flags.has("fail-run")) throw new ConnectError(`reading ${req.id}.json: unexpected end of JSON (mock)`, Code.Internal);
      return create(GetWorkflowResponseSchema, { id: w.id, graph: graphToProto(w.graph), updatedAt: timeToProto(w.updatedAt), runsAs: w.runsAs ?? "", name: w.name ?? "", ...(w.archivedAt ? { archivedAt: timeToProto(w.archivedAt) } : {}) });
    },
    // as `buffaflow dev`: archiving again keeps the first time; restoring clears it; a save keeps it archived
    archiveWorkflow: (req, ctx) => {
      const flags = gate(ctx.values.get(FLAGS));
      if (flags.has("fail-run")) throw new ConnectError(`writing ${req.workflow}.json: disk full (mock)`, Code.Internal);
      const w = library.find((x) => x.id === req.workflow);
      if (!w) throw new ConnectError(`no workflow ${req.workflow}`, Code.NotFound);
      if (req.archived) w.archivedAt ??= Date.now();
      else delete w.archivedAt;
      return create(ArchiveWorkflowResponseSchema, { id: w.id, ...(w.archivedAt ? { archivedAt: timeToProto(w.archivedAt) } : {}) });
    },
    saveWorkflow: (req, ctx) => {
      const flags = gate(ctx.values.get(FLAGS));
      if (flags.has("fail-run")) throw new ConnectError(`writing ${req.id}.json: disk full (mock)`, Code.Internal);
      const graph = graphFromProto(req.graph);
      const updatedAt = Date.now();
      const w = library.find((x) => x.id === req.id);
      // no name keeps the one it has
      if (w) Object.assign(w, { graph, updatedAt, ...(req.name ? { name: req.name } : {}) });
      else library.push({ id: req.id, ...(req.name ? { name: req.name } : {}), graph, updatedAt });
      const problems = checkGraph(graph, (n) => nodeTypes.find((t) => t.name === n)).map((p) => ({ node: p.node ?? "", port: p.port ?? "", wire: p.wire ?? "", message: p.message, severity: p.severity === "error" ? GraphProblemSeverity.ERROR : GraphProblemSeverity.WARNING }));
      return create(SaveWorkflowResponseSchema, { id: req.id, updatedAt: timeToProto(updatedAt), problems });
    },
    getSettings: (_, ctx) => {
      const flags = gate(ctx.values.get(FLAGS), "fail-list");
      if (flags.has("empty")) return create(GetSettingsResponseSchema, { telemetry: {} });
      return create(GetSettingsResponseSchema, {
        limits: Object.fromEntries(Object.entries(settings.limits).map(([k, v]) => [k, { concurrent: v.concurrent ?? 0, perMinute: v.perMinute ?? 0 }])),
        telemetry: { endpoint: settings.telemetry.endpoint ?? "", service: settings.telemetry.service ?? "" },
      });
    },
  };
  const handler = connectNodeAdapter({
    routes: (router) => router.service(LibraryService, impl),
    grpc: false,
    grpcWeb: false,
    contextValues: (req) => createContextValues().set(FLAGS, flagsOf.get(req as IncomingMessage) ?? new Set()),
  });
  /** `path` is the request's path with any /x/<flags> taken off. */
  return (req: IncomingMessage, res: ServerResponse, path: string, flags: Set<string>) => {
    flagsOf.set(req, flags);
    req.url = path;
    res.setHeader("access-control-allow-origin", "*");
    handler(req, res);
  };
}

/** The states every call shares: the store failing, and a host that keeps no library. */
function gate(flags: Set<string>, failing?: string): Set<string> {
  if (flags.has("fail")) throw new ConnectError("the engine's store is unavailable (mock: /x/fail)", Code.Internal);
  if (flags.has("no-library")) throw new ConnectError("this host keeps no workflows", Code.Unimplemented);
  if (failing && flags.has(failing)) throw new ConnectError("the host's registry timed out (mock)", Code.Internal);
  return flags;
}
