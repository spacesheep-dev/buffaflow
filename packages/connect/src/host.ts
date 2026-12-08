// HostService (host.proto): the engine's side, a Host that calls it, and a host's side for one written in JS.
import { create } from "@bufbuild/protobuf";
import { createClient, type ConnectRouter, type Transport } from "@connectrpc/connect";
import { nodeTypeFromProto, nodeTypeToProto, stepRequestFromProto, stepRequestToProto, stepResultFromProto, stepResultToProto, type Host, type NodeTypeInfo, type StepRequest, type StepResult } from "@graph-engine/core";
import { CancelJobResponseSchema, HostService, ListNodeTypesResponseSchema } from "@graph-engine/proto";
import { connectError } from "./errors.ts";

/** A Host over Connect. Its registry is asked for with loadNodeTypes(); nodeType() answers from the last answer. */
export interface ConnectHost extends Required<Host> {
  /** ListNodeTypes: every type the host has. Call it before the engine walks a graph, and again to see new types. */
  loadNodeTypes(): Promise<NodeTypeInfo[]>;
}

/**
 * The host behind a transport, as the engine's Host. In a Worker the transport is the service binding:
 * `connectHost(fetchTransport(env.HOST))`. The step's trace context goes as traceparent and tracestate headers too.
 */
export function connectHost(transport: Transport): ConnectHost {
  const client = createClient(HostService, transport);
  const types = new Map<string, NodeTypeInfo>();
  return {
    async runStep(req: StepRequest): Promise<StepResult> {
      const headers: Record<string, string> = {};
      if (req.trace) {
        headers.traceparent = req.trace.traceparent;
        if (req.trace.tracestate) headers.tracestate = req.trace.tracestate;
      }
      return stepResultFromProto(await client.runStep(stepRequestToProto(req), { headers }));
    },
    async cancelJob(req) {
      await client.cancelJob(req);
    },
    nodeType: (name) => types.get(name),
    async loadNodeTypes() {
      const list = (await client.listNodeTypes({})).types.map(nodeTypeFromProto);
      types.clear();
      for (const t of list) types.set(t.name, t);
      return list;
    },
  };
}

/** What a host written in JS gives to serve HostService. */
export interface HostCalls {
  runStep(req: StepRequest): Promise<StepResult>;
  cancelJob?(req: { run: string; step: string; job: string; key: string }): Promise<void>;
  nodeTypes(): NodeTypeInfo[] | Promise<NodeTypeInfo[]>;
}

/** HostService's routes for a ConnectRouter. */
export function hostRoutes(host: HostCalls): (router: ConnectRouter) => void {
  const call = <I, O>(fn: (req: I) => Promise<O>) => async (req: I): Promise<O> => {
    try {
      return await fn(req);
    } catch (err) {
      throw connectError(err);
    }
  };
  return (router) => {
    router.rpc(HostService.method.runStep, call(async (req) => stepResultToProto(await host.runStep(stepRequestFromProto(req)))));
    router.rpc(HostService.method.cancelJob, call(async (req) => {
      await host.cancelJob?.({ run: req.run, step: req.step, job: req.job, key: req.key });
      return create(CancelJobResponseSchema);
    }));
    router.rpc(HostService.method.listNodeTypes, call(async () => create(ListNodeTypesResponseSchema, { types: (await host.nodeTypes()).map(nodeTypeToProto) })));
  };
}
