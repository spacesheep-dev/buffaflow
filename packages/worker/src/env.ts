import type { Json, NodeTypeInfo, RunId, StepId, StepRequest, StepResult } from "@buffaflow/core";
import type { IndexObject } from "./index-object.ts";
import type { LimiterObject } from "./limiter-object.ts";
import type { RunObject } from "./run-object.ts";

/**
 * The host, as the engine sees it over the HOST service binding: Spacesheep's `GraphSteps` entrypoint (service `spacesheep-app`).
 * `run` does one non-flow step. `nodeTypes` is the registry: the engine needs a node type synchronously while it
 * walks, so a run fetches the types its graph uses before each engine call and keeps them in its SQLite.
 */
export interface Steps {
  run(req: StepRequest): Promise<StepResult>;
  /**
   * The types asked for that the host knows; unknown names are left out. `actor` and `scope` are the run's, from its
   * run_started (the start call's), so a host can answer per maker; a host that doesn't need them ignores them.
   */
  nodeTypes(names: string[], actor?: Json, scope?: string): Promise<NodeTypeInfo[]>;
  /** Optional: stop a hand-off (a box or machine job) when its run is cancelled. */
  cancelJob?(req: { run: RunId; step: StepId; job: string; key: string }): Promise<void>;
}

export interface Env {
  RUN: DurableObjectNamespace<RunObject>;
  INDEX: DurableObjectNamespace<IndexObject>;
  LIMITER: DurableObjectNamespace<LimiterObject>;
  HOST: Fetcher & Steps;
  /**
   * "connect": the host serves HostService (host.proto) with Connect on its fetch, and the engine calls that through
   * the binding. Unset: the Workers-RPC `Steps` methods, as before.
   */
  HOST_PROTOCOL?: string;
  /** JSON: {"*": {concurrent, perMinute}, "<node type>": {...}, "leaseMs"?: number}. */
  LIMITS?: string;
  /** A run that stops mid-step is woken again after this many ms without progress. Default 10000. */
  RESUME_AFTER_MS?: string;
  /** A quiet live view is sent a blank line this often (ms), which is how a reader that left is found. Default 15000. */
  WATCH_PING_MS?: string;
  /** "0": no W3C trace context on host calls (StepRequest.trace). On by default. */
  TRACE_CONTEXT?: string;
  /** "1" lets a test put a run on a clock it moves itself (test/wrangler.toml only). */
  ALLOW_TEST_CLOCK?: string;
  /** Test configs only: the core this build was made with, for the suite to check it runs the one it means to. */
  TEST_ENGINE?: string;
}

/** A Durable Object's methods as its stub gives them: every call async. Keeps RPC's deep types out of the checker. */
export type Remote<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => infer R ? (...args: A) => Promise<Awaited<R>> : never;
};
