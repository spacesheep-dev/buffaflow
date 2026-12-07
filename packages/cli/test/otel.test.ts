// Telemetry wiring in the CLI: `--otel` exports to an OTLP collector, the HTTP host sends traceparent, and the
// dev server's start takes the caller's trace context from the traceparent header.
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EngineApi, StartRequest, StepRequest } from "@graph-engine/core";
import { HttpHost } from "../src/host.ts";
import { createApiServer } from "../src/server.ts";
import { cli, hasEngine, tmp } from "./helpers.ts";

const TRACEPARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

/** A server that records each request's path, headers and body, and answers with `answer`. */
async function recorder(answer: (path: string) => { status: number; body: string } = () => ({ status: 200, body: "{}" })) {
  const seen: { path: string; headers: IncomingHttpHeaders; body: Buffer }[] = [];
  const server = createServer(async (rq, rs) => {
    const chunks: Buffer[] = [];
    for await (const c of rq) chunks.push(c as Buffer);
    seen.push({ path: rq.url ?? "", headers: rq.headers, body: Buffer.concat(chunks) });
    const out = answer(rq.url ?? "");
    rs.writeHead(out.status, { "content-type": "application/json" });
    rs.end(out.body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

let cleanup: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanup) c();
  cleanup = [];
});

describe("telemetry wiring", () => {
  it("the HTTP host sends the step's trace context as traceparent and tracestate", async () => {
    const host = await recorder(() => ({ status: 200, body: JSON.stringify({ done: {} }) }));
    cleanup.push(host.close);
    const req: StepRequest = {
      run: "run_1", step: "s", node: { id: "s", type: "x.y" }, input: {}, key: "run_1/s", attempt: 1, deadline: Date.now() + 5000, scope: "local",
      trace: { traceparent: TRACEPARENT, tracestate: "ge=1" },
    };
    await new HttpHost(host.url + "/").runStep(req);
    expect(host.seen[0]!.headers.traceparent).toBe(TRACEPARENT);
    expect(host.seen[0]!.headers.tracestate).toBe("ge=1");

    const { trace: _, ...plain } = req;
    await new HttpHost(host.url + "/").runStep(plain);
    expect(host.seen[1]!.headers.traceparent).toBeUndefined();
  });

  it("the dev server's start takes traceparent from the request", async () => {
    const starts: StartRequest[] = [];
    const engine = { start: async (r: StartRequest) => (starts.push(r), { run: "run_B", existing: false }) } as unknown as EngineApi;
    const server = createApiServer({ engine });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanup.push(() => {
      server.closeAllConnections();
      server.close();
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const graph = { version: "1", nodes: [], wires: [] };
    const post = (headers: Record<string, string>) =>
      fetch(`${base}/v1/runs`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ graph }) });
    expect((await post({ traceparent: TRACEPARENT, tracestate: "a=b" })).status).toBe(200);
    expect((await post({})).status).toBe(200);
    expect(starts[0]!.trace).toEqual({ traceparent: TRACEPARENT, tracestate: "a=b" });
    expect(starts[1]!.trace).toBeUndefined();
  });

  it.skipIf(!hasEngine)("--otel sends spans and metrics to the OTLP endpoint", { timeout: 20_000 }, async () => {
    const collector = await recorder();
    cleanup.push(collector.close);
    const before = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = collector.url;
    cleanup.push(() => {
      if (before === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = before;
    });
    const dir = tmp();
    await cli("new", join(dir, "hello"));
    const r = await cli("run", join(dir, "hello", "graph.json"), "--input", join(dir, "hello", "input.json"), "--memory", "--otel");
    expect(r.code, r.err).toBe(0);

    const traces = collector.seen.filter((s) => s.path === "/v1/traces");
    const metrics = collector.seen.filter((s) => s.path === "/v1/metrics");
    expect(traces.length).toBeGreaterThan(0);
    expect(metrics.length).toBeGreaterThan(0);
    const spans = Buffer.concat(traces.map((t) => t.body)).toString("latin1");
    for (const name of ["graph.run.activation", "graph.step", "graph.journal.append", "graph-engine"]) expect(spans).toContain(name);
    const points = Buffer.concat(metrics.map((m) => m.body)).toString("latin1");
    for (const name of ["graph.runs.started", "graph.step.duration", "graph.journal.append.duration"]) expect(points).toContain(name);
    // Without --otel nothing is sent.
    const n = collector.seen.length;
    expect((await cli("run", join(dir, "hello", "graph.json"), "--input", join(dir, "hello", "input.json"), "--memory")).code).toBe(0);
    expect(collector.seen.length).toBe(n);
  });
});
