// EngineService over Connect on the dev server: every call, in binary and in proto JSON, against a real engine.
import type { AddressInfo } from "node:net";
import { Code, ConnectError, createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import {
  createEngine, createMemoryBackend, journalEntryFromProto, runViewFromProto, startToProto, valueFromProto, valueToProto,
  type Graph, type GraphWire, type Host, type JournalEntry, type NodeTypeInfo, type RunView, type StepResult,
} from "@graph-engine/core";
import { EngineService, RunStatus } from "@graph-engine/proto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApiServer } from "../src/server.ts";

const port = (name: string, execution = false) => (execution ? { name, execution } : { name, type: "any" });
const action = (name: string, outputs: string[] = []): NodeTypeInfo => ({
  name, kind: "action", version: "1", inputs: [port("run", true), port("value"), port("a"), port("b")], outputs: [port("then", true), port("failed", true), ...outputs.map((o) => port(o))],
});
const TYPES: Record<string, NodeTypeInfo> = {
  "t.start": { name: "t.start", kind: "event", version: "1", inputs: [], outputs: [port("then", true), port("x")] },
  "t.echo": action("t.echo", ["value"]),
  "t.add": action("t.add", ["sum"]),
  "t.ask": action("t.ask", ["answer"]),
};
const calls: string[] = [];
const host: Host = {
  nodeType: (name) => TYPES[name],
  async runStep(req): Promise<StepResult> {
    calls.push(req.key);
    switch (req.node.type) {
      case "t.echo":
        return { done: { outputs: { value: req.input.value ?? null } } };
      case "t.add":
        return { done: { outputs: { sum: Number(req.input.a ?? 0) + Number(req.input.b ?? 0) } } };
      case "t.ask":
        if (!req.resume) return { wait: { on: "answer", match: { name: "answer", where: { step: req.step } }, timeout: "1h" } };
        return "timedOut" in req.resume ? { failed: { message: "nobody answered", retryable: false } } : { done: { outputs: { answer: (req.resume.signal.payload as { text?: string }).text ?? null } } };
      default:
        return { failed: { message: `no ${req.node.type}` } };
    }
  },
};
const ex = (from: string, to: string): GraphWire => ({ from: { node: from, port: "then" }, to: { node: to, port: "run" } });
const da = (from: string, fromPort: string, to: string, toPort: string): GraphWire => ({ from: { node: from, port: fromPort }, to: { node: to, port: toPort } });
/** ev -> a (echo x) -> b (a.value + 2) */
const chain: Graph = {
  version: "v1",
  nodes: [{ id: "ev", type: "t.start" }, { id: "a", type: "t.echo" }, { id: "b", type: "t.add", values: { b: 2 } }],
  wires: [ex("ev", "a"), da("ev", "x", "a", "value"), ex("a", "b"), da("a", "value", "b", "a")],
};
/** ev -> ask (waits for an answer) -> reply (echo the answer) */
const asking: Graph = {
  version: "v1",
  nodes: [{ id: "ev", type: "t.start" }, { id: "ask", type: "t.ask" }, { id: "reply", type: "t.echo" }],
  wires: [ex("ev", "ask"), ex("ask", "reply"), da("ask", "answer", "reply", "value")],
};

const backend = createMemoryBackend();
const engine = createEngine({ ...backend, host });
const changed: string[] = [];
const server = createApiServer({ engine, beforeChange: async (run) => void changed.push(run) });
let base = "";
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  server.close();
  await backend.close();
});

async function untilStatus(run: string, statuses: string[]): Promise<RunView> {
  for (let i = 0; i < 2000; i++) {
    const v = await engine.getRun(run);
    if (v && statuses.includes(v.index.status)) return v;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${run} to be ${statuses.join("/")}`);
}
const codeOf = async (p: Promise<unknown>): Promise<Code | "ok"> => p.then(() => "ok" as const, (e: unknown) => ConnectError.from(e).code);
const drain = async (stream: AsyncIterable<unknown>): Promise<void> => {
  for await (const _ of stream) void _;
};

for (const format of ["binary", "json"] as const) {
  const client = () => createClient(EngineService, createConnectTransport({ baseUrl: base, httpVersion: "1.1", useBinaryFormat: format === "binary" }));
  const scope = `space_${format}`;

  describe(`EngineService over Connect on the dev server (${format})`, () => {
    it("StartRun, GetRun, ListRunEvents, GetPayload, ExportJournal, ListRuns", async () => {
      const c = client();
      const started = await c.startRun(startToProto({ scope, workflow: "wf_connect", graph: chain, input: { x: 1 }, startKey: "k1" }));
      expect(started.existing).toBe(false);
      const run = started.run;
      await untilStatus(run, ["done"]);
      expect(await c.startRun(startToProto({ scope, workflow: "wf_connect", graph: chain, input: { x: 1 }, startKey: "k1" }))).toMatchObject({ run, existing: true });

      const view = runViewFromProto((await c.getRun({ run })).run!);
      expect(view).toEqual(await engine.getRun(run));
      expect(view.index.status).toBe("done");

      const { events } = await c.listRunEvents({ run, afterSeq: 1, limit: 2 });
      expect(events.map(journalEntryFromProto)).toEqual(await engine.listRunEvents(run, 1, 2));

      const b = view.steps.find((s) => s.step === "b")!;
      expect(valueFromProto((await c.getPayload({ run, seq: b.firstSeq! })).payload!)).toEqual({ a: 1, b: 2 });

      let text = "";
      for await (const page of c.exportJournal({ run })) text += page.lines;
      expect(text).toBe(await engine.exportJournal(run));

      const listed = await c.listRuns({ scope, workflow: "wf_connect", status: [RunStatus.DONE, RunStatus.FAILED], failedFirst: true });
      expect(listed.runs.map((r) => r.run)).toEqual([run]);
      expect(listed.runs[0]!.status).toBe(RunStatus.DONE);
    });

    it("a start without a scope takes the server's default", async () => {
      const { run } = await client().startRun({ graph: startToProto({ scope: "x", graph: chain }).graph! });
      expect((await untilStatus(run, ["done"])).index.scope).toBe("local");
    });

    it("WatchRun gives every entry and ends with the run; SendSignal wakes it", async () => {
      const c = client();
      const { run } = await c.startRun(startToProto({ scope, graph: asking }));
      await untilStatus(run, ["waiting"]);
      const seen: JournalEntry[] = [];
      let signalled = false;
      for await (const m of c.watchRun({ run })) {
        if (m.entry) seen.push(journalEntryFromProto(m.entry));
        if (!signalled && seen.at(-1)?.type === "step_waiting") {
          signalled = true;
          await c.sendSignal({ run, signal: { id: "ans-1", name: "answer", payload: valueToProto({ step: "ask", text: "ok" }) } });
        }
      }
      expect(seen.map((e) => e.seq)).toEqual(seen.map((_, i) => i + 1));
      expect(seen.at(-1)?.type).toBe("run_ended");
      expect(seen).toEqual(await engine.listRunEvents(run));
      expect(changed).toContain(run);

      const tail: number[] = [];
      for await (const m of c.watchRun({ run, afterSeq: seen.length - 2 })) if (m.entry) tail.push(m.entry.seq);
      expect(tail).toEqual([seen.length - 1, seen.length]);
    });

    it("a WatchRun reader that leaves a waiting run frees its place: more leave than a run may have open", async () => {
      const c = client();
      const { run } = await c.startRun(startToProto({ scope, graph: asking }));
      await untilStatus(run, ["waiting"]);
      for (let i = 0; i < 40; i++) {
        const abort = new AbortController();
        let entries = 0;
        try {
          for await (const m of c.watchRun({ run }, { signal: abort.signal })) {
            if (m.entry && ++entries === 3) abort.abort(); // run_started, the event, the step waiting: then nothing, and the reader goes
          }
        } catch (err) {
          expect([i, ConnectError.from(err).code]).toEqual([i, Code.Canceled]);
        }
        expect(entries).toBe(3);
      }
      await c.cancelRun({ run, reason: "done watching" });
    });

    it("CancelRun, WakeRun, RetryStep and ResetToNode", async () => {
      const c = client();
      const { run } = await c.startRun(startToProto({ scope, graph: asking }));
      await untilStatus(run, ["waiting"]);
      await c.wakeRun({ run });
      await c.cancelRun({ run, reason: "enough" });
      expect((await untilStatus(run, ["cancelled"])).index.summary).toBe("enough");

      const done = await c.startRun(startToProto({ scope, graph: chain, input: { x: 2 } }));
      await untilStatus(done.run, ["done"]);
      const before = calls.filter((k) => k.startsWith(done.run)).length;
      await c.resetToNode({ run: done.run, node: "b" });
      await untilStatus(done.run, ["done"]);
      const entries = await engine.listRunEvents(done.run);
      expect(entries.some((e) => e.type === "step_reset" && e.step === "b" && e.by === "reset")).toBe(true);
      expect(calls.filter((k) => k.startsWith(done.run)).length).toBe(before + 1);
      expect(await codeOf(c.retryStep({ run: done.run, step: "b" }))).toBe(Code.Aborted);
      expect(await codeOf(c.retryStep({ run: done.run, step: "" }))).toBe(Code.InvalidArgument);
    });

    it("answers with Connect codes", async () => {
      const c = client();
      const missing = "run_00000000000000000000000000";
      expect(await codeOf(c.getRun({ run: missing }))).toBe(Code.NotFound);
      expect(await codeOf(c.listRunEvents({ run: missing }))).toBe(Code.NotFound);
      expect(await codeOf(c.getPayload({ run: missing, seq: 1 }))).toBe(Code.NotFound);
      expect(await codeOf(c.sendSignal({ run: missing, signal: { id: "s", name: "answer" } }))).toBe(Code.NotFound);
      expect(await codeOf(c.wakeRun({ run: missing }))).toBe(Code.NotFound);
      expect(await codeOf(drain(c.watchRun({ run: missing })))).toBe(Code.NotFound);
      expect(await codeOf(drain(c.exportJournal({ run: missing })))).toBe(Code.NotFound);
      expect(await codeOf(c.startRun({ scope }))).toBe(Code.InvalidArgument);
      expect(await codeOf(c.cancelRun({ run: missing, reason: "x".repeat(70_000) }))).toBe(Code.ResourceExhausted);
    });

    it("refuses a page on another site, as the JSON routes do", async () => {
      const res = await fetch(`${base}/graphengine.v1.EngineService/GetRun`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://elsewhere.example" },
        body: "{}",
      });
      expect(res.status).toBe(403);
      // Connect reads an HTTP 403 with no Connect error in it as permission_denied.
      const there = createClient(EngineService, createConnectTransport({ baseUrl: base, httpVersion: "1.1", useBinaryFormat: format === "binary", interceptors: [(next) => (req) => (req.header.set("origin", "https://elsewhere.example"), next(req))] }));
      expect(await codeOf(there.getRun({ run: "run_A" }))).toBe(Code.PermissionDenied);
    });
  });
}
