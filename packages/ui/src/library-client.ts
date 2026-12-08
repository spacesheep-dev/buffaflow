// The library's calls (workflows, node types, settings) over Connect: LibraryService in proto/graphengine/v1/library.proto.
// The protos are the wire; the screens get the contract's types, converted here once with core's mappers.
import { Code, ConnectError, createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-web";
import { graphFromProto, nodeTypeFromProto, runStatusFromProto, timeFromProto, type NodeTypeInfo, type SettingsView, type WorkflowSummary } from "@graph-engine/core";
import { LibraryService } from "@graph-engine/proto";
import { ApiError, OfflineError, type WorkflowDetail } from "./api.ts";

export interface LibraryCalls {
  listWorkflows(): Promise<WorkflowSummary[]>;
  getWorkflow(id: string): Promise<WorkflowDetail>;
  /** undefined: the host keeps no library (the Worker), so the graph is drawn from its wires alone. */
  nodeTypes(): Promise<NodeTypeInfo[] | undefined>;
  /** undefined: the host has no settings to show. */
  settings(): Promise<SettingsView | undefined>;
}

/** Connect's codes as the HTTP statuses the screens already tell apart (404 above all). */
const STATUS: Partial<Record<Code, number>> = {
  [Code.InvalidArgument]: 400,
  [Code.FailedPrecondition]: 400,
  [Code.PermissionDenied]: 403,
  [Code.NotFound]: 404,
  [Code.Unimplemented]: 404,
  [Code.Aborted]: 409,
  [Code.ResourceExhausted]: 429,
  [Code.Unavailable]: 503,
};

export function libraryOverConnect(base: string): LibraryCalls {
  // A fetch that fails (offline, nothing listening) is told apart from an answer that is an error.
  const fetchOrOffline: typeof fetch = async (input, init) => {
    try {
      return await fetch(input, init);
    } catch (e) {
      throw new OfflineError(String(input).replace(base, ""), e);
    }
  };
  const lib = createClient(LibraryService, createConnectTransport({ baseUrl: base, fetch: fetchOrOffline }));

  async function call<T>(name: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      const err = ConnectError.from(e);
      if (err.cause instanceof OfflineError) throw err.cause;
      throw new ApiError(STATUS[err.code] ?? 500, Code[err.code] ?? "unknown", err.rawMessage, `${LibraryService.typeName}/${name}`);
    }
  }
  const absent = async <T>(name: string, fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await call(name, fn);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return undefined;
      throw e;
    }
  };

  return {
    listWorkflows: () =>
      call("ListWorkflows", async () =>
        (await lib.listWorkflows({})).workflows.map((w) => {
          const s: WorkflowSummary = { id: w.id, nodes: w.nodes, updatedAt: w.updatedAt ? timeFromProto(w.updatedAt) : 0 };
          if (w.name) s.name = w.name;
          if (w.lastRun) s.lastRun = { run: w.lastRun.run, status: runStatusFromProto(w.lastRun.status), startedAt: w.lastRun.startedAt ? timeFromProto(w.lastRun.startedAt) : 0 };
          return s;
        }),
      ),
    getWorkflow: (id) =>
      call("GetWorkflow", async () => {
        const r = await lib.getWorkflow({ id });
        return { id: r.id, graph: graphFromProto(r.graph), updatedAt: r.updatedAt ? timeFromProto(r.updatedAt) : 0 };
      }),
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
