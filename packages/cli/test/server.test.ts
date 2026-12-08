import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { request } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { ConflictError, type EngineApi, type JournalEntry, type ListRunsQuery, type RunView } from "@graph-engine/core";
import { createApiServer, type ServeOptions } from "../src/server.ts";

const entry = (seq: number): JournalEntry => ({ seq, at: 1000 + seq, type: "signal_received", signal: { id: `s${seq}`, name: "x" } });

const view: RunView = {
  index: { run: "run_A", scope: "local", workflow: "w", graphVersion: "1", status: "waiting", startedAt: 1, updatedAt: 2, steps: 1 },
  graph: { version: "1", nodes: [], wires: [] },
  input: { a: 1 },
  steps: [],
  lastSeq: 3,
};

/** Records each call; knows one run, run_A. */
function fakeEngine() {
  const calls: [string, ...unknown[]][] = [];
  const engine: EngineApi = {
    async start(req) {
      calls.push(["start", req]);
      return { run: "run_B", existing: false };
    },
    async signal(run, s) {
      calls.push(["signal", run, s]);
    },
    async cancel(run, reason) {
      calls.push(["cancel", run, reason]);
    },
    async wake() {},
    async listRuns(q: ListRunsQuery) {
      calls.push(["listRuns", q]);
      return { runs: [view.index], cursor: "c2" };
    },
    async getRun(run) {
      return run === "run_A" ? view : undefined;
    },
    async listRunEvents(run, after = 0, limit = 50) {
      calls.push(["listRunEvents", run, after, limit]);
      return [entry(after + 1)];
    },
    async getPayload(_run, seq) {
      return { seq };
    },
    async *watchRun(_run, after = 0) {
      yield entry(after + 1);
      yield entry(after + 2);
      await new Promise(() => {});
    },
    async exportJournal(run) {
      return `{"format":1,"run":"${run}"}\n` + JSON.stringify(entry(1)) + "\n";
    },
    async *exportJournalPages(run) {
      yield `{"format":1,"run":"${run}"}\n`;
      yield JSON.stringify(entry(1)) + "\n";
    },
    async retryStep(run, step) {
      calls.push(["retryStep", run, step]);
      if (step === "busy") throw new ConflictError(run, 1, 2);
      if (step === "nope") throw Object.assign(new Error("step nope isn't failed"), { code: "failed_precondition" });
    },
    async resetToNode(run, node) {
      calls.push(["resetToNode", run, node]);
    },
  };
  return { engine, calls };
}

let close: (() => void) | undefined;

function rawGet(base: string, path: string): Promise<string> {
  const { port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: "GET" }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve(text));
    });
    req.on("error", reject);
    req.end();
  });
}
afterEach(() => close?.());

async function serve(extra: Partial<ServeOptions> = {}) {
  const fake = fakeEngine();
  const changed: string[] = [];
  const server = createApiServer({ engine: fake.engine, beforeChange: async (r) => void changed.push(r), ...extra });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  close = () => {
    server.closeAllConnections();
    server.close();
  };
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const init: RequestInit = { method };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      init.headers = { "content-type": "application/json" };
    }
    const res = await fetch(base + path, init);
    const text = await res.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, json: json as any, text, type: res.headers.get("content-type") };
  };
  return { ...fake, base, call, changed };
}

describe("HTTP API", () => {
  it("lists runs with the query parsed", async () => {
    const s = await serve();
    const r = await s.call("GET", "/v1/runs?workflow=w&status=failed,waiting&limit=5&before=99&failedFirst=1&cursor=c1");
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ runs: [view.index], cursor: "c2" });
    expect(s.calls[0]).toEqual(["listRuns", { workflow: "w", status: ["failed", "waiting"], limit: 5, before: 99, failedFirst: true, cursor: "c1" }]);
    expect((await s.call("GET", "/v1/runs?status=bogus")).json.error.code).toBe("invalid");
    expect((await s.call("GET", "/v1/runs?limit=x")).status).toBe(400);
  });

  it("starts a run, telling the host its graph first", async () => {
    const graphs: unknown[] = [];
    const s = await serve({ beforeStart: (g) => void graphs.push(g), scope: "local" });
    const graph = { version: "1", nodes: [], wires: [] };
    const r = await s.call("POST", "/v1/runs", { graph, input: { x: 1 } });
    expect(r.json).toEqual({ run: "run_B", existing: false });
    expect(graphs).toEqual([graph]);
    expect(s.calls[0]).toEqual(["start", { graph, input: { x: 1 }, scope: "local" }]);
    expect((await s.call("POST", "/v1/runs", { input: 1 })).status).toBe(400);
  });

  it("reads a run, its events and a payload; 404 for an unknown run", async () => {
    const s = await serve();
    expect((await s.call("GET", "/v1/runs/run_A")).json).toEqual(view);
    expect((await s.call("GET", "/v1/runs/run_A/events?after=3&limit=2")).json).toEqual({ events: [entry(4)] });
    expect((await s.call("GET", "/v1/runs/run_A/payload/7")).json).toEqual({ seq: 7 });
    const missing = await s.call("GET", "/v1/runs/run_Z");
    expect(missing.status).toBe(404);
    expect(missing.json).toEqual({ error: { code: "not_found", message: "no run run_Z" } });
    expect((await s.call("GET", "/v1/runs/run_Z/events")).status).toBe(404);
    expect((await s.call("GET", "/v1/nope")).status).toBe(404);
  });

  it("exports the journal as ndjson", async () => {
    const s = await serve();
    const r = await s.call("GET", "/v1/runs/run_A/journal");
    expect(r.type).toBe("application/x-ndjson");
    expect(r.text.trim().split("\n")).toHaveLength(2);
  });

  it("does the four changes and the signal, preparing the run's host first", async () => {
    const s = await serve();
    const sig = await s.call("POST", "/v1/runs/run_A/signal", { id: "sig_1", name: "answer", payload: { ok: true } });
    expect(sig.json).toEqual({ ok: true, id: "sig_1" });
    expect(s.calls[0]).toEqual(["signal", "run_A", { id: "sig_1", name: "answer", payload: { ok: true } }]);
    await s.call("POST", "/v1/runs/run_A/cancel", { reason: "stop" });
    await s.call("POST", "/v1/runs/run_A/retry", { step: "send" });
    await s.call("POST", "/v1/runs/run_A/reset", { node: "greet" });
    expect(s.calls.slice(1)).toEqual([
      ["cancel", "run_A", "stop"],
      ["retryStep", "run_A", "send"],
      ["resetToNode", "run_A", "greet"],
    ]);
    expect(s.changed).toEqual(["run_A", "run_A", "run_A", "run_A"]);
    expect((await s.call("POST", "/v1/runs/run_A/signal", {})).status).toBe(400);
    // The sender's id is required, as on the Worker and over Connect: the server doesn't make one up.
    const noId = await s.call("POST", "/v1/runs/run_A/signal", { name: "answer" });
    expect([noId.status, noId.json.error.message]).toEqual([400, "id: is required"]);
    expect(s.calls).toHaveLength(4);
    expect((await s.call("POST", "/v1/runs/run_A/retry", {})).status).toBe(400);
  });

  it("maps engine errors to 409 and their own codes", async () => {
    const s = await serve();
    const conflict = await s.call("POST", "/v1/runs/run_A/retry", { step: "busy" });
    expect(conflict.status).toBe(409);
    expect(conflict.json.error.code).toBe("conflict");
    const pre = await s.call("POST", "/v1/runs/run_A/retry", { step: "nope" });
    expect(pre.status).toBe(409);
    expect(pre.json.error).toEqual({ code: "failed_precondition", message: "step nope isn't failed" });
    const bad = await fetch(s.base + "/v1/runs/run_A/signal", { method: "POST", body: "{nope" });
    expect(bad.status).toBe(400);
  });

  it("streams entries as server-sent events", async () => {
    const s = await serve();
    const res = await fetch(s.base + "/v1/runs/run_A/watch?after=5");
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const reader = res.body!.getReader();
    let text = "";
    while ((text.match(/^data: /gm) ?? []).length < 2) text += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    const data = text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
    expect(data.map((e) => e.seq)).toEqual([6, 7]);
  });

  it("serves a placeholder page until the UI is built, then the UI with its routes", async () => {
    const empty = await serve({ uiDir: join(tmpdir(), "no-such-ui-dir") });
    const page = await empty.call("GET", "/");
    expect(page.text).toContain("runs UI isn't built yet");
    expect(page.type).toContain("text/html");
    expect((await empty.call("GET", "/x.js")).status).toBe(404);
    close?.();

    const dir = mkdtempSync(join(tmpdir(), "ge-ui-"));
    mkdirSync(join(dir, "assets"));
    writeFileSync(join(dir, "index.html"), "<p>ui</p>");
    writeFileSync(join(dir, "assets", "app.js"), "1");
    const ui = await serve({ uiDir: dir });
    expect((await ui.call("GET", "/")).text).toBe("<p>ui</p>");
    expect((await ui.call("GET", "/runs/run_A")).text).toBe("<p>ui</p>");
    const js = await ui.call("GET", "/assets/app.js");
    expect(js.type).toContain("javascript");
    expect((await ui.call("GET", "/assets/none.js")).status).toBe(404);
    // Raw paths (fetch would normalise the dots away): never a file outside the UI folder.
    for (const path of ["/../../../../etc/hosts", "/%2e%2e/%2e%2e/%2e%2e/%2e%2e/etc/hosts", "/assets/..%2f..%2f..%2f..%2fetc%2fhosts"]) {
      const body = await rawGet(ui.base, path);
      expect(body).not.toContain("localhost");
    }
  });

  it("answers CORS preflights from this machine's pages, and refuses any other origin or host", async () => {
    const s = await serve();
    const res = await fetch(s.base + "/v1/runs", { method: "OPTIONS", headers: { origin: "http://localhost:5173" } });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    // No Origin (curl, the CLI): answered, with no CORS header to widen it.
    expect((await fetch(s.base + "/v1/runs", { method: "OPTIONS" })).headers.get("access-control-allow-origin")).toBeNull();
    // A page on another site can't start a run or read one through the developer's browser.
    for (const origin of ["https://evil.example", "http://localhost.evil.example", "null"]) {
      const post = await fetch(s.base + "/v1/runs", { method: "POST", body: "{}", headers: { origin, "content-type": "text/plain" } });
      expect(post.status).toBe(403);
      expect(post.headers.get("access-control-allow-origin")).toBeNull();
      expect(((await post.json()) as { error: { code: string } }).error.code).toBe("forbidden");
      expect((await fetch(s.base + "/v1/runs", { headers: { origin } })).status).toBe(403);
    }
  });
});
