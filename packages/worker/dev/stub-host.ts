// A stand-in for Spacesheep's Worker in `wrangler dev --local`: the engine's HOST (GraphSteps) answers from core's
// canned host and a golden graph's .host.json, and every other request is proxied to the engine's Engine entrypoint,
// as Spacesheep proxies the runs UI's routes. Not deployed.
import { WorkerEntrypoint } from "cloudflare:workers";
import { cannedHost, testNodeTypes, type CannedHost, type HostFile, type NodeTypeInfo, type StepRequest, type StepResult } from "@graph-engine/core";

// The golden graph whose canned answers this host gives (wrangler bundles JSON imports).
import approvalResume from "../../../testdata/graphs/approval_resume.host.json";

const FILE = approvalResume as HostFile;

interface StubEnv {
  ENGINE: Fetcher;
}

// One canned host per isolate: it remembers each call's answer, so a call made again (same key, attempt, resume)
// gets the same one.
let host: CannedHost | undefined;

export class GraphSteps extends WorkerEntrypoint<StubEnv> {
  private host(): CannedHost {
    return (host ??= cannedHost(FILE));
  }

  async nodeTypes(names: string[]): Promise<NodeTypeInfo[]> {
    const types = testNodeTypes(FILE.nodeTypes);
    return names.map(types).filter((t): t is NodeTypeInfo => t !== undefined);
  }

  async run(req: StepRequest): Promise<StepResult> {
    console.log(`host: run ${req.step} (${req.node.type}) attempt ${req.attempt}${req.resume ? " resumed" : ""}`);
    return this.host().runStep(req);
  }

  async cancelJob(req: { run: string; step: string; job: string; key: string }): Promise<void> {
    console.log(`host: cancelJob ${req.job}`);
    await this.host().cancelJob?.(req);
  }
}

export default {
  fetch(req: Request, env: StubEnv): Promise<Response> {
    return env.ENGINE.fetch(req);
  },
} satisfies ExportedHandler<StubEnv>;
