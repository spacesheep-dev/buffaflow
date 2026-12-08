// RunView: a For each step says how many items it has, the ones that haven't started too.
import { describe, expect, it } from "vitest";
import { createEngine, createMemoryBackend, runViewFromProto, runViewToProto, testNodeTypes, type FakeClock, type Graph, type StepRequest, type StepResult } from "../src/index.ts";

const wire = (from: string, port: string, to: string) => ({ from: { node: from, port }, to: { node: to, port: "run" } });
/** ev -> each (12 items, 3 at a time) -> a (parks on "go") ; ev's other branch is never reached: later (a For each that doesn't run) */
const graph = {
  version: "1",
  nodes: [
    { id: "ev", type: "test.event" },
    { id: "each", type: "flow.for_each", values: { items: Array.from({ length: 12 }, (_, i) => `item ${i}`), concurrency: 3 } },
    { id: "a", type: "test.action" },
    { id: "later", type: "flow.for_each", values: { items: [1, 2] } },
    { id: "b", type: "test.action" },
  ],
  wires: [wire("ev", "then", "each"), wire("each", "each", "a"), wire("each", "done", "later"), wire("later", "each", "b")],
} as Graph;

function setup(b = createMemoryBackend({})) {
  // Each step parks on "go" the first time it's called, and is done when called again with the signal.
  const runStep = async (req: StepRequest): Promise<StepResult> => (req.resume ? { done: {} } : { wait: { on: "event", match: { name: "go", where: { step: req.step } }, timeout: "1h" } });
  const host = { nodeType: testNodeTypes(), cancelJob: async () => {}, runStep };
  return { b, engine: createEngine({ store: b.store, timer: b.timer, lock: b.lock, clock: b.clock as FakeClock, host, ids: b.ids }) };
}

describe("StepView.items", () => {
  it("a 12-item For each with 3 items started says 12, then and as more start; its iterations and other steps say nothing", async () => {
    const { b, engine } = setup();
    const { run } = await engine.start({ scope: "s", graph });
    await engine.settled();
    const view = (await engine.getRun(run))!;
    const started = view.steps.filter((s) => s.node === "each" && s.step !== "each").map((s) => s.step);
    expect(started).toEqual(["each[0]", "each[1]", "each[2]"]);
    expect(view.steps.find((s) => s.step === "each")).toMatchObject({ status: "running", items: 12 });
    expect(view.steps.filter((s) => s.items !== undefined).map((s) => s.step)).toEqual(["each"]);
    // A For each that hasn't run has no items yet: its list isn't known until it starts.
    expect(view.steps.find((s) => s.step === "later")).toEqual({ step: "later", node: "later", status: "not_run", attempts: 0 });
    // Over the wire and back.
    expect(runViewFromProto(runViewToProto(view)).steps.find((s) => s.step === "each")!.items).toBe(12);

    // Another engine over the same journal (nothing in memory): counted from the step's recorded input.
    const cold = setup(b).engine;
    expect((await cold.getRun(run))!.steps.find((s) => s.step === "each")!.items).toBe(12);

    // Two items finish, two more start: still 12 of them.
    const steps = (await engine.getRun(run))!.steps.filter((s) => s.status === "waiting").map((s) => s.step);
    for (const [i, step] of steps.slice(0, 2).entries()) await engine.signal(run, { id: `go-${i}`, name: "go", payload: { step } });
    await engine.settled();
    const later = (await engine.getRun(run))!;
    expect(later.steps.filter((s) => s.node === "each" && s.step !== "each")).toHaveLength(5);
    expect(later.steps.find((s) => s.step === "each")!.items).toBe(12);
  });

  it("a For each whose items aren't a list fails and says no count; an empty one says 0", async () => {
    const { engine } = setup();
    const bad = { ...graph, nodes: graph.nodes.map((n) => (n.id === "each" ? { ...n, values: { items: "nope" } } : n)) } as Graph;
    const a = await engine.start({ scope: "s", graph: bad });
    const none = { ...graph, nodes: graph.nodes.map((n) => (n.id === "each" ? { ...n, values: { items: [] } } : n)) } as Graph;
    const z = await engine.start({ scope: "s", graph: none });
    await engine.settled();
    const failed = (await engine.getRun(a.run))!.steps.find((s) => s.step === "each")!;
    expect([failed.status, failed.items]).toEqual(["failed", undefined]);
    expect((await engine.getRun(z.run))!.steps.find((s) => s.step === "each")).toMatchObject({ status: "done", items: 0 });
  });
});
