// What comes in over HTTP, checked before the engine sees it: shapes, sizes, numbers, and errors as answers.
import { describe, expect, it } from "vitest";
import {
  ConflictError, EngineError, JSON_DEPTH_MAX, TooLargeError, TooManyWatchersError, cancelBody, compile, deeperThan, errorAnswer, graphShape, mutated,
  parseBody, pathParts, randomJson, resetBody, retryBody, seeded, signalBody, signalRequest, startRequest, testNodeTypes, traceContext, wholeNumber,
  type Graph,
} from "../src/index.ts";

const good: Graph = {
  version: "1",
  nodes: [
    { id: "ev", type: "test.event" },
    { id: "a", type: "test.action", values: { n: 1 }, label: "A", at: { x: 1, y: 2 }, timeout: "30s", retry: { maxAttempts: 3, initialInterval: "1s", backoff: 2, maxInterval: "1m" } },
    { id: "each", type: "flow.for_each", values: { concurrency: 2 } },
  ],
  wires: [
    { from: { node: "ev", port: "then" }, to: { node: "a", port: "run" } },
    { from: { node: "a", port: "then" }, to: { node: "each", port: "run" }, side: false, default: null },
  ],
  state: [{ name: "count", type: "number", default: 0, scope: "GRAPH_STATE_SCOPE_EVERY_RUN" }],
};
const says = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(EngineError);
    expect((e as EngineError).code).toBe("invalid");
    return (e as Error).message;
  }
  return "";
};
const enc = (v: unknown) => new TextEncoder().encode(typeof v === "string" ? v : JSON.stringify(v));

describe("a graph's shape", () => {
  it("takes a whole graph, and one with no version or state", () => {
    expect(graphShape(good)).toBe(good);
    expect(() => graphShape({ nodes: [], wires: [] })).not.toThrow();
  });

  it.each([
    [undefined, "graph: is required"],
    [null, "graph: must be an object"],
    [[], "graph: must be an object"],
    [{ wires: [] }, "graph.nodes: must be a list"],
    [{ nodes: [], wires: {} }, "graph.wires: must be a list"],
    [{ nodes: [null], wires: [] }, "graph.nodes[0]: must be an object"],
    [{ nodes: [{ id: 5, type: "t" }], wires: [] }, "graph.nodes[0].id: must be a string"],
    [{ nodes: [{ id: "a", type: 5 }], wires: [] }, "graph.nodes[0].type: must be a string"],
    [{ nodes: [{ id: "a", type: "t", values: [] }], wires: [] }, "graph.nodes[0].values: must be an object"],
    [{ nodes: [{ id: "a", type: "t", timeout: 30 }], wires: [] }, "graph.nodes[0].timeout: must be a string"],
    [{ nodes: [{ id: "a", type: "t", retry: 3 }], wires: [] }, "graph.nodes[0].retry: must be an object"],
    [{ nodes: [{ id: "a", type: "t", retry: { maxAttempts: "3" } }], wires: [] }, "graph.nodes[0].retry.maxAttempts: must be a number"],
    [{ nodes: [{ id: "a", type: "t", at: { x: 1 } }], wires: [] }, "graph.nodes[0].at.y: must be a number"],
    [{ nodes: [], wires: [{}] }, "graph.wires[0].from: must be an object"],
    [{ nodes: [], wires: [{ from: { node: "a", port: "p" }, to: { node: "b" } }] }, "graph.wires[0].to.port: must be a string"],
    [{ nodes: [], wires: [{ from: { node: "a", port: "p" }, to: { node: "b", port: "q" }, side: "yes" }] }, "graph.wires[0].side: must be true or false"],
    [{ nodes: [], wires: [], state: 5 }, "graph.state: must be a list"],
    [{ nodes: [], wires: [], state: [{ name: "n" }] }, "graph.state[0].type: must be a string"],
    [{ nodes: [], wires: [], version: 2 }, "graph.version: must be a string"],
  ])("names the first wrong place: %j", (graph, message) => {
    expect(says(() => graphShape(graph))).toBe(message);
  });

  it("a graph with the right shape never makes compile throw, whatever is in it (3,000 mutated graphs)", () => {
    const rand = seeded(20261207);
    const types = testNodeTypes();
    let shaped = 0;
    for (let i = 0; i < 3000; i++) {
      const g = mutated(rand, good);
      try {
        graphShape(g);
      } catch (e) {
        expect(e).toBeInstanceOf(EngineError);
        continue;
      }
      shaped++;
      const plan = compile(g as Graph, types); // a bad graph is plan.error, never a throw
      expect(plan.error === undefined || typeof plan.error === "string").toBe(true);
    }
    expect(shaped).toBeGreaterThan(300);
  });

  it("never throws anything but `invalid` on any JSON at all (3,000 random values)", () => {
    const rand = seeded(7);
    for (let i = 0; i < 3000; i++) {
      const v = randomJson(rand, 4);
      for (const check of [() => graphShape(v), () => startRequest(v), () => signalRequest(v), () => startRequest({ scope: "s", graph: v })]) {
        try {
          check();
        } catch (e) {
          expect(e).toBeInstanceOf(EngineError);
        }
      }
    }
  });
});

describe("bodies", () => {
  it("a start keeps only what a start takes, and names what is wrong", () => {
    expect(startRequest({ scope: "s", graph: good, input: { a: 1 }, workflow: "w", startKey: "k", actor: { u: 1 }, junk: 1, trace: { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" } })).toEqual({
      scope: "s", graph: good, input: { a: 1 }, workflow: "w", startKey: "k", actor: { u: 1 }, trace: { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" },
    });
    expect(startRequest({ graph: good }, "local").scope).toBe("local");
    expect(says(() => startRequest({ graph: good }))).toBe("scope: is required");
    expect(says(() => startRequest({ scope: "", graph: good }))).toBe("scope: must be a string, and not empty");
    expect(says(() => startRequest({ scope: "s".repeat(257), graph: good }))).toBe("scope: must be at most 256 characters");
    expect(says(() => startRequest({ scope: "s" }))).toBe("graph: is required");
    expect(says(() => startRequest({ scope: "s", graph: good, workflow: {} }))).toBe("workflow: must be a string, and not empty");
    expect(says(() => startRequest({ scope: "s", graph: good, startKey: 5 }))).toBe("startKey: must be a string, and not empty");
    expect(says(() => startRequest({ scope: "s", graph: good, trace: 7 }))).toBe("trace: must be an object with a traceparent");
    expect(says(() => startRequest({ scope: "s", graph: good, trace: { traceparent: "nope" } }))).toMatch(/^trace\.traceparent: must be a W3C traceparent/);
    expect(says(() => startRequest("nope"))).toBe("body: must be a JSON object");
  });

  it("signal, cancel, retry and reset name their fields", () => {
    expect(signalBody({ name: "go", payload: { a: 1 }, junk: 1 })).toEqual({ name: "go", payload: { a: 1 } });
    expect(says(() => signalBody({}))).toBe("name: is required");
    expect(says(() => signalBody({ name: "go", id: 5 }))).toBe("id: must be a string, and not empty");
    expect(says(() => signalRequest({ name: "go" }))).toBe("id: is required");
    expect(cancelBody({})).toEqual({});
    expect(says(() => cancelBody({ reason: 5 }))).toBe("reason: must be a string");
    expect(says(() => cancelBody({ reason: "x".repeat(2001) }))).toBe("reason: must be at most 2000 characters");
    expect(says(() => retryBody({}))).toBe("step: is required");
    expect(says(() => retryBody({ step: [] }))).toBe("step: must be a string, and not empty");
    expect(says(() => resetBody({ node: "" }))).toBe("node: must be a string, and not empty");
    expect(resetBody({ node: "a", actor: "me" })).toEqual({ node: "a", actor: "me" });
  });

  it("a body's bytes: empty is {}, and not JSON, not an object or too deep is refused", () => {
    expect(parseBody(enc(""))).toEqual({});
    expect(parseBody(enc(" \n"))).toEqual({});
    expect(parseBody(enc({ a: 1 }))).toEqual({ a: 1 });
    expect(says(() => parseBody(enc("{nope")))).toBe("body: must be JSON");
    expect(says(() => parseBody(enc("[1]")))).toBe("body: must be a JSON object");
    expect(says(() => parseBody(enc("null")))).toBe("body: must be a JSON object");
    expect(says(() => parseBody(new Uint8Array([0xff, 0xfe, 0x00])))).toBe("body: must be JSON");
    const deep = (n: number) => `{"a":${"[".repeat(n)}${"]".repeat(n)}}`;
    expect(() => parseBody(enc(deep(JSON_DEPTH_MAX - 2)))).not.toThrow();
    expect(says(() => parseBody(enc(deep(JSON_DEPTH_MAX + 5))))).toBe(`body: nests deeper than ${JSON_DEPTH_MAX} levels`);
    // Far past what a parser's own stack takes: still a refusal, not a crash.
    expect(says(() => parseBody(enc(deep(200_000))))).toMatch(/^body: /);
    expect(deeperThan([[[1]]], 2)).toBe(true);
    expect(deeperThan([[[1]]], 3)).toBe(false);
  });

  it("a trace header that is malformed is ignored; a good one is kept", () => {
    expect(traceContext("garbage", undefined)).toBeUndefined();
    expect(traceContext(undefined, "a=b")).toBeUndefined();
    expect(traceContext(" 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01 ", "a=b")).toEqual({ traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01", tracestate: "a=b" });
  });
});

describe("numbers and paths", () => {
  it("a whole number, at least its least; anything else names the field", () => {
    expect(wholeNumber(null, "after")).toBeUndefined();
    expect(wholeNumber("", "after")).toBeUndefined();
    expect(wholeNumber("12", "after")).toBe(12);
    for (const bad of ["0.5", "1e9", "abc", "Infinity", "0x10", "99999999999999999999", "1 2"]) expect(says(() => wholeNumber(bad, "limit"))).toBe("limit: must be a whole number");
    expect(says(() => wholeNumber("-5", "after"))).toBe("after: must be at least 0");
    expect(says(() => wholeNumber("0", "limit", 1))).toBe("limit: must be at least 1");
  });

  it("a path's parts, decoded; a bad escape is refused", () => {
    expect(pathParts("/runs/run%5FA//events")).toEqual(["runs", "run_A", "events"]);
    expect(says(() => pathParts("/runs/%E0%A4%A"))).toBe("path: has a bad percent-escape");
  });
});

describe("errors as answers", () => {
  it("each kind of error has its status and code; anything else is a 500", () => {
    expect(errorAnswer(new EngineError("invalid", "x"))).toEqual({ status: 400, code: "invalid", message: "x" });
    expect(errorAnswer(new EngineError("not_found", "x"))).toEqual({ status: 404, code: "not_found", message: "x" });
    expect(errorAnswer(new EngineError("conflict", "x"))).toEqual({ status: 409, code: "conflict", message: "x" });
    expect(errorAnswer(new ConflictError("run_A", 1, 2)).status).toBe(409);
    expect(errorAnswer(new TooLargeError(64 * 1024))).toEqual({ status: 413, code: "too_large", message: "the body is over 64 KB" });
    expect(errorAnswer(new TooLargeError(10 * 1024 * 1024)).message).toBe("the body is over 10 MB");
    expect(errorAnswer(new TooManyWatchersError("run_A"))).toMatchObject({ status: 429, code: "too_many_watchers" });
    // As it arrives over the Worker's RPC: a plain Error with the name and the code.
    expect(errorAnswer(Object.assign(new Error("no run"), { name: "EngineError", code: "not_found" })).status).toBe(404);
    expect(errorAnswer(Object.assign(new Error("nope"), { status: 403, code: "forbidden" }))).toEqual({ status: 403, code: "forbidden", message: "nope" });
    expect(errorAnswer(new TypeError("x is not a function"))).toMatchObject({ status: 500, code: "internal" });
    expect(errorAnswer(Object.assign(new Error("teapot"), { status: 599 })).status).toBe(500);
    expect(errorAnswer("a string").status).toBe(500);
    expect(errorAnswer(undefined).status).toBe(500);
  });
});
