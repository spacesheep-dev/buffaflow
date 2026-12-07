// The Worker the bench runs: the real one, plus a host that answers every step at once.
import { WorkerEntrypoint } from "cloudflare:workers";
import type { NodeTypeInfo, StepRequest, StepResult } from "@graph-engine/core";
export * from "../src/index.ts";
export { default } from "../src/index.ts";

const exec = (name: string) => ({ name, execution: true });
const TYPES: Record<string, NodeTypeInfo> = {
  "bench.start": { name: "bench.start", kind: "event", version: "1", inputs: [], outputs: [exec("then")] },
  "bench.park": { name: "bench.park", kind: "action", version: "1", inputs: [exec("run")], outputs: [exec("then"), exec("failed"), exec("timeout")] },
  "bench.big": { name: "bench.big", kind: "action", version: "1", inputs: [exec("run"), { name: "in" }], outputs: [exec("then"), exec("failed"), { name: "value" }] },
  "bench.step": { name: "bench.step", kind: "action", version: "1", inputs: [exec("run")], outputs: [exec("then"), exec("failed")] },
};

export class BenchSteps extends WorkerEntrypoint {
  async nodeTypes(names: string[]): Promise<NodeTypeInfo[]> {
    return names.map((n) => TYPES[n]).filter((t): t is NodeTypeInfo => t !== undefined);
  }
  async run(req: StepRequest): Promise<StepResult> {
    // bench.park waits for an event that never comes: the run stays open, so there is something to resume.
    if (req.node.type === "bench.park" && !req.resume) return { wait: { on: "event", match: { name: "go" }, timeout: "300d" } };
    // bench.big gives 15 KB, just under what a journal entry keeps inline.
    if (req.node.type === "bench.big") return { done: { outputs: { value: req.key.padEnd(15_000, "x") } } };
    return { done: {} };
  }
}
