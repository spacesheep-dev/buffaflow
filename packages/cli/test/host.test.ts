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
  it("answers by step id, then node id, then node type", async () => {
    const host = new FixtureHost({
      steps: {
        "send[1].notify": { done: { outputs: { by: "step" } } },
        notify: { done: { outputs: { by: "node" } } },
        "slack.post": { done: { outputs: { by: "type" } } },
      },
    });
    expect(await host.runStep(req({ step: "send[1].notify", key: "k1" }))).toEqual({ done: { outputs: { by: "step" } } });
    expect(await host.runStep(req())).toEqual({ done: { outputs: { by: "node" } } });
    expect(await host.runStep(req({ step: "other", node: { id: "other", type: "slack.post" } }))).toEqual({ done: { outputs: { by: "type" } } });
  });

  it("answers done with {} when no fixture matches, as test graphs do", async () => {
    expect(await new FixtureHost({}).runStep(req())).toEqual({ done: {} });
  });

  it("gives one answer per call, the last repeating, counted per run", async () => {
    const host = new FixtureHost({ steps: { notify: [{ failed: { message: "busy" } }, { done: {} }] } });
    expect(await host.runStep(req())).toEqual({ failed: { message: "busy" } });
    expect(await host.runStep(req())).toEqual({ done: {} });
    expect(await host.runStep(req())).toEqual({ done: {} });
    expect(await host.runStep(req({ run: "run_2", key: "run_2/notify" }))).toEqual({ failed: { message: "busy" } });
  });

  it("echoes, throws, and fills {{refs}} from the request", async () => {
    const host = new FixtureHost({
      steps: {
        a: { echo: true },
        b: { throw: "kaput" },
        notify: { done: { outputs: { echo: "{{input.text}}", n: "{{input.n}}", s: "{{step}}#{{attempt}}" } } },
      },
    });
    expect(await host.runStep(req({ step: "a", node: { id: "a", type: "x" } }))).toEqual({ done: { outputs: { text: "hi", n: 3 } } });
    await expect(host.runStep(req({ step: "b", node: { id: "b", type: "x" } }))).rejects.toThrow("kaput");
    expect(await host.runStep(req())).toEqual({ done: { outputs: { echo: "hi", n: 3, s: "notify#1" } } });
  });

  it("answers a resumed wait from the list, else from the signal or its timeout port", async () => {
    const wait = { wait: { on: "answer" as const, timeout: "1d" } };
    const listed = new FixtureHost({ steps: { notify: [wait, { done: { port: "{{signal.payload.decision}}" } }] } });
    expect(await listed.runStep(req())).toEqual(wait);
    const signal = { id: "s", name: "answer", payload: { decision: "yes" } };
    expect(await listed.runStep(req({ resume: { signal } }))).toEqual({ done: { port: "yes" } });

    const lone = new FixtureHost({ steps: { notify: wait } });
    expect(await lone.runStep(req())).toEqual(wait);
    expect(await lone.runStep(req({ resume: { signal } }))).toEqual({ done: { outputs: { decision: "yes" } } });
    expect(await lone.runStep(req({ key: "k2" }))).toEqual(wait);
    expect(await lone.runStep(req({ key: "k2", resume: { timedOut: true } }))).toEqual({ done: { port: "timeout" } });
  });

  it("waits out a delay, and logs each call's start and end", async () => {
    const log = join(mkdtempSync(join(tmpdir(), "ge-cli-")), "calls.jsonl");
    const host = new FixtureHost({ steps: { notify: { done: {}, delay: "50ms" } } }, log);
    const t0 = Date.now();
    await host.runStep(req());
    expect(Date.now() - t0).toBeGreaterThanOrEqual(45);
    const lines = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((l) => l.phase)).toEqual(["start", "end"]);
    expect(lines[1]).toMatchObject({ key: "run_1/notify", attempt: 1, result: { done: {} } });
  });

  it("knows types from learned graphs, with nodeTypes and answer ports on top", () => {
    const host = new FixtureHost({
      nodeTypes: { "slack.post": { version: "2" } },
      steps: { find: { done: { port: "missing" } } },
    });
    expect(host.nodeType("records.find")).toBeUndefined();
    host.learn({ ...graph, wires: [...graph.wires, { from: { node: "find", port: "missing" }, to: { node: "fmt", port: "x" } }] });
    expect(host.nodeType("records.find")?.outputs.find((p) => p.name === "missing")).toEqual({ name: "missing", execution: true });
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
