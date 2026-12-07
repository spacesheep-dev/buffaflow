// The Worker's /v1 under bad input and slow readers: body limits (413), shapes (400 with the field), one error
// shape with no internals, live views that are bounded and capped, and random JSON at every route.
import { describe, expect, it } from "vitest";
import { BODY_MAX, WATCHERS_PER_RUN_MAX, WATCH_BUFFER_MAX, mutated, randomJson, seeded, type Graph } from "@graph-engine/core";
import { engine, asking, chain, runObject, sleep, until, untilStatus } from "./helpers.ts";

const http = (path: string, init?: RequestInit) => engine.fetch(new Request(`https://engine${path}`, init));
const send = (method: string, path: string, body?: BodyInit, headers: Record<string, string> = {}) =>
  http(path, { method, ...(body !== undefined ? { body } : {}), headers });
const post = (path: string, body: unknown) => send("POST", path, JSON.stringify(body), { "content-type": "application/json" });

interface Answer {
  status: number;
  text: string;
  json: any;
}
async function answer(res: Response | Promise<Response>): Promise<Answer> {
  const r = await res;
  const text = await r.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: r.status, text, json };
}

/** An error answer is exactly {error: {code, message}}, with no stack in it. */
async function expectError(res: Response | Promise<Response>, status: number, code: string, message?: string | RegExp): Promise<void> {
  const a = await answer(res);
  expect(a.status, a.text).toBe(status);
  expect(Object.keys(a.json)).toEqual(["error"]);
  expect(Object.keys(a.json.error).sort()).toEqual(["code", "message"]);
  expect(a.json.error.code).toBe(code);
  if (typeof message === "string") expect(a.json.error.message).toBe(message);
  else if (message) expect(a.json.error.message).toMatch(message);
  expect(a.text).not.toMatch(/\n\s+at |node_modules|\.ts:\d+/);
}

const started = async (graph: Graph, input: unknown = { x: 1 }): Promise<string> => ((await answer(post("/v1/runs", { scope: "space_harden", graph, input }))).json as { run: string }).run;

const ex = (from: string, to: string, port = "then") => ({ from: { node: from, port }, to: { node: to, port: "run" } });
/** ev -> ask (waits for an answer) -> each over `items` -> an echo of `value` an item. */
const askThenLoop = (items: number, value: string): Graph =>
  ({
    version: "v1",
    nodes: [
      { id: "ev", type: "test.start" },
      { id: "ask", type: "test.ask", values: { question: "go?" } },
      { id: "each", type: "flow.for_each", values: { items: Array.from({ length: items }, (_, i) => i), concurrency: 20 } },
      { id: "b", type: "test.echo", values: { value } },
    ],
    wires: [ex("ev", "ask"), ex("ask", "each"), ex("each", "b", "each")],
  }) as Graph;

describe("body limits", () => {
  it("refuses a body over its route's limit with 413, and the call is not made", async () => {
    const run = await started(asking);
    await untilStatus(run, ["waiting"]);
    const cases: [string, number][] = [
      ["/v1/runs", BODY_MAX.start],
      [`/v1/runs/${run}/signal`, BODY_MAX.signal],
      [`/v1/runs/${run}/cancel`, BODY_MAX.change],
      [`/v1/runs/${run}/retry`, BODY_MAX.change],
      [`/v1/runs/${run}/reset`, BODY_MAX.change],
    ];
    for (const [path, limit] of cases) {
      await expectError(send("POST", path, JSON.stringify({ reason: "stop", pad: "x".repeat(limit) })), 413, "too_large", /^the body is over (10 MB|1 MB|64 KB)$/);
    }
    // Just under a limit is read (and then judged on its shape).
    await expectError(send("POST", `/v1/runs/${run}/retry`, JSON.stringify({ pad: "x".repeat(BODY_MAX.change - 100) })), 400, "invalid", "step: is required");
    expect((await engine.getRun(run))!.index.status).toBe("waiting");
  });

  it("stops at the limit for a body streamed with no length", async () => {
    const run = await started(asking);
    await untilStatus(run, ["waiting"]);
    let pulled = 0;
    const chunk = new Uint8Array(16 * 1024).fill(0x20);
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (++pulled > 2048) return c.close(); // 32 MB on offer
        c.enqueue(chunk);
      },
    });
    const res = await engine.fetch(new Request(`https://engine/v1/runs/${run}/cancel`, { method: "POST", body, duplex: "half" } as RequestInit));
    await expectError(res, 413, "too_large", "the body is over 64 KB");
    expect(pulled).toBeLessThan(1024); // nowhere near all of it was taken
    expect((await engine.getRun(run))!.index.status).toBe("waiting");
  });
});

describe("shapes", () => {
  it("answers 400 with the field named", async () => {
    const run = await started(chain);
    await untilStatus(run, ["done"]);
    const bad: [string, unknown, string][] = [
      ["/v1/runs", { graph: chain }, "scope: is required"],
      ["/v1/runs", { scope: "s" }, "graph: is required"],
      ["/v1/runs", { scope: "s", graph: { nodes: [null], wires: [] } }, "graph.nodes[0]: must be an object"],
      ["/v1/runs", { scope: "s", graph: { nodes: [{ id: "a", type: 5 }], wires: [{}] } }, "graph.nodes[0].type: must be a string"],
      ["/v1/runs", { scope: "s", graph: { nodes: [], wires: [], state: 5 } }, "graph.state: must be a list"],
      ["/v1/runs", { scope: "s", graph: chain, workflow: {} }, "workflow: must be a string, and not empty"],
      ["/v1/runs", { scope: "s", graph: chain, startKey: 5 }, "startKey: must be a string, and not empty"],
      ["/v1/runs", { scope: "s", graph: chain, trace: 7 }, "trace: must be an object with a traceparent"],
      [`/v1/runs/${run}/signal`, { name: "go" }, "id: is required"],
      [`/v1/runs/${run}/signal`, { id: "s1" }, "name: is required"],
      [`/v1/runs/${run}/cancel`, { reason: 5 }, "reason: must be a string"],
      [`/v1/runs/${run}/retry`, {}, "step: is required"],
      [`/v1/runs/${run}/reset`, { node: 5 }, "node: must be a string, and not empty"],
    ];
    for (const [path, body, message] of bad) await expectError(post(path, body), 400, "invalid", message);
    for (const text of ["{nope", "[1]", "null", '"x"']) await expectError(send("POST", `/v1/runs/${run}/signal`, text), 400, "invalid", /^body: must be (JSON|a JSON object)$/);
    await expectError(send("POST", "/v1/runs", `{"scope":"s","graph":${"[".repeat(5000)}${"]".repeat(5000)}}`), 400, "invalid", "body: nests deeper than 100 levels");
  });

  it("answers the engine's own refusals with their codes, and never a 500 for a bad number or path", async () => {
    const run = await started(chain);
    await untilStatus(run, ["done"]);
    await expectError(post(`/v1/runs/${run}/retry`, { step: "nope" }), 404, "not_found", `run ${run} has no step nope`);
    await expectError(post(`/v1/runs/${run}/reset`, { node: "nope" }), 404, "not_found", `run ${run} has no node nope`);
    await expectError(http(`/v1/runs/${run}/payload/99999`), 404, "not_found");
    await expectError(http(`/v1/runs/${run}/payload/abc`), 400, "invalid", "seq: must be a whole number");
    await expectError(http(`/v1/runs/${run}/events?limit=0.5`), 400, "invalid", "limit: must be a whole number");
    await expectError(http(`/v1/runs/${run}/events?after=-5`), 400, "invalid", "after: must be at least 0");
    await expectError(http(`/v1/runs/${run}/watch?after=abc`), 400, "invalid", "after: must be a whole number");
    await expectError(http("/v1/runs?scope=s&limit=0"), 400, "invalid", "limit: must be at least 1");
    await expectError(http("/v1/runs?scope=s&cursor=zz"), 400, "invalid", "cursor: isn't one a list of runs gave");
    await expectError(http("/v1/runs?scope=s&status=bogus"), 400, "invalid", /^status: "bogus" isn't one of/);
    await expectError(http("/v1/runs/%E0%A4%A"), 400, "invalid", "path: has a bad percent-escape");
    await expectError(http("/v1/runs/run_00000000000000000000000000/journal"), 404, "not_found");
    await expectError(http("/v1/runs/run_00000000000000000000000000/watch"), 404, "not_found");
    await expectError(http("/v1/runs/nope/watch"), 404, "not_found");
  });

  it("refuses the same things over RPC as over HTTP", async () => {
    // Awaited inside a try: an RPC promise handed to expect().rejects is also reported as unhandled.
    const refused = async (call: () => Promise<unknown>): Promise<string> => {
      try {
        await call();
        return "it was accepted";
      } catch (e) {
        return `${(e as { code?: string }).code}: ${(e as Error).message}`;
      }
    };
    expect(await refused(() => engine.start({ scope: "s", graph: { nodes: [null], wires: [] } } as never))).toBe("invalid: graph.nodes[0]: must be an object");
    expect(await refused(() => engine.start({ graph: chain } as never))).toBe("invalid: scope: is required");
    const run = await started(asking);
    expect(await refused(() => engine.signal(run, { name: "go" } as never))).toBe("invalid: id: is required");
  });

  it("ignores a malformed traceparent header", async () => {
    const res = await answer(send("POST", "/v1/runs", JSON.stringify({ scope: "space_harden", graph: chain, input: { x: 1 } }), { traceparent: "garbage" }));
    expect(res.status).toBe(200);
    await untilStatus(res.json.run, ["done"]);
  });
});

describe("live views", () => {
  it(`takes ${WATCHERS_PER_RUN_MAX} a run; one more is 429, and a closed one frees its place`, async () => {
    const run = await started(asking);
    await untilStatus(run, ["waiting"]);
    const open: ReadableStream<Uint8Array>[] = [];
    for (let i = 0; i < WATCHERS_PER_RUN_MAX; i++) open.push((await engine.watchRun(run)) as unknown as ReadableStream<Uint8Array>);
    await expectError(http(`/v1/runs/${run}/watch`), 429, "too_many_watchers", new RegExp(`has ${WATCHERS_PER_RUN_MAX} live views open already`));
    await open.pop()!.cancel();
    const again = await until(async () => {
      const res = await http(`/v1/runs/${run}/watch`);
      if (res.status === 200) return res;
      await res.text();
      return undefined;
    }, 5_000, "a place to be freed");
    await again.body!.cancel();
    for (const s of open) await s.cancel();
    // The run is untouched by all of it.
    expect((await engine.getRun(run))!.index.status).toBe("waiting");
  });

  it("a reader that never reads holds up nothing, and is dropped once it is too far behind", async () => {
    const run = await started(askThenLoop(300, "x".repeat(12_000)), {});
    await untilStatus(run, ["waiting"]);
    // Caught up and parked: from here every new entry is sent to it.
    const slow = ((await engine.watchRun(run)) as unknown as ReadableStream<Uint8Array>).getReader();
    const first = await slow.read();
    expect(first.done).toBe(false);
    await sleep(50);
    expect((await answer(post(`/v1/runs/${run}/signal`, { id: "s1", name: "answer", payload: { step: "ask", text: "go" } }))).status).toBe(200);
    // About 7 MB of entries follow, and nobody reads them: the run still finishes.
    await until(async () => (await runObject(run).status()).runStatus === "done", 60_000, "the run to finish with a stalled reader");
    const lastSeq = (await runObject(run).status()).lastSeq;
    expect(lastSeq).toBeGreaterThan(900);
    // The stalled reader was cut off, not fed 7 MB from memory.
    let got = first.value!.byteLength;
    let cut = false;
    try {
      for (;;) {
        const next = await slow.read();
        if (next.done) break;
        got += next.value.byteLength;
      }
    } catch {
      cut = true;
    }
    expect(cut).toBe(true);
    expect(got).toBeLessThan(WATCH_BUFFER_MAX + 2 * 1024 * 1024);
    // It reconnects from the last seq it saw and gets the rest, to the end.
    const res = await http(`/v1/runs/${run}/watch?after=${lastSeq - 3}`);
    const ids = [...(await res.text()).matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
    expect(ids).toEqual([lastSeq - 2, lastSeq - 1, lastSeq]);
  }, 90_000);
});

describe("a run nobody started", () => {
  it("answers 404 to every call and leaves its object's storage empty", async () => {
    const run = "run_0000000000000000000000N0PE";
    const empty = async (): Promise<void> => {
      const st = await runObject(run).status();
      expect({ tables: st.tables, lastSeq: st.lastSeq, alarmAt: st.alarmAt, leaseAt: st.leaseAt, run: st.run, watching: st.watching }).toEqual({ tables: 0, lastSeq: 0, alarmAt: null, leaseAt: undefined, run: undefined, watching: 0 });
      expect(await runObject(run).testStoredAlarm()).toBe(null);
    };
    await empty();
    const bytes = (await runObject(run).status()).bytes;
    // A watch, a signal and a read, and every other call that names a run.
    await expectError(http(`/v1/runs/${run}/watch`), 404, "not_found", `no run ${run}`);
    await expectError(post(`/v1/runs/${run}/signal`, { id: "s1", name: "go", payload: { a: 1 } }), 404, "not_found", `no run ${run}`);
    await expectError(http(`/v1/runs/${run}`), 404, "not_found");
    await empty();
    await expectError(http(`/v1/runs/${run}/events`), 404, "not_found");
    await expectError(http(`/v1/runs/${run}/payload/1`), 404, "not_found");
    await expectError(http(`/v1/runs/${run}/journal`), 404, "not_found");
    await expectError(post(`/v1/runs/${run}/cancel`, { reason: "stop" }), 404, "not_found", `no run ${run}`);
    await expectError(post(`/v1/runs/${run}/retry`, { step: "a" }), 404, "not_found", `no run ${run}`);
    await expectError(post(`/v1/runs/${run}/reset`, { node: "a" }), 404, "not_found", `no run ${run}`);
    await engine.wake(run); // nothing to wake: no error, as in core
    expect(await engine.getRun(run)).toBeUndefined();
    await empty();
    expect((await runObject(run).status()).bytes).toBe(bytes);
    // The object waking again (as after an eviction) still finds nothing.
    await runObject(run).testAbort().catch(() => {});
    await empty();
  });

  it("a started run's object has its tables, and still answers", async () => {
    const run = await started(asking);
    await untilStatus(run, ["waiting"]);
    expect((await runObject(run).status()).tables).toBe(5);
    expect((await answer(http(`/v1/runs/${run}`))).status).toBe(200);
  });
});

describe("keep-alives", () => {
  // WATCH_PING_MS is 400 in test/wrangler.toml (15 s by default).
  it("a quiet run's live view gets a ping, as an SSE comment over HTTP and a blank line over RPC", async () => {
    const run = await started(asking);
    await untilStatus(run, ["waiting"]);
    const dec = new TextDecoder();
    const readFor = async (stream: ReadableStream<Uint8Array>, ms: number): Promise<string> => {
      const reader = stream.getReader();
      let text = "";
      const end = Date.now() + ms;
      while (Date.now() < end) {
        const next = await Promise.race([reader.read(), sleep(end - Date.now()).then(() => undefined)]);
        if (!next || next.done) break;
        text += dec.decode(next.value, { stream: true });
      }
      await reader.cancel();
      return text;
    };
    const sse = await readFor((await http(`/v1/runs/${run}/watch`)).body!, 1500);
    expect(sse).toMatch(/^: watching\n\n/);
    expect(sse).toMatch(/\n\n: ping\n\n/);
    // Every entry is still whole, and nothing but entries and comments went out.
    const blocks = sse.split("\n\n").filter(Boolean);
    expect(blocks.filter((b) => !b.startsWith(": ")).every((b) => /^id: \d+\ndata: \{.*\}$/.test(b))).toBe(true);
    const lines = await readFor((await engine.watchRun(run)) as unknown as ReadableStream<Uint8Array>, 1500);
    expect(lines).toMatch(/\}\n\n/);
    expect(lines.split("\n").filter(Boolean).every((l) => typeof (JSON.parse(l) as { seq: number }).seq === "number")).toBe(true);
    // Both views left, and the run knows.
    await until(async () => (await runObject(run).status()).watching === 0, 5_000, "the views to be released");
  });
});

describe("random JSON at every route", () => {
  it("answers only 2xx or 4xx, every error in one shape (800 requests)", async () => {
    const done = await started(chain);
    await untilStatus(done, ["done"]);
    const waiting = await started(asking);
    await untilStatus(waiting, ["waiting"]);
    const rand = seeded(91912);
    const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)]!;
    const runs = [done, waiting, "run_00000000000000000000000000", "nope", "%00", ".."];
    const valid: Record<string, unknown> = {
      start: { scope: "space_fuzz", workflow: "w", graph: chain, input: { x: 1 }, actor: { u: 1 } },
      signal: { id: "s1", name: "noise", payload: { a: 1 } },
      cancel: { reason: "stop", actor: "me" },
      retry: { step: "a", actor: "me" },
      reset: { node: "a" },
    };
    const body = (kind: string): string => {
      const r = rand();
      if (r < 0.06) return pick(["", "{", "nope", "[]", "null", "1e999", '{"a":', "\u0000", '{"__proto__":{"x":1}}', "true"]);
      return JSON.stringify(r < 0.7 ? mutated(rand, valid[kind]) : r < 0.8 ? valid[kind] : randomJson(rand, 4));
    };
    const num = (): string => pick(["0", "1", "5", "-1", "0.5", "1e9", "abc", "", "99999999999999999999", "%00", "NaN"]);
    const counts: Record<number, number> = {};
    const seen = new Set<string>();
    for (let i = 0; i < 800; i++) {
      const run = pick(runs);
      const [method, path, b] = pick<() => [string, string, string?]>([
        () => ["POST", "/v1/runs", body("start")],
        () => ["POST", "/v1/runs", body("start")],
        () => ["POST", `/v1/runs/${run}/signal`, body("signal")],
        () => ["POST", `/v1/runs/${run}/cancel`, body("cancel")],
        () => ["POST", `/v1/runs/${run}/retry`, body("retry")],
        () => ["POST", `/v1/runs/${run}/reset`, body("reset")],
        () => ["GET", `/v1/runs?scope=${pick(["space_fuzz", "", "%00"])}&limit=${num()}&before=${num()}&status=${pick(["done", "bogus", "", "done,failed"])}&cursor=${pick(["", "zz", "%7B%7D"])}`],
        () => ["GET", `/v1/runs/${run}`],
        () => ["GET", `/v1/runs/${run}/events?after=${num()}&limit=${num()}`],
        () => ["GET", `/v1/runs/${run}/payload/${num()}`],
        () => ["GET", `/v1/runs/${run}/journal`],
        () => ["GET", pick(["/v1/workflows", "/v1/node-types", "/v1/settings", "/v1", "/v1/", "/v1/x/y/z", "/", "/v1/runs/a/b/c/d"])],
        () => [pick(["DELETE", "PATCH", "PUT"]), `/v1/runs/${run}`, undefined],
      ])();
      const a = await answer(send(method, path, method === "GET" ? undefined : b));
      counts[a.status] = (counts[a.status] ?? 0) + 1;
      const what = `${method} ${path} ${(b ?? "").slice(0, 300)} -> ${a.status} ${a.text.slice(0, 200)}`;
      expect(a.status === 200 || (a.status >= 400 && a.status < 500), what).toBe(true);
      if (a.status >= 400) {
        expect(Object.keys(a.json ?? {}), what).toEqual(["error"]);
        expect(typeof a.json.error.code, what).toBe("string");
        expect(typeof a.json.error.message, what).toBe("string");
        expect(a.text, what).not.toMatch(/\n\s+at |node_modules/);
        seen.add(`${a.status} ${a.json.error.code}`);
      }
    }
    expect(counts[200]).toBeGreaterThan(80);
    expect(counts[400]).toBeGreaterThan(80);
    expect([...seen].sort()).toEqual(expect.arrayContaining(["400 invalid", "404 not_found"]));
    // The engine still does its work.
    const after = await started(chain);
    await untilStatus(after, ["done"]);
  }, 120_000);
});
