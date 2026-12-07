// The Worker the bench runs: the real one, plus a host that answers every step at once.
import { WorkerEntrypoint } from "cloudflare:workers";
import type { NodeTypeInfo, StepRequest, StepResult } from "@graph-engine/core";
export * from "../src/index.ts";
export { default } from "../src/index.ts";

const exec = (name: string) => ({ name, execution: true });
const TYPES: Record<string, NodeTypeInfo> = {
  "bench.start": { name: "bench.start", kind: "event", version: "1", inputs: [], outputs: [exec("then")] },
  "bench.step": { name: "bench.step", kind: "action", version: "1", inputs: [exec("run")], outputs: [exec("then"), exec("failed")] },
};

export class BenchSteps extends WorkerEntrypoint {
  async nodeTypes(names: string[]): Promise<NodeTypeInfo[]> {
    return names.map((n) => TYPES[n]).filter((t): t is NodeTypeInfo => t !== undefined);
  }
  async run(_req: StepRequest): Promise<StepResult> {
    return { done: {} };
  }
}
