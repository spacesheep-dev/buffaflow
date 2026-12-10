import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { JournalEntry, RunView } from "@buffaflow/core";
import { engine, asking, chain, ledger, untilStatus } from "./helpers.ts";

const http = (path: string, init?: RequestInit) => engine.fetch(new Request(`https://engine${path}`, init));
const post = (path: string, body: unknown) =>
  http(path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });

describe("the runs UI's HTTP routes, through the service binding", () => {
  // The Worker records no spans: trace context is all it passes on, so this is its telemetry, on either engine.
  it("joins the caller's trace: traceparent on start reaches every host call, each with its own span id, tracestate kept", async () => {
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const parentSpan = "00f067aa0ba902b7";
    const tracestate = "congo=t61rcWkgMzE,rojo=00f067aa0ba902b7";
    const res = await http("/v1/runs", {
      method: "POST",
      body: JSON.stringify({ scope: "space_http", workflow: "wf_trace", graph: chain, input: { x: 1 } }),
      headers: { "content-type": "application/json", traceparent: `00-${traceId}-${parentSpan}-01`, tracestate },
    });
    const { run } = (await res.json()) as { run: string };
    await untilStatus(run, ["done"]);
    const calls = await ledger().calls(run);
    expect(calls.map((c) => c.step)).toEqual(["a", "b"]);
    const parts = calls.map((c) => /^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/.exec(c.traceparent));
    for (const p of parts) expect(p?.[1]).toBe(traceId);
    const spans = parts.map((p) => p?.[2]);
    expect(new Set(spans).size).toBe(2);
    expect(spans).not.toContain(parentSpan);
    expect(calls.map((c) => c.tracestate)).toEqual([tracestate, tracestate]);
    const first = (await (await http(`/v1/runs/${run}/events?limit=1`)).json()) as { events: JournalEntry[] };
    expect((first.events[0] as Extract<JournalEntry, { type: "run_started" }>).trace?.traceparent).toContain(traceId);
  });

  it("starts, lists, reads and exports a run", async () => {
    const res = await post("/v1/runs", { scope: "space_http", workflow: "wf_http", graph: chain, input: { x: 1 } });
    expect(res.status).toBe(200);
    const { run } = (await res.json()) as { run: string };
    await untilStatus(run, ["done"]);

    const view = (await (await http(`/v1/runs/${run}`)).json()) as RunView;
    expect(view.index.status).toBe("done");

    const { events } = (await (await http(`/v1/runs/${run}/events?after=1&limit=2`)).json()) as { events: JournalEntry[] };
    expect(events.map((e) => e.seq)).toEqual([2, 3]);

    const started = view.steps.find((s) => s.step === "b")!;
    expect(await (await http(`/v1/runs/${run}/payload/${started.firstSeq}`)).json()).toEqual({ a: 1, b: 2 });

    const journal = await http(`/v1/runs/${run}/journal`);
    expect(journal.headers.get("content-type")).toBe("application/x-ndjson");
    const lines = (await journal.text()).trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[0]).toEqual({ format: 1, run });
    expect(lines.length - 1).toBe(view.lastSeq);

    let list: { runs: { run: string }[] } = { runs: [] };
    for (let i = 0; i < 100 && !list.runs.some((r) => r.run === run); i++) {
      list = (await (await http(`/v1/runs?scope=space_http&workflow=wf_http&status=done,failed&failedFirst=1`)).json()) as typeof list;
    }
    expect(list.runs.map((r) => r.run)).toContain(run);

    // startedBefore, and its old name `before`
    const { startedAt } = (list.runs as unknown as { run: string; startedAt: number }[]).find((r) => r.run === run)!;
    const ids = async (q: string) => ((await (await http(`/v1/runs?scope=space_http&workflow=wf_http&${q}`)).json()) as typeof list).runs.map((r) => r.run);
    expect(await ids(`startedBefore=${startedAt}`)).not.toContain(run);
    expect(await ids(`before=${startedAt}`)).not.toContain(run);
    expect(await ids(`startedBefore=${startedAt + 1}`)).toContain(run);
    expect(await ids(`before=${startedAt + 1}`)).toContain(run);
  });

  it("streams a run's entries as server-sent events, through a signal to the end", async () => {
    const { run } = (await (await post("/v1/runs", { scope: "space_http", graph: asking })).json()) as { run: string };
    await untilStatus(run, ["waiting"]);
    const res = await http(`/v1/runs/${run}/watch?after=0`);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expect((await post(`/v1/runs/${run}/signal`, { id: "s1", name: "answer", payload: { step: "ask", text: "ok" } })).status).toBe(200);

    const text = await res.text(); // ends after run_ended
    const entries = text.split("\n\n").filter((b) => b.includes("data: ")).map((b) => JSON.parse(b.split("data: ")[1]!) as JournalEntry);
    expect(entries[0]!.seq).toBe(1);
    expect(entries.map((e) => e.seq)).toEqual(entries.map((_, i) => i + 1));
    expect(entries.at(-1)!.type).toBe("run_ended");
    expect(text).toMatch(/^: watching\n\nid: 1\n/);
  });

  it("answers errors as {error: {code, message}}", async () => {
    const cases: [Response, number][] = [
      [await http("/v1/runs"), 400], // no scope
      [await post("/v1/runs", { graph: chain }), 400], // no scope
      [await post("/v1/runs", "nope"), 400],
      [await http("/v1/runs/run_00000000000000000000000000"), 404],
      [await http("/v1/runs/not-a-run"), 404],
      [await http("/v1/nothing"), 404],
      [await http("/v1/runs?scope=s&status=bogus"), 400],
      [await post("/v1/runs/run_00000000000000000000000000/retry", {}), 400],
    ];
    for (const [res, status] of cases) {
      expect(res.status).toBe(status);
      const body = (await res.json()) as { error: { code: string; message: string } };
      expect(typeof body.error.code).toBe("string");
      expect(typeof body.error.message).toBe("string");
    }
  });

  it("has no public route", async () => {
    const { exports } = await import("cloudflare:workers");
    const res = await (exports as unknown as { default: Fetcher }).default.fetch("https://engine/v1/runs?scope=s");
    expect(res.status).toBe(404);
  });
});
