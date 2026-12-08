// The dev server under bad input and slow readers: body limits (413), shapes (400 with the field), one error shape,
// live views with backpressure and a cap, and random JSON at every route.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { request } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  BODY_MAX, WATCHERS_PER_RUN_MAX, createEngine, createMemoryBackend, mutated, randomJson, seeded, testNodeTypes,
  type FakeClock, type Graph, type StepRequest, type StepResult,
} from "@graph-engine/core";
import { createApiServer } from "../src/server.ts";
import { WorkflowFolder } from "../src/workflows.ts";

const wire = (from: string, to: string) => {
  const cut = (s: string) => ({ node: s.slice(0, s.indexOf(".")), port: s.slice(s.indexOf(".") + 1) });
  return { from: cut(from), to: cut(to) };
};
const graph = (nodes: Record<string, unknown>[], wires: string[]): Graph =>
  ({ version: "1", nodes: nodes.map((n) => ({ type: "test.action", ...n })), wires: wires.map((w) => wire(...(w.split(" -> ") as [string, string]))) }) as unknown as Graph;
const chain = graph([{ id: "ev", type: "test.event" }, { id: "a" }, { id: "b" }], ["ev.then -> a.run", "a.then -> b.run"]);
/** ev -> each(items) -> a: many entries from one start. */
const loop = graph(
  [{ id: "ev", type: "test.event" }, { id: "each", type: "flow.for_each", values: { concurrency: 8 } }, { id: "a" }],
  ["ev.then -> each.run", "ev.items -> each.items", "each.each -> a.run"],
);

let close: (() => Promise<void>) | undefined;
afterEach(() => close?.());

interface Answer {
  status: number;
  text: string;
  json: any;
  headers: Headers;
}

async function serve(runStep: (req: StepRequest) => Promise<StepResult> | StepResult = () => ({ done: {} })) {
  const b = createMemoryBackend({});
  const host = { nodeType: testNodeTypes(), cancelJob: async () => {}, runStep: async (req: StepRequest) => runStep(req) };
  const engine = createEngine({ store: b.store, timer: b.timer, lock: b.lock, clock: b.clock as FakeClock, host, ids: b.ids });
  const types = testNodeTypes();
  const server = createApiServer({
    engine,
    scope: "local",
    library: { workflows: new WorkflowFolder(mkdtempSync(join(tmpdir(), "ge-harden-"))), nodeTypes: () => [], typesFor: () => types },
    settings: () => ({ limits: {} }) as never,
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  close = async () => {
    server.closeAllConnections();
    server.close();
    await Promise.race([engine.settled().catch(() => {}), new Promise((r) => setTimeout(r, 200))]); // a test may leave steps hanging
  };
  const send = async (method: string, path: string, body?: string | Uint8Array, headers: Record<string, string> = {}): Promise<Answer> => {
    const res = await fetch(base + path, { method, ...(body !== undefined ? { body } : {}), headers });
    const text = await res.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, text, json, headers: res.headers };
  };
  const post = (path: string, body: unknown) => send("POST", path, JSON.stringify(body), { "content-type": "application/json" });
  const start = async (g: Graph, input?: unknown): Promise<string> => ((await post("/v1/runs", { graph: g, input })).json as { run: string }).run;
  return { engine, base, port, send, post, start, b };
}

/** An error answer is exactly {error: {code, message}}, with no stack in it. */
function expectError(a: Answer, status: number, code: string, message?: string | RegExp): void {
  expect(a.status, a.text).toBe(status);
  expect(Object.keys(a.json)).toEqual(["error"]);
  expect(Object.keys(a.json.error).sort()).toEqual(["code", "message"]);
  expect(a.json.error.code).toBe(code);
  if (typeof message === "string") expect(a.json.error.message).toBe(message);
  else if (message) expect(a.json.error.message).toMatch(message);
  expect(a.text).not.toMatch(/\n\s+at |node_modules|\.ts:\d+/);
}

describe("body limits", () => {
  it("refuses a body over its route's limit with 413, by its declared length, before reading it", async () => {
    const s = await serve();
    const run = await s.start(chain);
    const cases: [string, string, number][] = [
      ["POST", "/v1/runs", BODY_MAX.start],
      ["POST", `/v1/runs/${run}/signal`, BODY_MAX.signal],
      ["POST", `/v1/runs/${run}/cancel`, BODY_MAX.change],
      ["POST", `/v1/runs/${run}/retry`, BODY_MAX.change],
      ["POST", `/v1/runs/${run}/reset`, BODY_MAX.change],
      ["PUT", "/v1/workflows/w1", BODY_MAX.graph],
      ["POST", "/v1/graphs/check", BODY_MAX.graph],
    ];
    for (const [method, path, limit] of cases) {
      const over = await s.send(method, path, JSON.stringify({ pad: "x".repeat(limit) }));
      expectError(over, 413, "too_large", /^the body is over (10 MB|1 MB|64 KB)$/);
      expect(over.headers.get("connection")).toBe("close");
    }
    // Just under a limit is read (and then judged on its shape).
    expectError(await s.send("POST", `/v1/runs/${run}/retry`, JSON.stringify({ pad: "x".repeat(BODY_MAX.change - 100) })), 400, "invalid", "step: is required");
    // The run was not cancelled by the refused cancel.
    expect((await s.engine.getRun(run))!.index.status).not.toBe("cancelled");
  });

  it("refuses a body sent in chunks with no length once it passes the limit, keeping none of what follows", async () => {
    const s = await serve();
    const run = await s.start(chain);
    const sent = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: s.port, path: `/v1/runs/${run}/cancel`, method: "POST", headers: { "transfer-encoding": "chunked" } }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode!, body }));
      });
      req.on("error", reject);
      // 2 MB of spaces, then a body that would cancel the run if the server were still reading: the limit is 64 KB.
      let wrote = 0;
      const chunk = Buffer.alloc(16 * 1024, 0x20);
      const more = (): void => {
        if (wrote >= 2 * 1024 * 1024) return void req.end('{"reason":"must not happen"}');
        wrote += chunk.length;
        req.write(chunk, () => setImmediate(more));
      };
      more();
    });
    expect(sent.status).toBe(413);
    expect(JSON.parse(sent.body).error).toEqual({ code: "too_large", message: "the body is over 64 KB" });
    expect((await s.engine.getRun(run))!.index.status).not.toBe("cancelled");
  });
});

describe("shapes", () => {
  it("answers 400 with the field named, and nothing reaches the engine", async () => {
    const s = await serve();
    const run = await s.start(chain);
    const before = (await s.engine.listRuns({})).runs.length;
    const bad: [string, unknown, string][] = [
      ["/v1/runs", {}, "graph: is required"],
      ["/v1/runs", { graph: { nodes: [null], wires: [] } }, "graph.nodes[0]: must be an object"],
      ["/v1/runs", { graph: { nodes: [{ id: "a", type: 5 }], wires: [] } }, "graph.nodes[0].type: must be a string"],
      ["/v1/runs", { graph: { nodes: [], wires: [], state: 5 } }, "graph.state: must be a list"],
      ["/v1/runs", { graph: chain, scope: 7 }, "scope: must be a string, and not empty"],
      ["/v1/runs", { graph: chain, workflow: {} }, "workflow: must be a string, and not empty"],
      ["/v1/runs", { graph: chain, startKey: 5 }, "startKey: must be a string, and not empty"],
      ["/v1/runs", { graph: chain, trace: 7 }, "trace: must be an object with a traceparent"],
      [`/v1/runs/${run}/signal`, {}, "name: is required"],
      [`/v1/runs/${run}/signal`, { name: 5 }, "name: must be a string, and not empty"],
      [`/v1/runs/${run}/signal`, { name: "go", id: {} }, "id: must be a string, and not empty"],
      [`/v1/runs/${run}/signal`, { name: "go" }, "id: is required"],
      [`/v1/runs/${run}/cancel`, { reason: 5 }, "reason: must be a string"],
      [`/v1/runs/${run}/retry`, {}, "step: is required"],
      [`/v1/runs/${run}/retry`, { step: 5 }, "step: must be a string, and not empty"],
      [`/v1/runs/${run}/reset`, { node: null }, "node: must be a string, and not empty"],
      ["/v1/graphs/check", { graph: 5 }, "graph: must be an object"],
      ["/v1/graphs/check", { graph: { nodes: ["a"], wires: [] } }, "graph.nodes[0]: must be an object"],
      ["/v1/graphs/check", {}, "graph: is required"],
    ];
    for (const [path, body, message] of bad) expectError(await s.post(path, body), 400, "invalid", message);
    for (const text of ["{nope", "[1]", "null", '"x"', "\xff\xfe"]) expectError(await s.send("POST", `/v1/runs/${run}/signal`, text), 400, "invalid", /^body: must be (JSON|a JSON object)$/);
    expectError(await s.send("POST", "/v1/runs", `{"graph":${"[".repeat(5000)}${"]".repeat(5000)}}`), 400, "invalid", "body: nests deeper than 100 levels");
    expect((await s.engine.listRuns({})).runs.length).toBe(before);
    expect((await s.engine.getRun(run))!.index.status).toBe("done");
  });

  it("answers the engine's own refusals with their codes: 404 for what isn't there, 400 for a bad number", async () => {
    const s = await serve();
    const run = await s.start(chain);
    expectError(await s.post(`/v1/runs/${run}/retry`, { step: "nope" }), 404, "not_found", `run ${run} has no step nope`);
    expectError(await s.post(`/v1/runs/${run}/reset`, { node: "nope" }), 404, "not_found", `run ${run} has no node nope`);
    expectError(await s.send("GET", `/v1/runs/${run}/payload/99999`), 404, "not_found");
    expectError(await s.send("GET", `/v1/runs/${run}/payload/abc`), 400, "invalid", "seq: must be a whole number");
    expectError(await s.send("GET", `/v1/runs/${run}/payload/0`), 400, "invalid", "seq: must be at least 1");
    expectError(await s.send("GET", `/v1/runs/${run}/events?limit=0.5`), 400, "invalid", "limit: must be a whole number");
    expectError(await s.send("GET", `/v1/runs/${run}/events?after=-5`), 400, "invalid", "after: must be at least 0");
    expectError(await s.send("GET", `/v1/runs/${run}/watch?after=abc`), 400, "invalid", "after: must be a whole number");
    expectError(await s.send("GET", "/v1/runs?limit=0"), 400, "invalid", "limit: must be at least 1");
    expectError(await s.send("GET", "/v1/runs/%E0%A4%A"), 400, "invalid", "path: has a bad percent-escape");
    expectError(await s.send("GET", "/v1/runs/run_nope"), 404, "not_found");
    expectError(await s.send("DELETE", `/v1/runs/${run}`), 404, "not_found");
    expectError(await s.send("GET", "/v1/nothing"), 404, "not_found");
  });

  it("a malformed traceparent header doesn't stop a start", async () => {
    const s = await serve();
    for (const traceparent of ["garbage; drop table", "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"]) {
      expect((await s.send("POST", "/v1/runs", JSON.stringify({ graph: chain }), { traceparent })).status).toBe(200);
    }
  });

  it("doesn't save a workflow whose graph the engine couldn't read", async () => {
    const s = await serve();
    expectError(await s.send("PUT", "/v1/workflows/w1", JSON.stringify({ graph: { nodes: [5], wires: [] } })), 400, "invalid", "graph.nodes[0]: must be an object");
    expectError(await s.send("GET", "/v1/workflows/w1"), 404, "not_found");
    // A graph with problems but the right shape is still saved, with its problems.
    const saved = await s.send("PUT", "/v1/workflows/w1", JSON.stringify({ graph: { nodes: [{ id: "a", type: "nobody.knows" }], wires: [] } }));
    expect(saved.status).toBe(200);
    expect(saved.json.problems.length).toBeGreaterThan(0);
  });
});

describe("live views", () => {
  /** Open a watch and read nothing: the socket fills, the server must wait. */
  const stalled = (port: number, path: string) =>
    new Promise<{ status: number; destroy(): void }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path, method: "GET" }, (res) => {
        res.pause(); // never read
        resolve({ status: res.statusCode!, destroy: () => req.destroy() });
      });
      req.on("error", reject);
      req.end();
    });

  it("a reader that never reads holds up nothing: the run finishes, others read it all, and memory doesn't pile up", async () => {
    const s = await serve();
    // Parked on its first step until told to go: ~40 MB of entries follow.
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    const big = "x".repeat(10_000);
    const sv = await serve(async (req) => (await gate, { done: { outputs: { text: big + req.step } } }));
    await s.engine.settled();
    const run = await sv.start(loop, { items: Array.from({ length: 4000 }, (_, i) => i) });
    const slow = await Promise.all([1, 2, 3].map(() => stalled(sv.port, `/v1/runs/${run}/watch`)));
    expect(slow.map((x) => x.status)).toEqual([200, 200, 200]);
    const heap0 = process.memoryUsage().heapUsed;
    go();
    await sv.engine.settled();
    expect((await sv.engine.getRun(run))!.index.status).toBe("done");
    // The stalled readers' entries were not queued in this process: they are read from the store when the socket has room.
    const queued = process.memoryUsage().heapUsed - heap0;
    // A reader that does read gets every entry, in order, to the end.
    const res = await fetch(`${sv.base}/v1/runs/${run}/watch`);
    const text = await res.text();
    const seqs = [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
    expect(seqs.length).toBe((await sv.engine.getRun(run))!.lastSeq);
    expect(seqs).toEqual(seqs.map((_, i) => i + 1));
    expect(text.trimEnd().split("\n").at(-1)).toContain('"type":"run_ended"');
    for (const x of slow) x.destroy();
    // 3 stalled readers x ~40 MB of entries would be ~120 MB if each were buffered here.
    expect(queued).toBeLessThan(90 * 1024 * 1024);
  }, 60_000);

  it(`takes ${WATCHERS_PER_RUN_MAX} live views a run; one more is 429, and a closed one frees its place`, async () => {
    const s = await serve(() => new Promise<StepResult>(() => {})); // the run stays open
    const run = await s.start(chain);
    const other = await s.start(chain);
    const open: { destroy(): void }[] = [];
    for (let i = 0; i < WATCHERS_PER_RUN_MAX; i++) open.push(await stalled(s.port, `/v1/runs/${run}/watch`));
    expectError(await s.send("GET", `/v1/runs/${run}/watch`), 429, "too_many_watchers", new RegExp(`has ${WATCHERS_PER_RUN_MAX} live views open already`));
    // Another run's views are its own.
    const one = await stalled(s.port, `/v1/runs/${other}/watch`);
    expect(one.status).toBe(200);
    open.pop()!.destroy();
    let again: { status: number; destroy(): void } | undefined;
    for (let i = 0; i < 100 && again?.status !== 200; i++) {
      await new Promise((r) => setTimeout(r, 10));
      const res = await fetch(`${s.base}/v1/runs/${run}/watch`);
      if (res.status === 200) again = { status: 200, destroy: () => void res.body!.cancel() };
      else await res.text();
    }
    expect(again?.status).toBe(200);
    again!.destroy();
    one.destroy();
    for (const x of open) x.destroy();
  });

  it("picks up from Last-Event-ID, as a reconnecting EventSource sends it", async () => {
    const s = await serve();
    const run = await s.start(chain);
    await s.engine.settled();
    const text = await (await fetch(`${s.base}/v1/runs/${run}/watch?after=0`, { headers: { "last-event-id": "3" } })).text();
    expect([...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]))[0]).toBe(4);
    const all = await (await fetch(`${s.base}/v1/runs/${run}/watch`, { headers: { "last-event-id": "junk" } })).text();
    expect(all).toMatch(/^id: 1$/m);
  });
});

describe("random JSON at every route", () => {
  it("answers only 2xx or 4xx, every error in one shape, and the engine is left sound (2,000 requests)", async () => {
    const s = await serve((req) => (req.step === "a" && req.input.hold === true ? { wait: { on: "event", match: { name: "go" }, timeout: "1h" } } : { done: {} }));
    const done = await s.start(chain);
    const waiting = await s.start(graph([{ id: "ev", type: "test.event" }, { id: "a", values: { hold: true } }], ["ev.then -> a.run"]));
    await s.engine.settled();
    expect((await s.engine.getRun(waiting))!.index.status).toBe("waiting");
    const rand = seeded(91912);
    const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)]!;
    const runs = [done, waiting, "run_00000000000000000000000000", "nope", "%00", "..", "a/b"];
    const valid: Record<string, unknown> = {
      start: { scope: "local", workflow: "w", graph: loop, input: { items: [1, 2] }, startKey: "k", actor: { u: 1 } },
      signal: { id: "s1", name: "go", payload: { a: 1 } },
      cancel: { reason: "stop", actor: "me" },
      retry: { step: "a", actor: "me" },
      reset: { node: "a" },
      graph: { graph: loop },
    };
    const body = (kind: string): string => {
      const r = rand();
      if (r < 0.06) return pick(["", "{", "nope", "[]", "null", "1e999", '{"a":', "\u0000", '{"__proto__":{"x":1}}', "true"]);
      return JSON.stringify(r < 0.7 ? mutated(rand, valid[kind]) : r < 0.8 ? valid[kind] : randomJson(rand, 4));
    };
    const num = (): string => pick(["0", "1", "5", "-1", "0.5", "1e9", "abc", "", "99999999999999999999", "%00", "NaN"]);
    const counts: Record<number, number> = {};
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i++) {
      const run = pick(runs);
      const [method, path, b] = pick<() => [string, string, string?]>([
        () => ["POST", "/v1/runs", body("start")],
        () => ["POST", "/v1/runs", body("start")],
        () => ["POST", `/v1/runs/${run}/signal`, body("signal")],
        () => ["POST", `/v1/runs/${run}/cancel`, body("cancel")],
        () => ["POST", `/v1/runs/${run}/retry`, body("retry")],
        () => ["POST", `/v1/runs/${run}/reset`, body("reset")],
        () => ["PUT", `/v1/workflows/${pick(["w1", "W!", "..", "a".repeat(80)])}`, body("graph")],
        () => ["POST", "/v1/graphs/check", body("graph")],
        () => ["GET", `/v1/runs?limit=${num()}&before=${num()}&status=${pick(["done", "bogus", "", "done,failed"])}&cursor=${pick(["", "zz", "%7B%7D"])}`],
        () => ["GET", `/v1/runs/${run}`],
        () => ["GET", `/v1/runs/${run}/events?after=${num()}&limit=${num()}`],
        () => ["GET", `/v1/runs/${run}/payload/${num()}`],
        () => ["GET", `/v1/runs/${run}/journal`],
        () => ["GET", `/v1/workflows/${pick(["w1", "nope", ".."])}`],
        () => ["GET", pick(["/v1/workflows", "/v1/node-types", "/v1/settings", "/v1", "/v1/", "/v1/x/y/z", "/", "/../../etc/passwd", "/%2e%2e/%2e%2e/etc/passwd", "/a\\b"])],
        () => [pick(["DELETE", "PATCH", "PUT", "HEAD"]), `/v1/runs/${run}`, undefined],
      ])();
      const a = await s.send(method, path, b);
      counts[a.status] = (counts[a.status] ?? 0) + 1;
      const what = `${method} ${path} ${(b ?? "").slice(0, 300)} -> ${a.status} ${a.text.slice(0, 200)}`;
      expect(a.status, what).toBeGreaterThanOrEqual(200);
      expect(a.status, what).toBeLessThan(500);
      expect(a.status === 200 || a.status === 204 || a.status >= 400, what).toBe(true);
      if (a.status >= 400 && method !== "HEAD") {
        expect(Object.keys(a.json ?? {}), what).toEqual(["error"]);
        expect(typeof a.json.error.code, what).toBe("string");
        expect(typeof a.json.error.message, what).toBe("string");
        expect(a.text, what).not.toMatch(/\n\s+at |node_modules/);
        seen.add(`${a.status} ${a.json.error.code}`);
      }
    }
    // The fuzz reached both sides: bodies that were taken, and each kind of refusal.
    expect(counts[200]).toBeGreaterThan(200);
    expect(counts[400]).toBeGreaterThan(200);
    expect([...seen].sort()).toEqual(expect.arrayContaining(["400 invalid", "404 not_found"]));
    // Every run the fuzz started settles, and the engine still does its work.
    await s.engine.settled();
    const after = await s.start(chain);
    await s.engine.settled();
    expect((await s.engine.getRun(after))!.index.status).toBe("done");
  }, 120_000);
});
