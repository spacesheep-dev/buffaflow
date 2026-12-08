// What the bench Worker adds to the real one: a host that answers every step at once, and (for `node bench/dev.ts`
// through `wrangler dev`) the runs UI's /v1 HTTP routes in front, passed to the Engine entrypoint as Spacesheep would.
import { WorkerEntrypoint } from "cloudflare:workers";
import { fetchHandler, hostRoutes } from "@buffaflow/connect";
import type { NodeTypeInfo, StepRequest, StepResult } from "@buffaflow/core";

const exec = (name: string) => ({ name, execution: true });
const TYPES: Record<string, NodeTypeInfo> = {
  "bench.start": { name: "bench.start", kind: "event", version: "1", inputs: [], outputs: [exec("then")] },
  "bench.park": { name: "bench.park", kind: "action", version: "1", inputs: [exec("run")], outputs: [exec("then"), exec("failed"), exec("timeout")] },
  "bench.big": { name: "bench.big", kind: "action", version: "1", inputs: [exec("run"), { name: "in" }], outputs: [exec("then"), exec("failed"), { name: "value" }] },
  "bench.step": { name: "bench.step", kind: "action", version: "1", inputs: [exec("run")], outputs: [exec("then"), exec("failed")] },
  // The same step under its own limit (bench/wrangler.toml: 4 at once), so a For each is refused slots on most asks.
  "bench.capped": { name: "bench.capped", kind: "action", version: "1", inputs: [exec("run")], outputs: [exec("then"), exec("failed")] },
};

export class BenchSteps extends WorkerEntrypoint {
  /** The same host as HostService over Connect, for the bench with HOST_PROTOCOL = "connect" (wrangler.connect-host.toml). */
  override async fetch(req: Request): Promise<Response> {
    const res = fetchHandler(hostRoutes({ runStep: (r) => this.run(r), nodeTypes: (names) => this.nodeTypes(names) }))(req);
    return res ?? new Response("not found", { status: 404 });
  }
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

/** The bench's front door: /v1 goes to the Engine over its service binding (the deployed Worker has no public route).
 *  BENCH_REV (bench/cloud.sh sets it on each deploy) comes back as x-bench-rev, so a cold rep knows the new deploy answered. */
export default {
  async fetch(req: Request, env: { ENGINE: Fetcher; BENCH_REV?: string }): Promise<Response> {
    if (!new URL(req.url).pathname.startsWith("/v1/")) return new Response("not found", { status: 404 });
    const res = await env.ENGINE.fetch(req);
    if (!env.BENCH_REV) return res;
    const out = new Response(res.body, res);
    out.headers.set("x-bench-rev", env.BENCH_REV);
    return out;
  },
} satisfies ExportedHandler<{ ENGINE: Fetcher; BENCH_REV?: string }>;
