// LibraryService over Connect on `buffaflow dev`: the same folder, node types, checks and settings as the HTTP routes.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { create, fromBinary, fromJson, toBinary, toJson } from "@bufbuild/protobuf";
import { timestampMs } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError, createClient, type Client } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Graph } from "@buffaflow/core";
import { GetWorkflowResponseSchema, GraphProblemSeverity, GraphSchema, LibraryService, NodeKind, RunStatus, SaveWorkflowRequestSchema } from "@buffaflow/proto";
import { startDev, type DevServer } from "../src/dev.ts";
import { scaffold } from "../src/scaffold.ts";
import { parseArgs } from "../src/util.ts";
import { tmp } from "./helpers.ts";

const io = { out: () => {}, err: () => {}, color: false };

let dev: DevServer | undefined;
let dir: string;

async function start(): Promise<{ lib: Client<typeof LibraryService>; wf: string }> {
  dir = tmp();
  const fixtures = join(dir, "fixtures.json");
  writeFileSync(
    fixtures,
    JSON.stringify({
      nodeTypes: { "demo.notify": { kind: "action", inputs: [{ name: "run", execution: true }, { name: "text", type: "text", required: true }], outputs: [{ name: "then", execution: true }] } },
      limits: { "demo.notify": { concurrent: 2 }, "*": { perMinute: 60 } },
    }),
  );
  dev = await startDev(parseArgs(["--port", "0", "--memory", "--quiet", "--host", fixtures, "--ui", join(dir, "no-ui"), "--workflows", join(dir, "wf")]), io);
  const transport = createConnectTransport({ baseUrl: dev.url, httpVersion: "1.1" });
  return { lib: createClient(LibraryService, transport), wf: join(dir, "wf") };
}

const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return ConnectError.from(e).code;
  }
  return "no error";
};

const saved = { ...process.env };
beforeEach(() => {
  for (const k of Object.keys(process.env)) if (k.startsWith("OTEL_")) delete process.env[k];
});
afterEach(async () => {
  await dev?.close();
  dev = undefined;
  process.env = { ...saved };
});

describe("LibraryService on buffaflow dev", () => {
  it("saves a workflow, reads the same graph back and lists it", async () => {
    const { lib } = await start();
    const { graph } = scaffold("hello");
    const save = await lib.saveWorkflow({ id: "hello", graph: fromJson(GraphSchema, graph as never) });
    expect(save.id).toBe("hello");
    expect(save.problems).toEqual([]);
    const got = await lib.getWorkflow({ id: "hello" });
    // What went in comes out: the file holds proto JSON, and the zeros proto3 leaves out are put back.
    expect(toJson(GraphSchema, got.graph!)).toEqual(toJson(GraphSchema, fromJson(GraphSchema, graph as never)));
    expect(timestampMs(got.updatedAt!)).toBe(timestampMs(save.updatedAt!));
    const { workflows } = await lib.listWorkflows({});
    expect(workflows.map((w) => [w.id, w.nodes])).toEqual([["hello", graph.nodes.length]]);
    expect(workflows[0]!.lastRun).toBeUndefined();
  });

  it("carries a workflow's name, and a save without one keeps it", async () => {
    // The fields themselves, through the wire both ways: set, and empty (not said).
    for (const name of ["Weekly digest", ""]) {
      const get = create(GetWorkflowResponseSchema, { id: "weekly-digest", name });
      expect(fromBinary(GetWorkflowResponseSchema, toBinary(GetWorkflowResponseSchema, get)).name).toBe(name);
      const save = create(SaveWorkflowRequestSchema, { id: "weekly-digest", name });
      expect(fromBinary(SaveWorkflowRequestSchema, toBinary(SaveWorkflowRequestSchema, save)).name).toBe(name);
    }

    const { lib, wf } = await start();
    const graph = fromJson(GraphSchema, scaffold("hello").graph as never);
    await lib.saveWorkflow({ id: "weekly-digest", graph, name: "Weekly digest" });
    expect((await lib.getWorkflow({ id: "weekly-digest" })).name).toBe("Weekly digest");
    expect((await lib.listWorkflows({})).workflows.map((w) => [w.id, w.name])).toEqual([["weekly-digest", "Weekly digest"]]);
    // In the file, beside the graph's keys.
    expect(JSON.parse(readFileSync(join(wf, "weekly-digest.json"), "utf8")).name).toBe("Weekly digest");

    // The editor saves without a name: the name stays.
    await lib.saveWorkflow({ id: "weekly-digest", graph });
    expect((await lib.getWorkflow({ id: "weekly-digest" })).name).toBe("Weekly digest");
    // A new name replaces it.
    await lib.saveWorkflow({ id: "weekly-digest", graph, name: "Weekly news" });
    expect((await lib.getWorkflow({ id: "weekly-digest" })).name).toBe("Weekly news");
    // One saved without a name never had one.
    await lib.saveWorkflow({ id: "plain", graph });
    expect((await lib.getWorkflow({ id: "plain" })).name).toBe("");
    // A name of 200 characters after trimming is taken; a longer one is refused whole (invalid_argument), and the
    // name the workflow had stays.
    const most = "x".repeat(200);
    await lib.saveWorkflow({ id: "weekly-digest", graph, name: ` ${most} ` });
    expect((await lib.getWorkflow({ id: "weekly-digest" })).name).toBe(most);
    const err = await lib.saveWorkflow({ id: "weekly-digest", graph, name: "x".repeat(201) }).then(() => undefined, (e: ConnectError) => e);
    expect(err?.code).toBe(Code.InvalidArgument);
    expect(err?.rawMessage).toBe("name: is 201 characters long; the most is 200");
    expect((await lib.getWorkflow({ id: "weekly-digest" })).name).toBe(most);
  });

  it("gives a workflow's newest run as an enum and a Timestamp", async () => {
    const { lib } = await start();
    const { graph } = scaffold("hello");
    await lib.saveWorkflow({ id: "hello", graph: fromJson(GraphSchema, graph as never) });
    const res = await fetch(`${dev!.url}/v1/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workflow: "hello", graph }) });
    const { run } = (await res.json()) as { run: string };
    const last = (await lib.listWorkflows({})).workflows[0]!.lastRun!;
    expect(last.run).toBe(run);
    expect([RunStatus.RUNNING, RunStatus.WAITING, RunStatus.DONE]).toContain(last.status);
    expect(timestampMs(last.startedAt!)).toBeGreaterThan(Date.now() - 60_000);
  });

  it("checks a graph and names every problem with its severity", async () => {
    const { lib } = await start();
    const { graph } = scaffold("x");
    const g: Graph = { ...graph, nodes: graph.nodes.filter((n) => n.id !== "start") };
    const { problems } = await lib.checkGraph({ graph: fromJson(GraphSchema, g as never) });
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.every((p) => p.severity === GraphProblemSeverity.ERROR || p.severity === GraphProblemSeverity.WARNING)).toBe(true);
    expect(problems.some((p) => /event/i.test(p.message))).toBe(true);
  });

  it("lists node types with their kind and ports, flow types included", async () => {
    const { lib } = await start();
    const { types } = await lib.listAllNodeTypes({});
    const notify = types.find((t) => t.name === "demo.notify")!;
    expect(notify.kind).toBe(NodeKind.ACTION);
    expect(notify.inputs.map((p) => [p.name, p.execution, p.type, p.required])).toEqual([["run", true, "", false], ["text", false, "text", true]]);
    expect(types.find((t) => t.name === "flow.router")?.kind).toBe(NodeKind.FLOW);
  });

  it("serves settings without a secret", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "https://me:hunter2@otel.example.com:4318/base?api_key=sekrit";
    process.env.OTEL_EXPORTER_OTLP_HEADERS = "authorization=Bearer topsecret";
    process.env.OTEL_SERVICE_NAME = "my-dev";
    const { lib } = await start();
    const s = await lib.getSettings({});
    expect(s.limits["demo.notify"]?.concurrent).toBe(2);
    expect(s.limits["*"]?.perMinute).toBe(60);
    expect(s.telemetry?.endpoint).toBe("https://otel.example.com:4318/base");
    expect(s.telemetry?.service).toBe("my-dev");
    const text = JSON.stringify(s);
    for (const secret of ["topsecret", "Bearer", "hunter2", "me:", "sekrit"]) expect(text).not.toContain(secret);
  });

  it("answers with Connect codes: a bad id, a missing workflow, a file the protos can't carry", async () => {
    const { lib, wf } = await start();
    expect(await code(lib.getWorkflow({ id: "../etc" }))).toBe(Code.InvalidArgument);
    expect(await code(lib.getWorkflow({ id: "nope" }))).toBe(Code.NotFound);
    const { graph } = scaffold("late");
    graph.nodes[1]!.timeout = "soon"; // saved by hand: no Duration
    await lib.saveWorkflow({ id: "late", graph: fromJson(GraphSchema, scaffold("late").graph as never) });
    writeFileSync(join(wf, "late.json"), JSON.stringify(graph));
    expect(await code(lib.getWorkflow({ id: "late" }))).toBe(Code.FailedPrecondition);
  });

  it("refuses a page on another site", async () => {
    await start();
    const transport = createConnectTransport({ baseUrl: dev!.url, httpVersion: "1.1", interceptors: [(next) => (req) => (req.header.set("origin", "https://evil.example"), next(req))] });
    expect(await code(createClient(LibraryService, transport).listWorkflows({}))).not.toBe("no error");
  });
});
