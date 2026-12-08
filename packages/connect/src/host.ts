// HostService (host.proto): the engine's side, a Host that calls it, and a host's side for one written in JS.
import { create } from "@bufbuild/protobuf";
import { createClient, type ConnectRouter, type Transport } from "@connectrpc/connect";
import { nodeTypeFromProto, nodeTypeToProto, stepRequestFromProto, stepRequestToProto, stepResultFromProto, stepResultToProto, valueFromProto, valueToProto, type Host, type Json, type NodeTypeInfo, type StepRequest, type StepResult } from "@buffaflow/core";
import { CancelJobResponseSchema, HostService, ListNodeTypesResponseSchema } from "@buffaflow/proto";
import { connectError } from "./errors.ts";

/** A Host over Connect. Its registry is asked for with loadNodeTypes(); nodeType() answers from what it has learnt. */
export interface ConnectHost extends Required<Host> {
  /**
   * ListNodeTypes: the named types (a graph's), or every type the host has when no names are given. Call it before
   * the engine walks a graph, and again to see new types. With names, the types learnt before are kept. `run` is the
   * run's actor and scope (from its run_started), for a host that answers per maker.
   */
  loadNodeTypes(names?: string[], run?: { actor?: Json; scope?: string }): Promise<NodeTypeInfo[]>;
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
    async loadNodeTypes(names = [], run = {}) {
      const req = { names, ...(run.scope ? { scope: run.scope } : {}), ...(run.actor !== undefined ? { actor: valueToProto(run.actor) } : {}) };
      const list = (await client.listNodeTypes(req)).types.map(nodeTypeFromProto);
      if (names.length === 0) types.clear();
      for (const t of list) types.set(t.name, t);
      return list;
    },
  };
}

/** What a host written in JS gives to serve HostService. */
export interface HostCalls {
  runStep(req: StepRequest): Promise<StepResult>;
  cancelJob?(req: { run: string; step: string; job: string; key: string }): Promise<void>;
  /**
   * The named types, or all of them for no names. Names it doesn't answer for are left out; extra types are dropped.
   * `actor` and `scope` are the run's when the engine asks for a run's graph (unset otherwise); a host may ignore them.
   */
  nodeTypes(names: string[], actor?: Json, scope?: string): NodeTypeInfo[] | Promise<NodeTypeInfo[]>;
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
    router.rpc(HostService.method.listNodeTypes, call(async (req) => {
      const types = await host.nodeTypes(req.names, req.actor ? valueFromProto(req.actor) : undefined, req.scope || undefined);
      const asked = req.names.length > 0 ? new Set(req.names) : undefined;
      return create(ListNodeTypesResponseSchema, { types: (asked ? types.filter((t) => asked.has(t.name)) : types).map(nodeTypeToProto) });
    }));
  };
}
