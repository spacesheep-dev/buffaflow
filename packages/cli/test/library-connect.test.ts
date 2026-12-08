// LibraryService over Connect on `buffaflow dev`: the same folder, node types, checks and settings as the HTTP routes.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { create, fromBinary, fromJson, toBinary, toJson } from "@bufbuild/protobuf";
import { timestampMs } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError, createClient, type Client } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Graph } from "@buffaflow/core";
import { ArchiveWorkflowRequestSchema, ArchiveWorkflowResponseSchema, GetWorkflowResponseSchema, GraphProblemSeverity, GraphSchema, LibraryService, ListWorkflowsRequestSchema, NodeKind, RunStatus, SaveWorkflowRequestSchema, WorkflowSummarySchema } from "@buffaflow/proto";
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

  it("archives a workflow and restores it: out of the list unless asked, nothing deleted", async () => {
    // The fields themselves, through the wire both ways, at their numbers: archive and restore, asked for and not.
    for (const archived of [true, false]) {
      const req = create(ArchiveWorkflowRequestSchema, { workflow: "weekly-digest", archived });
      expect(fromBinary(ArchiveWorkflowRequestSchema, toBinary(ArchiveWorkflowRequestSchema, req))).toEqual(req);
      const list = create(ListWorkflowsRequestSchema, { scope: "s", includeArchived: archived });
      expect(fromBinary(ListWorkflowsRequestSchema, toBinary(ListWorkflowsRequestSchema, list))).toEqual(list);
    }
    expect(toBinary(ArchiveWorkflowRequestSchema, create(ArchiveWorkflowRequestSchema, { workflow: "a", archived: true }))).toEqual(new Uint8Array([0x0a, 1, 0x61, 0x10, 1]));
    expect(toBinary(ListWorkflowsRequestSchema, create(ListWorkflowsRequestSchema, { includeArchived: true }))).toEqual(new Uint8Array([0x10, 1]));
    expect(toJson(ArchiveWorkflowRequestSchema, create(ArchiveWorkflowRequestSchema, { workflow: "a", archived: true }))).toEqual({ workflow: "a", archived: true });
    expect(toJson(ListWorkflowsRequestSchema, create(ListWorkflowsRequestSchema, { includeArchived: true }))).toEqual({ includeArchived: true });
    const at = { seconds: 1_800_000_000n, nanos: 0 };
    for (const [schema, field] of [[ArchiveWorkflowResponseSchema, 2], [WorkflowSummarySchema, 7], [GetWorkflowResponseSchema, 6]] as const) {
      const bytes = toBinary(schema, create(schema, { archivedAt: at }));
      expect(bytes[0]).toBe((field << 3) | 2);
      expect(timestampMs(fromBinary(schema, bytes).archivedAt!)).toBe(1_800_000_000_000);
      // Not archived: the field is left out, never a zero time.
      expect(fromBinary(schema, toBinary(schema, create(schema, { id: "a" }))).archivedAt).toBeUndefined();
    }

    const { lib, wf } = await start();
    const graph = fromJson(GraphSchema, scaffold("hello").graph as never);
    await lib.saveWorkflow({ id: "keep", graph });
    const saved = await lib.saveWorkflow({ id: "e2e-1", graph, name: "E2E one" });
    const ids = async (includeArchived?: boolean) => (await lib.listWorkflows(includeArchived === undefined ? {} : { includeArchived })).workflows.map((w) => w.id);

    const before = Date.now();
    const done = await lib.archiveWorkflow({ workflow: "e2e-1", archived: true });
    expect(done.id).toBe("e2e-1");
    const when = timestampMs(done.archivedAt!);
    expect(when).toBeGreaterThanOrEqual(before);
    // Left out of the list unless asked, and then it says when.
    expect(await ids()).toEqual(["keep"]);
    expect(await ids(false)).toEqual(["keep"]);
    const all = (await lib.listWorkflows({ includeArchived: true })).workflows;
    expect(all.map((w) => [w.id, w.archivedAt ? timestampMs(w.archivedAt) : undefined])).toEqual([["e2e-1", when], ["keep", undefined]]);
    // Nothing is deleted: the graph, its name and its time are as they were.
    const got = await lib.getWorkflow({ id: "e2e-1" });
    expect(timestampMs(got.archivedAt!)).toBe(when);
    expect(got.name).toBe("E2E one");
    expect(toJson(GraphSchema, got.graph!)).toEqual(toJson(GraphSchema, graph));
    expect(timestampMs(got.updatedAt!)).toBe(timestampMs(saved.updatedAt!));
    expect(JSON.parse(readFileSync(join(wf, "e2e-1.json"), "utf8")).archivedAt).toBe(when);

    // Asked again: the same answer, the first time kept. A save keeps it archived.
    expect(timestampMs((await lib.archiveWorkflow({ workflow: "e2e-1", archived: true })).archivedAt!)).toBe(when);
    await lib.saveWorkflow({ id: "e2e-1", graph });
    expect(await ids()).toEqual(["keep"]);
    expect(timestampMs((await lib.getWorkflow({ id: "e2e-1" })).archivedAt!)).toBe(when);

    // Restore: back in the list, no time left, in the answer or the file; a second restore changes nothing.
    for (let i = 0; i < 2; i++) expect((await lib.archiveWorkflow({ workflow: "e2e-1", archived: false })).archivedAt).toBeUndefined();
    expect(await ids()).toEqual(["e2e-1", "keep"]);
    expect((await lib.getWorkflow({ id: "e2e-1" })).archivedAt).toBeUndefined();
    expect((await lib.getWorkflow({ id: "e2e-1" })).name).toBe("E2E one");
    expect("archivedAt" in JSON.parse(readFileSync(join(wf, "e2e-1.json"), "utf8"))).toBe(false);

    // One that isn't there, and an id that can't be one.
    expect(await code(lib.archiveWorkflow({ workflow: "nope", archived: true }))).toBe(Code.NotFound);
    expect(await code(lib.archiveWorkflow({ workflow: "No Such", archived: true }))).toBe(Code.InvalidArgument);
    expect(await code(lib.archiveWorkflow({ workflow: "", archived: false }))).toBe(Code.InvalidArgument);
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
