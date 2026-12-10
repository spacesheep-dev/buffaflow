// EngineService over Connect, through the service binding's fetch: every call, in binary and in proto JSON.
import { Code, ConnectError, createClient } from "@connectrpc/connect";
import { fetchTransport } from "@buffaflow/connect";
import { journalEntryFromProto, runViewFromProto, startToProto, valueToProto, type JournalEntry } from "@buffaflow/core";
import { EngineService, RunStatus } from "@buffaflow/proto";
import { describe, expect, it } from "vitest";
import { asking, chain, engine, ledger, runObject, until, untilStatus } from "./helpers.ts";

const codeOf = async (p: Promise<unknown>): Promise<Code | "ok"> => p.then(() => "ok" as const, (e: unknown) => ConnectError.from(e).code);

for (const format of ["binary", "json"] as const) {
  const client = createClient(EngineService, fetchTransport(engine, { json: format === "json" }));
  const scope = `space_connect_${format}`;

  describe(`EngineService over Connect (${format})`, () => {
    it("StartRun, GetRun, ListRunEvents, GetPayload, ExportJournal, ListRuns", async () => {
      const started = await client.startRun(startToProto({ scope, workflow: "wf_connect", graph: chain, input: { x: 1 }, startKey: "k1" }));
      expect(started.existing).toBe(false);
      const run = started.run;
      await untilStatus(run, ["done"]);
      expect((await client.startRun(startToProto({ scope, workflow: "wf_connect", graph: chain, input: { x: 1 }, startKey: "k1" })))).toMatchObject({ run, existing: true });

      const view = runViewFromProto((await client.getRun({ run })).run!);
      expect(view).toEqual(await engine.getRun(run));
      expect(view.index.status).toBe("done");

      const { events } = await client.listRunEvents({ run, afterSeq: 1, limit: 2 });
      expect(events.map(journalEntryFromProto)).toEqual(await engine.listRunEvents(run, 1, 2));

      const b = view.steps.find((s) => s.step === "b")!;
      expect((await client.getPayload({ run, seq: b.firstSeq! })).payload?.kind).toMatchObject({ case: "structValue" });

      let text = "";
      for await (const page of client.exportJournal({ run })) text += page.lines;
      expect(text).toBe(await engine.exportJournal(run));

      let listed: string[] = [];
      for (let i = 0; i < 100 && !listed.includes(run); i++) {
        listed = (await client.listRuns({ scope, workflow: "wf_connect", status: [RunStatus.DONE, RunStatus.FAILED], failedFirst: true })).runs.map((r) => r.run);
      }
      expect(listed).toContain(run);

      // started_before, and its old name `before`: a time before the run leaves it out, one after keeps it
      const at = (ms: number) => ({ seconds: BigInt(Math.floor(ms / 1000)), nanos: (ms % 1000) * 1e6 });
      const ids = async (q: object) => (await client.listRuns({ scope, workflow: "wf_connect", ...q })).runs.map((r) => r.run);
      const early = at(view.index.startedAt - 1000), late = at(view.index.startedAt + 1);
      expect([await ids({ startedBefore: early }), await ids({ before: early })]).toEqual([[], []]);
      expect([await ids({ startedBefore: late }), await ids({ before: late })]).toEqual([[run], [run]]);
      expect(await ids({ startedBefore: late, before: early })).toEqual([run]);   // both: the new name wins
    });

    it("WatchRun gives every entry, keep-alives while it waits, and ends with the run; SendSignal wakes it", async () => {
      const { run } = await client.startRun(startToProto({ scope, graph: asking }));
      await untilStatus(run, ["waiting"]);
      const seen: JournalEntry[] = [];
      let pings = 0;
      let signalled = false;
      for await (const m of client.watchRun({ run })) {
        if (m.entry) seen.push(journalEntryFromProto(m.entry));
        else pings++;
        if (pings >= 1 && !signalled) {
          signalled = true;
          await client.sendSignal({ run, signal: { id: "ans-1", name: "answer", payload: valueToProto({ step: "ask", text: "ok" }) } });
        }
      }
      expect(pings).toBeGreaterThanOrEqual(1);
      expect(seen.map((e) => e.seq)).toEqual(seen.map((_, i) => i + 1));
      expect(seen.at(-1)?.type).toBe("run_ended");
      expect(seen).toEqual(await engine.listRunEvents(run));

      // From a seq: only what came after it.
      const tail: number[] = [];
      for await (const m of client.watchRun({ run, afterSeq: seen.length - 2 })) if (m.entry) tail.push(m.entry.seq);
      expect(tail).toEqual([seen.length - 1, seen.length]);
    });

    it("a WatchRun reader that leaves frees its place on the run", async () => {
      const { run } = await client.startRun(startToProto({ scope, graph: asking }));
      await untilStatus(run, ["waiting"]);
      for (let i = 0; i < 3; i++) {
        const abort = new AbortController();
        let entries = 0;
        try {
          for await (const m of client.watchRun({ run }, { signal: abort.signal })) {
            if (m.entry) entries++;
            else abort.abort(); // the first keep-alive: everything written so far has been read
          }
        } catch (err) {
          expect(ConnectError.from(err).code).toBe(Code.Canceled);
        }
        expect(entries).toBeGreaterThan(0);
      }
      await until(async () => (await runObject(run).status()).watching === 0, 5_000, "the views to be released");
      await client.cancelRun({ run, reason: "done watching" });
    });

    it("CancelRun, WakeRun, RetryStep and ResetToNode", async () => {
      const { run } = await client.startRun(startToProto({ scope, graph: asking }));
      await untilStatus(run, ["waiting"]);
      await client.wakeRun({ run });
      expect((await untilStatus(run, ["waiting"])).index.status).toBe("waiting");
      await client.cancelRun({ run, reason: "enough" });
      const cancelled = await untilStatus(run, ["cancelled"]);
      expect(cancelled.index.summary).toBe("enough");

      const done = await client.startRun(startToProto({ scope, graph: chain, input: { x: 2 } }));
      await untilStatus(done.run, ["done"]);
      const before = (await ledger().calls(done.run)).length;
      await client.resetToNode({ run: done.run, node: "b" });
      await untilStatus(done.run, ["done"]);
      const entries = (await engine.listRunEvents(done.run)) as JournalEntry[];
      expect(entries.some((e) => e.type === "step_reset" && e.step === "b" && e.by === "reset")).toBe(true);
      expect((await ledger().calls(done.run)).length).toBe(before + 1);
      // Nothing failed in it: a retry of a step that didn't fail is a conflict.
      expect(await codeOf(client.retryStep({ run: done.run, step: "b" }))).toBe(Code.Aborted);
      expect(await codeOf(client.retryStep({ run: done.run, step: "" }))).toBe(Code.InvalidArgument);
    });

    it("answers with Connect codes", async () => {
      const missing = "run_00000000000000000000000000";
      expect(await codeOf(client.getRun({ run: missing }))).toBe(Code.NotFound);
      expect(await codeOf(client.getRun({ run: "nope" }))).toBe(Code.NotFound);
      expect(await codeOf(client.listRunEvents({ run: missing }))).toBe(Code.NotFound);
      expect(await codeOf(client.sendSignal({ run: missing, signal: { id: "s", name: "answer" } }))).toBe(Code.NotFound);
      expect(await codeOf((async () => { for await (const _ of client.watchRun({ run: missing })) void _; })())).toBe(Code.NotFound);
      expect(await codeOf((async () => { for await (const _ of client.exportJournal({ run: missing })) void _; })())).toBe(Code.NotFound);
      expect(await codeOf(client.startRun({ scope }))).toBe(Code.InvalidArgument);
      expect(await codeOf(client.startRun(startToProto({ scope: "", graph: chain })))).toBe(Code.InvalidArgument);
      expect(await codeOf(client.listRuns({}))).toBe(Code.InvalidArgument);
      expect(await codeOf(client.cancelRun({ run: missing, reason: "x".repeat(70_000) }))).toBe(Code.ResourceExhausted);
    });
  });
}

describe("Connect is the only protocol served", () => {
  it("a gRPC or gRPC-web call is refused (415), so the Worker carries neither", async () => {
    for (const type of ["application/grpc", "application/grpc-web+proto"]) {
      const res = await engine.fetch(new Request("https://engine/buffaflow.v1.EngineService/GetRun", { method: "POST", headers: { "content-type": type }, body: new Uint8Array(5) }));
      expect(res.status).toBe(415);
    }
  });
});

describe("the /v1 JSON routes still answer beside Connect", () => {
  it("GET /v1/runs/:run", async () => {
    const res = await engine.fetch(new Request("https://engine/v1/runs/run_00000000000000000000000000"));
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("not_found");
  });
});
