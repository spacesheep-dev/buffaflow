// The library's routes on `buffaflow dev`: workflows in a folder, node types, graph checks, settings.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkGraph, type EngineApi, type Graph } from "@buffaflow/core";
import { startDev, type DevServer } from "../src/dev.ts";
import { scaffold } from "../src/scaffold.ts";
import { createApiServer } from "../src/server.ts";
import { parseArgs } from "../src/util.ts";
import { settingsView, withoutSecrets, WORKFLOW_ID } from "../src/workflows.ts";
import { tmp } from "./helpers.ts";

const io = { out: () => {}, err: () => {}, color: false };
const FLOWS = ["flow.collect", "flow.for_each", "flow.join", "flow.parallel", "flow.router", "flow.wait"];

/** Two things wrong: a bad timeout on send, and no event node. */
const broken = (): Graph => {
  const { graph } = scaffold("x");
  graph.nodes = graph.nodes.filter((n) => n.id !== "start");
  graph.nodes.find((n) => n.id === "send")!.timeout = "soon";
  return graph;
};

let dev: DevServer | undefined;
let dir: string;

async function start(extra: string[] = []) {
  dir = tmp();
  const fixtures = join(dir, "fixtures.json");
  writeFileSync(
    fixtures,
    JSON.stringify({
      nodeTypes: { "demo.notify": { kind: "action", inputs: [{ name: "run", execution: true }, { name: "text" }], outputs: [{ name: "then", execution: true }] } },
      limits: { "demo.notify": { concurrent: 2 } },
    }),
  );
  const args = ["--port", "0", "--memory", "--quiet", "--host", fixtures, "--ui", join(dir, "no-ui"), "--workflows", join(dir, "wf"), ...extra];
  dev = await startDev(parseArgs(args), io);
  const call = async (method: string, path: string, body?: unknown) => {
    const init: RequestInit = { method };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      init.headers = { "content-type": "application/json" };
    }
    const res = await fetch(dev!.url + path, init);
    const text = await res.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, json, headers: res.headers };
  };
  return { call, wf: join(dir, "wf") };
}

const saved = { ...process.env };
beforeEach(() => {
  for (const k of Object.keys(process.env)) if (k.startsWith("OTEL_")) delete process.env[k];
});
afterEach(async () => {
  await dev?.close();
  dev = undefined;
  process.env = { ...saved };
});

describe("workflow routes on buffaflow dev", () => {
  it("lists an empty library when the folder is missing", async () => {
    const { call, wf } = await start();
    expect(existsSync(wf)).toBe(false);
    expect(await call("GET", "/v1/workflows")).toMatchObject({ status: 200, json: { workflows: [] } });
  });

  it("saves a workflow atomically, reads it back and lists it with its node count", async () => {
    const { call, wf } = await start();
    const { graph } = scaffold("hello");
    const put = await call("PUT", "/v1/workflows/hello", { graph });
    expect(put.status).toBe(200);
    expect(put.json).toEqual({ id: "hello", updatedAt: expect.any(Number), problems: [] });
    // Written whole, by rename: only the file itself is left in the folder.
    expect(readdirSync(wf)).toEqual(["hello.json"]);
    expect(JSON.parse(readFileSync(join(wf, "hello.json"), "utf8"))).toEqual(graph);

    const got = await call("GET", "/v1/workflows/hello");
    expect(got.json).toEqual({ id: "hello", graph, updatedAt: put.json.updatedAt });

    const list = await call("GET", "/v1/workflows");
    expect(list.json).toEqual({ workflows: [{ id: "hello", nodes: graph.nodes.length, updatedAt: put.json.updatedAt }] });
  });

  it("saves a workflow's name in its file, and a save without one keeps it", async () => {
    const { call, wf } = await start();
    const { graph } = scaffold("hello");
    await call("PUT", "/v1/workflows/weekly-digest", { graph, name: "Weekly digest" });
    expect(JSON.parse(readFileSync(join(wf, "weekly-digest.json"), "utf8"))).toEqual({ name: "Weekly digest", ...graph });
    const put = await call("PUT", "/v1/workflows/weekly-digest", { graph });
    expect((await call("GET", "/v1/workflows/weekly-digest")).json).toEqual({ id: "weekly-digest", name: "Weekly digest", graph, updatedAt: put.json.updatedAt });
    expect((await call("GET", "/v1/workflows")).json.workflows[0]).toMatchObject({ id: "weekly-digest", name: "Weekly digest" });
    expect((await call("PUT", "/v1/workflows/weekly-digest", { graph, name: 7 })).status).toBe(400);
  });

  it("archives and restores over HTTP: POST /v1/workflows/:id/archive, and includeArchived on the list", async () => {
    const { call, wf } = await start();
    const graph = scaffold("hello").graph;
    const put = await call("PUT", "/v1/workflows/old", { graph, name: "Old" });
    await call("PUT", "/v1/workflows/live", { graph });
    const ids = async (q = "") => (await call("GET", `/v1/workflows${q}`)).json.workflows.map((w: { id: string }) => w.id);
    const done = await call("POST", "/v1/workflows/old/archive", { archived: true });
    expect(done.status).toBe(200);
    expect(done.json).toEqual({ id: "old", archivedAt: expect.any(Number) });
    expect(await ids()).toEqual(["live"]);
    expect(await ids("?includeArchived=1")).toEqual(["live", "old"]);
    expect((await call("GET", "/v1/workflows?includeArchived=1")).json.workflows[1]).toMatchObject({ id: "old", name: "Old", archivedAt: done.json.archivedAt });
    expect((await call("GET", "/v1/workflows/old")).json).toEqual({ id: "old", name: "Old", graph, updatedAt: put.json.updatedAt, archivedAt: done.json.archivedAt });
    expect((await call("POST", "/v1/workflows/old/archive", { archived: false })).json).toEqual({ id: "old" });
    expect(await ids()).toEqual(["live", "old"]);
    expect(JSON.parse(readFileSync(join(wf, "old.json"), "utf8"))).toEqual({ name: "Old", ...graph });
    expect((await call("POST", "/v1/workflows/old/archive", {})).status).toBe(400);
    expect((await call("POST", "/v1/workflows/old/archive", { archived: "yes" })).status).toBe(400);
    expect((await call("POST", "/v1/workflows/nope/archive", { archived: true })).status).toBe(404);
  });

  it("takes a name of 200 characters after trimming, and refuses a longer one whole, keeping the old name", async () => {
    const { call } = await start();
    const { graph } = scaffold("hello");
    const most = "é".repeat(199) + "🦬"; // 200 characters, more UTF-16 units
    expect((await call("PUT", "/v1/workflows/capped", { graph, name: `  ${most}  ` })).status).toBe(200);
    expect((await call("GET", "/v1/workflows/capped")).json.name).toBe(most);
    const long = await call("PUT", "/v1/workflows/capped", { graph, name: "x".repeat(201) });
    expect(long.status).toBe(400);
    expect(long.json.error).toMatchObject({ code: "invalid", message: "name: is 201 characters long; the most is 200" });
    expect((await call("GET", "/v1/workflows/capped")).json.name).toBe(most);
  });

  it("shows the newest run started with the workflow's id as its lastRun", async () => {
    const { call } = await start();
    const { graph } = scaffold("hello");
    await call("PUT", "/v1/workflows/hello", { graph });
    await call("PUT", "/v1/workflows/other", { graph });
    const first = await call("POST", "/v1/runs", { graph, workflow: "hello", input: { name: "A" } });
    await new Promise((r) => setTimeout(r, 5));
    const second = await call("POST", "/v1/runs", { graph, workflow: "hello", input: { name: "B" } });
    expect(first.json.run).not.toBe(second.json.run);

    const { workflows } = (await call("GET", "/v1/workflows")).json;
    const hello = workflows.find((w: { id: string }) => w.id === "hello");
    expect(hello.lastRun).toEqual({ run: second.json.run, status: expect.any(String), startedAt: expect.any(Number) });
    expect(workflows.find((w: { id: string }) => w.id === "other").lastRun).toBeUndefined();
    // ?scope narrows the runs it looks at: dev starts runs in "local".
    const elsewhere = (await call("GET", "/v1/workflows?scope=elsewhere")).json.workflows;
    expect(elsewhere.find((w: { id: string }) => w.id === "hello").lastRun).toBeUndefined();
  });

  it("answers 404 for a missing workflow and 400 for a bad id", async () => {
    const { call, wf } = await start();
    expect(await call("GET", "/v1/workflows/nope")).toMatchObject({ status: 404, json: { error: { code: "not_found" } } });
    const { graph } = scaffold("x");
    for (const id of ["Hello", "-x", "a.b", "..%2Fescape", "a%2Fb", "x%00", "a".repeat(65), "a%20b"]) {
      const put = await call("PUT", `/v1/workflows/${id}`, { graph });
      expect(put.status, id).toBe(400);
      expect(put.json.error.code).toBe("invalid");
      expect((await call("GET", `/v1/workflows/${id}`)).status, id).toBe(400);
    }
    expect(existsSync(wf)).toBe(false);
    expect((await call("PUT", "/v1/workflows/ok", { graph: [] })).status).toBe(400);
    expect((await call("PUT", "/v1/workflows/ok", {})).status).toBe(400);
    expect(WORKFLOW_ID.test("a".repeat(64))).toBe(true);
  });

  it("saves a graph with problems and says what they are", async () => {
    const { call } = await start();
    const put = await call("PUT", "/v1/workflows/draft", { graph: broken() });
    expect(put.status).toBe(200);
    expect(put.json.problems.length).toBeGreaterThanOrEqual(1);
    expect(put.json.problems[0]).toMatchObject({ severity: "error", message: expect.any(String) });
    expect((await call("GET", "/v1/workflows/draft")).json.graph).toEqual(broken());
  });

  it("checks a graph without saving it", async () => {
    const { call, wf } = await start();
    expect((await call("POST", "/v1/graphs/check", { graph: scaffold("x").graph })).json).toEqual({ problems: [] });
    const r = await call("POST", "/v1/graphs/check", { graph: broken() });
    expect(r.status).toBe(200);
    expect(r.json.problems.length).toBeGreaterThanOrEqual(1);
    expect(r.json.problems.every((p: { severity: string }) => p.severity === "error")).toBe(true);
    expect((await call("POST", "/v1/graphs/check", { graph: "no" })).status).toBe(400);
    expect(existsSync(wf)).toBe(false);
  });

  it("lists the core's flow types, the fixtures' node types and the types saved graphs use", async () => {
    const { call } = await start();
    const before = (await call("GET", "/v1/node-types")).json.types.map((t: { name: string }) => t.name);
    expect(before).toEqual([...FLOWS, "demo.notify"].sort());

    await call("PUT", "/v1/workflows/hello", { graph: scaffold("hello").graph });
    const { types } = (await call("GET", "/v1/node-types")).json;
    expect(types.map((t: { name: string }) => t.name)).toEqual(
      [...FLOWS, "demo.ask_person", "demo.greet", "demo.notify", "demo.start"].sort(),
    );
    expect(types.find((t: { name: string }) => t.name === "flow.wait")).toMatchObject({
      kind: "flow",
      // core's list has the data ports too, for the editor
      outputs: [{ name: "then", execution: true }, { name: "timeout", execution: true }, { name: "payload" }, { name: "signal", type: "object" }],
    });
    // The fixtures' own type wins over what the graph shows.
    expect(types.find((t: { name: string }) => t.name === "demo.notify").outputs).toEqual([{ name: "then", execution: true }]);
    expect(types.find((t: { name: string }) => t.name === "demo.start").kind).toBe("event");
  });

  it("a workflow's own fixtures (<id>.fixtures.json) answer its runs and show its data ports", async () => {
    const { call, wf } = await start();
    const graph: Graph = {
      version: "1",
      nodes: [
        { id: "merged", type: "gh.pr_merged" },
        { id: "list", type: "gh.commits" },
        { id: "each", type: "flow.for_each" },
        { id: "note", type: "demo.note" },
      ],
      wires: [
        { from: { node: "merged", port: "then" }, to: { node: "list", port: "run" } },
        { from: { node: "list", port: "then" }, to: { node: "each", port: "run" } },
        { from: { node: "list", port: "commits" }, to: { node: "each", port: "items" } },
        { from: { node: "each", port: "each" }, to: { node: "note", port: "run" } },
      ],
    };
    await call("PUT", "/v1/workflows/notes", { graph });
    writeFileSync(
      join(wf, "notes.fixtures.json"),
      JSON.stringify({
        input: { pr: 7, repo: "acme/app", dry: false },
        steps: { list: { done: { outputs: { commits: ["a", "b"], title: "Fix", by: "{{input.pr}}" } } } },
      }),
    );
    // the fixtures file isn't a workflow
    expect((await call("GET", "/v1/workflows")).json.workflows.map((w: { id: string }) => w.id)).toEqual(["notes"]);

    const types = (await call("GET", "/v1/node-types")).json.types as Array<{ name: string; kind: string; outputs: unknown[] }>;
    // the event's outputs are the run's input, typed: the start form's fields
    expect(types.find((t) => t.name === "gh.pr_merged")).toMatchObject({
      kind: "event",
      outputs: [{ name: "then", execution: true }, { name: "pr", type: "number" }, { name: "repo", type: "string" }, { name: "dry", type: "boolean" }],
    });
    // an action's are what its answers give; a templated value has no type
    expect(types.find((t) => t.name === "gh.commits")!.outputs).toEqual([
      { name: "then", execution: true },
      { name: "commits", type: "list" },
      { name: "failed", execution: true },
      { name: "title", type: "string" },
      { name: "by" },
    ]);

    // A run of the workflow gets the file's answers: the For each has its list.
    const { run } = (await call("POST", "/v1/runs", { workflow: "notes", graph, input: { pr: 7 } })).json;
    let view: any;
    for (let i = 0; i < 50; i++) {
      view = (await call("GET", `/v1/runs/${run}`)).json;
      if (view.index.status !== "running") break;
      await new Promise((ok) => setTimeout(ok, 20));
    }
    expect(view.index.status).toBe("done");
    expect(view.steps.filter((s: { node: string }) => s.node === "note")).toHaveLength(2);
  });

  it("serves settings: the fixtures' limits and where traces go, never a secret", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "https://me:hunter2@otel.example.com:4318/base?api_key=sekrit";
    process.env.OTEL_EXPORTER_OTLP_HEADERS = "authorization=Bearer topsecret";
    process.env.OTEL_SERVICE_NAME = "my-dev";
    const { call } = await start();
    const r = await call("GET", "/v1/settings");
    expect(r.status).toBe(200);
    expect(r.json).toEqual({
      limits: { "demo.notify": { concurrent: 2 } },
      telemetry: { endpoint: "https://otel.example.com:4318/base", service: "my-dev" },
    });
    const text = JSON.stringify(r.json);
    for (const secret of ["topsecret", "Bearer", "hunter2", "me:", "sekrit"]) expect(text).not.toContain(secret);
  });

  it("allows PUT from the UI's origin", async () => {
    const { call } = await start();
    const r = await call("OPTIONS", "/v1/workflows/hello");
    expect(r.status).toBe(204);
    expect(r.headers.get("access-control-allow-methods")).toContain("PUT");
  });
});

describe("without a library (as on the Worker)", () => {
  it("answers 404 for workflows, node types, checks and settings", async () => {
    const server = createApiServer({ engine: {} as EngineApi });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      for (const [method, path] of [["GET", "/v1/workflows"], ["GET", "/v1/workflows/a"], ["PUT", "/v1/workflows/a"], ["GET", "/v1/node-types"], ["POST", "/v1/graphs/check"], ["GET", "/v1/settings"]]) {
        const res = await fetch(base + path!, { method, body: method === "GET" ? undefined : "{}" });
        expect(res.status, `${method} ${path}`).toBe(404);
      }
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe("settings and checks", () => {
  it("takes the traces endpoint first and leaves out what isn't set", () => {
    expect(settingsView({}, {})).toEqual({ limits: {}, telemetry: {} });
    expect(settingsView({}, { OTEL_EXPORTER_OTLP_ENDPOINT: "http://a:4318", OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://b:4318/v1/traces" }).telemetry).toEqual({
      endpoint: "http://b:4318/v1/traces",
    });
  });

  it("strips userinfo, queries and fragments from an endpoint", () => {
    expect(withoutSecrets("http://localhost:4318")).toBe("http://localhost:4318");
    expect(withoutSecrets("https://u:p@h.example/v1/traces")).toBe("https://h.example/v1/traces");
    expect(withoutSecrets("https://h.example/x?token=1#y")).toBe("https://h.example/x");
    expect(withoutSecrets("u:p@not a url?k=1")).toBe("not a url");
    expect(withoutSecrets("http://a:b@c@h:4318")).toBe("http://h:4318");
  });

  it("names the node in a problem about one", () => {
    const graph = scaffold("x").graph;
    graph.nodes.find((n) => n.id === "send")!.timeout = "soon";
    const types = (name: string) => ({ name, kind: name === "demo.start" ? ("event" as const) : ("action" as const), inputs: [], outputs: [] });
    expect(checkGraph(graph, types)).toEqual([{ node: "send", message: expect.stringContaining("bad timeout"), severity: "error" }]);
    expect(checkGraph({ nodes: "x" } as unknown as Graph, types)).toEqual([{ message: "graph needs nodes and wires", severity: "error" }]);
    expect(checkGraph({ nodes: [null], wires: [] } as unknown as Graph, types)).toEqual([{ message: "graph.nodes[0]: must be an object", severity: "error" }]);
  });
});
