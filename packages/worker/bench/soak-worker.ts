// The Worker the soak runs (`node bench/soak-worker.ts` at the repo root, in `wrangler dev --local`): the real one,
// a host whose steps park on an event that never comes, and a fetch that passes /v1 to the Engine entrypoint, as
// Spacesheep does. Not deployed.
import { WorkerEntrypoint } from "cloudflare:workers";
import type { NodeTypeInfo, StepRequest, StepResult } from "@graph-engine/core";
export * from "../src/index.ts";

const exec = (name: string) => ({ name, execution: true });
const TYPES: Record<string, NodeTypeInfo> = {
  "soak.start": { name: "soak.start", kind: "event", version: "1", inputs: [], outputs: [exec("then")] },
  "soak.park": { name: "soak.park", kind: "action", version: "1", inputs: [exec("run")], outputs: [exec("then"), exec("failed"), exec("timeout")] },
};

export class SoakSteps extends WorkerEntrypoint {
  async nodeTypes(names: string[]): Promise<NodeTypeInfo[]> {
    return names.map((n) => TYPES[n]).filter((t): t is NodeTypeInfo => t !== undefined);
  }
  async run(_req: StepRequest): Promise<StepResult> {
    return { wait: { on: "event", match: { name: "never" }, timeout: "366d" } };
  }
}

export default {
  fetch(req: Request, env: { ENGINE: Fetcher }): Promise<Response> {
    return env.ENGINE.fetch(req);
  },
} satisfies ExportedHandler<{ ENGINE: Fetcher }>;
