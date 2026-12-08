// What the bench Worker adds to the real one: a host that answers every step at once, and (for `node bench/dev.ts`
// through `wrangler dev`) the runs UI's /v1 HTTP routes in front, passed to the Engine entrypoint as Spacesheep would.
import { WorkerEntrypoint } from "cloudflare:workers";
import { fetchHandler, hostRoutes } from "@buffaflow/connect";
import type { NodeTypeInfo, RunId, RunView, StepRequest, StepResult } from "@buffaflow/core";
import { RunObject as Run } from "../src/run-object.ts";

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

/** The real run object, plus the BENCH_REV of the deploy it runs on. On Cloudflare a new run object can still start on
 *  the previous deploy (its code and vars) for a while after the front door answers from the new one, so x-bench-rev
 *  alone doesn't say which LIMITS a run had: /bench/spent gives each run object's own. */
export class RunObject extends Run {
  /** Whole views read while the run was still going (a poll of GET /v1/runs/<run>), and the ms they took on this
   *  object's clock. On Cloudflare that clock stands still while code runs, so the ms can read 0 there: the front
   *  door's x-bench-ms is the time to trust. */
  private views = { views: 0, viewsMs: 0 };
  benchRev(): string {
    return (this.env as { BENCH_REV?: string }).BENCH_REV ?? "";
  }
  benchViews(): { views: number; viewsMs: number } {
    return { ...this.views };
  }
  override async getRun(run: RunId): Promise<RunView | undefined> {
    const t0 = Date.now();
    const view = await super.getRun(run);
    if (view && view.index.endedAt === undefined) {
      this.views.views++;
      this.views.viewsMs += Date.now() - t0;
    }
    return view;
  }
}

/** The bench's front door: /v1 goes to the Engine over its service binding (the deployed Worker has no public route).
 *  /bench/spent/<run> is that run object's own account of its waits (RunObject.status), for bench/cloud.ts, with the
 *  whole views it gave mid-run; /bench/state/<run> is its status alone. x-bench-ms on a /v1 answer is this door's wait for it.
 *  BENCH_REV (bench/cloud.sh sets it on each deploy) comes back as x-bench-rev, so a cold rep knows the new deploy answered.
 *  GET /bench/rev answers it alone, touching neither the Engine nor a run object: cloud.sh polls it after a deploy until
 *  the new version answers, so the cold rep after it meets a new run object, not the old deploy. */
export default {
  async fetch(req: Request, env: { ENGINE: Fetcher; RUN: DurableObjectNamespace; BENCH_REV?: string }): Promise<Response> {
    const path = new URL(req.url).pathname;
    if (path === "/bench/rev") return new Response(env.BENCH_REV ?? "", { headers: { "x-bench-rev": env.BENCH_REV ?? "" } });
    if (path.startsWith("/bench/spent/")) {
      // A failure comes back as JSON with its message, not as Cloudflare's error page, so cloud.ts can say what it was.
      try {
        const stub = env.RUN.getByName(path.slice("/bench/spent/".length)) as unknown as { status(): Promise<{ lastSeq: number; spent: Record<string, number> }>; benchRev(): Promise<string>; benchViews(): Promise<Record<string, number>> };
        const [st, rev, views] = await Promise.all([stub.status(), stub.benchRev(), stub.benchViews()]);
        return Response.json({ entries: st.lastSeq, rev, ...st.spent, ...views });
      } catch (err) {
        return Response.json({ error: err instanceof Error ? `${err.name}: ${err.message}` : String(err) }, { status: 500 });
      }
    }
    if (path.startsWith("/bench/state/")) {
      // The run's status alone, from its own index row: what `--poll status` asks instead of the whole view.
      const stub = env.RUN.getByName(path.slice("/bench/state/".length)) as unknown as { status(): Promise<{ runStatus?: string }> };
      return Response.json({ status: (await stub.status()).runStatus });
    }
    if (!path.startsWith("/v1/")) return new Response("not found", { status: 404 });
    const t0 = Date.now();
    const res = await env.ENGINE.fetch(req);
    const out = new Response(res.body, res);
    // This door's wait for the Engine's answer (the run object's work and the hops to it; no internet in it).
    out.headers.set("x-bench-ms", String(Date.now() - t0));
    if (env.BENCH_REV) out.headers.set("x-bench-rev", env.BENCH_REV);
    return out;
  },
} satisfies ExportedHandler<{ ENGINE: Fetcher; RUN: DurableObjectNamespace; BENCH_REV?: string }>;
