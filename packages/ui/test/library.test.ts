// The library's logic: routes, the start form's fields, Waiting on you's order and answers, and paging a run's events.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JournalEntry, NodeTypeInfo, RunView, StepView } from "@graph-engine/core";
import { Client, MAX_EVENTS } from "../src/api.ts";
import { layout, nodeStates } from "../src/canvas.tsx";
import { parseRoute } from "../src/shell.tsx";
import { choicesFor, waitingSteps } from "../src/waiting.tsx";
import { startFields } from "../src/workflows.tsx";
import { nodeTypes, workflows } from "../mock/library.ts";

describe("parseRoute", () => {
  it("reads each section", () => {
    expect(parseRoute("")).toEqual({ page: "runs" });
    expect(parseRoute("#/runs/run_1")).toEqual({ page: "runs", run: "run_1" });
    expect(parseRoute("#/runs?workflow=release")).toEqual({ page: "runs", workflow: "release" });
    expect(parseRoute("#/workflows")).toEqual({ page: "workflows" });
    expect(parseRoute("#/workflows/Release%20notes")).toEqual({ page: "workflow", id: "Release notes", start: false });
    expect(parseRoute("#/workflows/release/start")).toEqual({ page: "workflow", id: "release", start: true });
    expect(parseRoute("#/waiting")).toEqual({ page: "waiting" });
    expect(parseRoute("#/node-types")).toEqual({ page: "node-types" });
    expect(parseRoute("#/settings")).toEqual({ page: "settings" });
    expect(parseRoute("#/nonsense")).toEqual({ page: "runs" });
  });
});

describe("startFields", () => {
  const wf = workflows(0).find((w) => w.id === "Release notes")!;
  it("are the event node's data outputs, typed", () => {
    const { event, fields } = startFields({ id: wf.id, graph: wf.graph, updatedAt: 0 }, nodeTypes);
    expect(event?.id).toBe("pr_merged");
    expect(fields!.map((f) => [f.port.name, f.kind])).toEqual([
      ["pr", "json"],
      ["repo", "text"],
      ["dry_run", "bool"],
      ["limit", "number"],
    ]);
  });
  it("are unknown when the host doesn't describe the event", () => {
    expect(startFields({ id: wf.id, graph: wf.graph, updatedAt: 0 }, [])).toEqual({});
  });
});

const step = (s: Partial<StepView>): StepView => ({ step: "s", node: "s", status: "waiting", attempts: 1, ...s });
const view = (run: string, steps: StepView[], nodes: RunView["graph"]["nodes"] = []): RunView => ({
  index: { run, scope: "x", workflow: "w", graphVersion: "1", status: "waiting", startedAt: 0, updatedAt: 0, steps: steps.length },
  graph: { nodes, wires: [], version: "1" },
  input: null,
  steps,
  lastSeq: 1,
});

describe("Waiting on you", () => {
  it("puts asks first, then events and jobs, timers last, soonest deadline first in each", () => {
    const v = view("r", [
      step({ step: "t", waitingOn: { on: "time", until: 5 }, deadline: 5 }),
      step({ step: "j", waitingOn: { on: "job", timeout: "1h" }, deadline: 30 }),
      step({ step: "e", waitingOn: { on: "event", timeout: "1h" }, deadline: 20 }),
      step({ step: "a2", waitingOn: { on: "answer", timeout: "2d" }, deadline: 90 }),
      step({ step: "a1", waitingOn: { on: "answer", timeout: "1d" }, deadline: 40 }),
      step({ step: "done", status: "done" }),
    ]);
    expect(waitingSteps([v]).map((w) => w.step.step)).toEqual(["a1", "a2", "e", "j", "t"]);
  });

  it("answers with the node's choices, as {choice}", () => {
    const v = view("r", [step({ step: "ask", node: "ask", waitingOn: { on: "answer", match: { name: "answer", where: { ask: "q1" } } } })], [
      { id: "ask", type: "ask", values: { choices: ["approve", { label: "Not yet", value: "later" }] } },
    ]);
    const [w] = waitingSteps([v]);
    expect(choicesFor(w!, nodeTypes)).toEqual([
      { label: "Approve", payload: { ask: "q1", choice: "approve" } },
      { label: "Not yet", payload: { ask: "q1", choice: "later" } },
    ]);
  });

  it("without choices, the type's extra execution outputs stand in for them", () => {
    const v = view("r", [step({ step: "ask", node: "ask", waitingOn: { on: "answer", match: { name: "answer" } } })], [{ id: "ask", type: "ask" }]);
    expect(choicesFor(waitingSteps([v])[0]!, nodeTypes).map((c) => c.payload)).toEqual([{ choice: "yes" }, { choice: "no" }]);
  });

  it("an unknown outcome is retry, skip or fail, as {decision}", () => {
    const v = view("r", [step({ step: "send", node: "send", waitingOn: { on: "answer", match: { name: "answer", where: { step: "send", kind: "unknown_outcome" } } } })]);
    expect(choicesFor(waitingSteps([v])[0]!, []).map((c) => c.payload)).toEqual([
      { step: "send", kind: "unknown_outcome", decision: "retry" },
      { step: "send", kind: "unknown_outcome", decision: "skip" },
      { step: "send", kind: "unknown_outcome", decision: "fail" },
    ]);
  });

  it("events, jobs and timers have no buttons: the JSON form sends them", () => {
    const v = view("r", [step({ waitingOn: { on: "event", match: { name: "x" } } })]);
    expect(choicesFor(waitingSteps([v])[0]!, nodeTypes)).toEqual([]);
  });
});

describe("the graph", () => {
  it("lays every wire left to right when nodes have no positions", () => {
    const wf = workflows(0).find((w) => w.id === "Release notes")!;
    const lay = layout(wf.graph, nodeTypes);
    for (const w of wf.graph.wires) expect(lay.boxes.get(w.from.node)!.x).toBeLessThan(lay.boxes.get(w.to.node)!.x);
  });
  it("keeps saved positions", () => {
    const lay = layout({ nodes: [{ id: "a", type: "x", at: { x: 100, y: 50 } }, { id: "b", type: "x", at: { x: 400, y: 50 } }], wires: [], version: "1" }, []);
    expect(lay.boxes.get("b")!.x - lay.boxes.get("a")!.x).toBe(300);
  });
  it("gives a node the worst state of its steps", () => {
    expect(nodeStates([step({ node: "s", status: "done" }), step({ node: "s", status: "failed" }), step({ node: "t", status: "done" })])).toEqual({ s: "failed", t: "done" });
  });
});

describe("a run's events", () => {
  afterEach(() => vi.unstubAllGlobals());
  const entries = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ seq: from + i, at: 0, type: "step_started" }) as unknown as JournalEntry);
  const serve = (pages: (after: number) => JournalEntry[]) => {
    const asked: number[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      const u = new URL(url);
      if (u.pathname.endsWith("/events")) {
        const after = Number(u.searchParams.get("after"));
        asked.push(after);
        return new Response(JSON.stringify({ events: pages(after) }));
      }
      return new Response(JSON.stringify(view("r", [])));
    });
    return asked;
  };

  it("pages until a page is empty, not until a short one", async () => {
    // a Worker page stops at about 4 MB: 1,200 entries here, then 700, then nothing
    const asked = serve((after) => (after === 0 ? entries(1, 1200) : after === 1200 ? entries(1201, 700) : []));
    const d = await new Client("http://e").getRun("r");
    expect(d.events.length).toBe(1900);
    expect(asked).toEqual([0, 1200, 1900]);
    expect(d.truncated).toBeUndefined();
  });

  it("stops at MAX_EVENTS and says the run was cut short", async () => {
    serve((after) => entries(after + 1, 5000));
    const d = await new Client("http://e").getRun("r");
    expect(d.events.length).toBe(MAX_EVENTS);
    expect(d.truncated).toBe(true);
  });
});

// the node types the mock serves include core's flow types, so the catalogue shows them
it("the mock's catalogue has the flow types", () => {
  expect((nodeTypes as NodeTypeInfo[]).filter((t) => t.kind === "flow").length).toBeGreaterThanOrEqual(6);
});
