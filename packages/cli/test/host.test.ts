import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import type { Graph, StepRequest } from "@graph-engine/core";
import { FixtureHost, HttpHost, fill } from "../src/host.ts";
import { inferNodeTypes } from "../src/types.ts";

const req = (over: Partial<StepRequest> = {}): StepRequest => ({
  run: "run_1",
  step: "notify",
  node: { id: "notify", type: "slack.post" },
  input: { text: "hi", n: 3 },
  key: "run_1/notify",
  attempt: 1,
  deadline: Date.now() + 5000,
  scope: "local",
  ...over,
});

const graph: Graph = {
  version: "1",
  nodes: [
    { id: "ev", type: "github.pr.merged" },
    { id: "find", type: "records.find", values: { table: "prs" } },
    { id: "notify", type: "slack.post" },
    { id: "fmt", type: "text.format" },
    { id: "route", type: "flow.router" },
  ],
  wires: [
    { from: { node: "ev", port: "then" }, to: { node: "find", port: "run" } },
    { from: { node: "find", port: "then" }, to: { node: "route", port: "run" } },
    { from: { node: "route", port: "big" }, to: { node: "notify", port: "run" } },
    { from: { node: "find", port: "record" }, to: { node: "fmt", port: "value" } },
    { from: { node: "fmt", port: "text" }, to: { node: "notify", port: "text" } },
    { from: { node: "ev", port: "pr" }, to: { node: "find", port: "id" } },
  ],
};

describe("inferNodeTypes", () => {
  const byName = Object.fromEntries(inferNodeTypes(graph).map((t) => [t.name, t]));
  it("leaves flow nodes to the core", () => expect(byName["flow.router"]).toBeUndefined());
  it("tells events, actions and values apart", () => {
    expect(byName["github.pr.merged"]!.kind).toBe("event");
    expect(byName["records.find"]!.kind).toBe("action");
    expect(byName["slack.post"]!.kind).toBe("action");
    expect(byName["text.format"]!.kind).toBe("value");
  });
  it("gives every action then and failed, and keeps typed-in and wired inputs", () => {
    const find = byName["records.find"]!;
    expect(find.outputs.filter((p) => p.execution).map((p) => p.name).sort()).toEqual(["failed", "then"]);
    expect(find.outputs.find((p) => p.name === "record")?.execution).toBeUndefined();
    expect(find.inputs.map((p) => p.name).sort()).toEqual(["id", "run", "table"]);
  });
});

describe("FixtureHost", () => {
  it("answers by node id before node type", async () => {
    const host = new FixtureHost({
      nodes: { notify: { done: { outputs: { by: "node" } } } },
      types: { "slack.post": { done: { outputs: { by: "type" } } } },
    });
    expect(await host.runStep(req())).toEqual({ done: { outputs: { by: "node" } } });
    expect(await host.runStep(req({ node: { id: "other", type: "slack.post" } }))).toEqual({ done: { outputs: { by: "type" } } });
  });

  it("fails clearly, without retries, when no fixture matches", async () => {
    const r = await new FixtureHost({}).runStep(req());
    expect(r).toMatchObject({ failed: { retryable: false } });
    expect(JSON.stringify(r)).toContain('no fixture for node \\"notify\\"');
  });

  it("gives one answer per attempt, the last repeating", async () => {
    const host = new FixtureHost({ nodes: { notify: [{ failed: { message: "busy" } }, { done: {} }] } });
    expect(await host.runStep(req({ attempt: 1 }))).toEqual({ failed: { message: "busy" } });
    expect(await host.runStep(req({ attempt: 2 }))).toEqual({ done: {} });
    expect(await host.runStep(req({ attempt: 5 }))).toEqual({ done: {} });
  });

  it("fills {{refs}} from the request", async () => {
    const host = new FixtureHost({ nodes: { notify: { done: { outputs: { echo: "{{input.text}}", n: "{{input.n}}", s: "{{step}}#{{attempt}}" } } } } });
    expect(await host.runStep(req())).toEqual({ done: { outputs: { echo: "hi", n: 3, s: "notify#1" } } });
  });

  it("answers a resumed wait from the signal, or its timeout port", async () => {
    const host = new FixtureHost({ nodes: { notify: { wait: { on: "answer", match: { name: "approve" }, timeout: "1d" } } } });
    expect(await host.runStep(req())).toMatchObject({ wait: { on: "answer" } });
    const signal = { id: "s1", name: "approve", payload: { ok: true } };
    expect(await host.runStep(req({ resume: { signal } }))).toEqual({ done: { outputs: { ok: true } } });
    expect(await host.runStep(req({ resume: { timedOut: true } }))).toEqual({ done: { port: "timeout" } });
    const custom = new FixtureHost({
      nodes: { notify: { wait: { on: "answer", timeout: "1d" }, onSignal: { done: { port: "{{signal.payload.decision}}" } } } },
    });
    expect(await custom.runStep(req({ resume: { signal: { id: "s", name: "answer", payload: { decision: "yes" } } } }))).toEqual({
      done: { port: "yes" },
    });
  });

  it("waits out a delay, and logs each call's start and end", async () => {
    const log = join(mkdtempSync(join(tmpdir(), "ge-cli-")), "calls.jsonl");
    const host = new FixtureHost({ nodes: { notify: { done: {}, delay: "50ms" } } }, log);
    const t0 = Date.now();
    await host.runStep(req());
    expect(Date.now() - t0).toBeGreaterThanOrEqual(45);
    const lines = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((l) => l.phase)).toEqual(["start", "end"]);
    expect(lines[1]).toMatchObject({ key: "run_1/notify", attempt: 1, result: { done: {} } });
  });

  it("knows types from learned graphs, with the registry on top", () => {
    const host = new FixtureHost({ registry: { "slack.post": { version: "2" } } });
    expect(host.nodeType("records.find")).toBeUndefined();
    host.learn(graph);
    expect(host.nodeType("records.find")?.kind).toBe("action");
    expect(host.nodeType("slack.post")).toMatchObject({ kind: "action", version: "2" });
    expect(host.nodeType("nope.nope")).toBeUndefined();
  });
});

describe("fill", () => {
  it("leaves unknown refs empty and keeps other text", () => {
    expect(fill("a {{nope}} b {{input.n}}", req())).toBe("a  b 3");
    expect(fill(["{{input}}"], req())).toEqual([{ text: "hi", n: 3 }]);
  });
});

describe("HttpHost", () => {
  async function serve(handler: (body: StepRequest) => { status: number; body: string } | "hang") {
    const server = createServer(async (rq, rs) => {
      let text = "";
      for await (const c of rq) text += c;
      const out = handler(JSON.parse(text));
      if (out === "hang") return;
      rs.writeHead(out.status, { "content-type": "application/json" });
      rs.end(out.body);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { url, close: () => { server.closeAllConnections(); server.close(); } };
  }

  it("posts the StepRequest to /steps/run and returns its StepResult", async () => {
    let seen: StepRequest | undefined;
    const s = await serve((body) => ((seen = body), { status: 200, body: JSON.stringify({ done: { outputs: { ok: 1 } } }) }));
    try {
      expect(await new HttpHost(s.url + "/").runStep(req())).toEqual({ done: { outputs: { ok: 1 } } });
      expect(seen?.key).toBe("run_1/notify");
    } finally {
      s.close();
    }
  });

  it("maps 5xx to a retryable failure, 4xx and junk to a final one", async () => {
    const s = await serve((b) => (b.attempt === 1 ? { status: 503, body: "down" } : b.attempt === 2 ? { status: 403, body: "no" } : { status: 200, body: "[1]" }));
    try {
      const h = new HttpHost(s.url);
      expect(await h.runStep(req({ attempt: 1 }))).toMatchObject({ failed: { retryable: true } });
      expect(await h.runStep(req({ attempt: 2 }))).toMatchObject({ failed: { retryable: false } });
      expect(await h.runStep(req({ attempt: 3 }))).toMatchObject({ failed: { retryable: false } });
    } finally {
      s.close();
    }
  });

  it("says the outcome is unknown when the host takes the request and never answers", async () => {
    const s = await serve(() => "hang");
    try {
      const r = await new HttpHost(s.url).runStep(req({ deadline: Date.now() + 100 }));
      expect(r).toMatchObject({ failed: { unknownOutcome: true } });
    } finally {
      s.close();
    }
  });

  it("says a refused connection is retryable", async () => {
    const r = await new HttpHost("http://127.0.0.1:1").runStep(req());
    expect(r).toMatchObject({ failed: { retryable: true } });
  });
});
