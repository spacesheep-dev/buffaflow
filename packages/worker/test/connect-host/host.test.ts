// The engine with its host over Connect (HOST_PROTOCOL = "connect"): steps, node types, a resume, a cancelled job.
import { env } from "cloudflare:workers";
import { connectHost, fetchTransport } from "@buffaflow/connect";
import type { Graph, JournalEntry } from "@buffaflow/core";
import { describe, expect, it } from "vitest";
import { FAKE_TYPES } from "../fake-steps.ts";
import { asking, chain, engine, handOff, ledger, start, until, untilStatus } from "../helpers.ts";

describe("the host over Connect, through the HOST binding", () => {
  it("is what this Worker is set to", () => expect((env as unknown as { HOST_PROTOCOL?: string }).HOST_PROTOCOL).toBe("connect"));

  it("runs a graph: its node types from ListNodeTypes, by name, each step by RunStep with its trace context", async () => {
    const { run } = await start(chain, { x: 1 }, "space_connect_host");
    const view = await untilStatus(run, ["done"]);
    expect(view.steps.map((s) => [s.step, s.status])).toEqual([["ev", "done"], ["a", "done"], ["b", "done"]]);
    const b = view.steps.find((s) => s.step === "b")!;
    expect(await engine.getPayload(run, b.lastSeq!)).toEqual({ sum: 3 });
    const calls = await ledger().calls(run);
    expect(calls.map((c) => [c.step, c.attempt, c.resumed])).toEqual([["a", 1, false], ["b", 1, false]]);
    for (const c of calls) expect(c.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    const first = ((await engine.listRunEvents(run, 0, 1)) as JournalEntry[])[0] as Extract<JournalEntry, { type: "run_started" }>;
    expect(first.nodeTypes).toEqual({ "test.start": "1", "test.echo": "1", "test.add": "1" });
    // The engine asked for the graph's types, not the whole registry.
    const asks = (await ledger().typeAsks()).map((names) => [...names].sort());
    expect(asks).toContainEqual(["test.add", "test.echo", "test.start"]);
    expect(asks).not.toContainEqual([]);
  });

  it("parks on the host's wait and resumes it with the signal", async () => {
    const { run } = await start(asking, {}, "space_connect_host");
    await untilStatus(run, ["waiting"]);
    await engine.signal(run, { id: "s1", name: "answer", payload: { step: "ask", text: "ok" } });
    const view = await untilStatus(run, ["done"]);
    const reply = view.steps.find((s) => s.step === "reply")!;
    expect(await engine.getPayload(run, reply.lastSeq!)).toEqual({ value: "ok" });
    expect((await ledger().calls(run)).filter((c) => c.step === "ask").map((c) => c.resumed)).toEqual([false, true]);
  });

  it("asks the host to cancel a job when its run is cancelled", async () => {
    const { run } = await start(handOff, {}, "space_connect_host");
    await untilStatus(run, ["waiting"]);
    await engine.cancel(run, "stop");
    await untilStatus(run, ["cancelled"]);
    await until(async () => (await ledger().cancels()).includes(`${run}/job`), 5000, "cancelJob");
  });

  it("asks ListNodeTypes with the run's actor and scope, so two makers' runs get their own types", async () => {
    const scope = "makers_connect";
    const graph = (type: string): Graph => ({
      version: "v1",
      nodes: [{ id: "ev", type: "test.start" }, { id: "m", type }],
      wires: [{ from: { node: "ev", port: "then" }, to: { node: "m", port: "run" } }],
    });
    const started = async (run: string) => (((await engine.listRunEvents(run, 0, 1)) as JournalEntry[])[0] as Extract<JournalEntry, { type: "run_started" }>).nodeTypes;
    const ada = await start(graph("test.made"), {}, scope, { actor: { maker: "ada" } });
    const bo = await start(graph("test.made"), {}, scope, { actor: { maker: "bo" } });
    expect((await untilStatus(ada.run, ["done", "failed"])).index.status).toBe("done");
    expect((await untilStatus(bo.run, ["done", "failed"])).index.status).toBe("done");
    expect((await started(ada.run))["test.made"]).toBe("ada-1");
    expect((await started(bo.run))["test.made"]).toBe("bo-1");
    const calls = await ledger().typeCalls(scope);
    expect(calls.map((c) => c.actor)).toEqual([{ maker: "ada" }, { maker: "bo" }]);
    expect(calls.every((c) => c.scope === scope)).toBe(true);
    // A type only ada has: bo's run doesn't know it.
    const boOnly = await start(graph("test.ada_only"), {}, scope, { actor: { maker: "bo" } });
    expect((await untilStatus(boOnly.run, ["failed"])).index.summary).toContain("test.ada_only");
  });

  it("fails a run at start for a type the host doesn't list", async () => {
    const { run } = await start({ version: "v1", nodes: [{ id: "ev", type: "test.start" }, { id: "x", type: "test.nothing" }], wires: [] }, {}, "space_connect_host");
    const view = await untilStatus(run, ["failed"]);
    expect(view.index.summary).toContain("test.nothing");
  });

  it("connectHost is a Host: the registry, a step, in binary and JSON", async () => {
    for (const json of [false, true]) {
      const host = connectHost(fetchTransport(env.HOST, { baseUrl: "https://host", json }));
      expect(host.nodeType("test.echo")).toBeUndefined();
      expect((await host.loadNodeTypes()).map((t) => t.name).sort()).toEqual(Object.keys(FAKE_TYPES).sort());
      expect(host.nodeType("test.echo")).toEqual(FAKE_TYPES["test.echo"]);
      // By name: only those, a name the host doesn't have is left out, and the types learnt before stay.
      expect(await host.loadNodeTypes(["test.add", "test.nothing"])).toEqual([FAKE_TYPES["test.add"]]);
      expect(host.nodeType("test.echo")).toEqual(FAKE_TYPES["test.echo"]);
      // The run's actor and scope reach the host's nodeTypes, in either encoding.
      expect((await host.loadNodeTypes(["test.made"], { actor: { maker: "bo", n: [1, null] }, scope: "makers_direct" })).map((t) => t.version)).toEqual(["bo-1"]);
      const key = `run_x/${json ? "j" : "b"}`;
      const req = { run: "run_x", step: "a", node: { id: "a", type: "test.add" }, input: { a: 2, b: 3 }, key, attempt: 1, deadline: Date.now() + 1000, scope: "s" };
      expect(await host.runStep(req)).toEqual({ done: { outputs: { sum: 5 } } });
      expect(await host.runStep({ ...req, node: { id: "a", type: "test.ask" } })).toEqual({ wait: { on: "answer", match: { name: "answer", where: { step: "a" } }, timeout: "1h" } });
      expect(await host.runStep({ ...req, node: { id: "a", type: "test.nothing" } })).toEqual({ failed: { message: "fake host has no test.nothing", retryable: false } });
    }
  });
});
