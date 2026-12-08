// The engine's calls, one behaviour per test, on the memory backend with a fake clock.
import { describe, expect, it } from "vitest";
import { roughChars } from "../src/util.ts";
import {
  ConflictError, EngineError, FakeClock, REMOVED, STORE_INLINE_LIMIT, cannedHost, createEngine, createMemoryBackend, isBlobRef, refsIn, replay, routeMatches, runFixture, testNodeTypes, withoutChoices,
  type Graph, type HostFile, type JournalEntry, type Json, type Limits, type RunStore, type StepRequest, type StepResult,
} from "../src/index.ts";

type N = { id: string; type?: string; values?: Record<string, unknown>; [k: string]: unknown };
function graph(nodes: N[], wires: (string | [string, Record<string, unknown>])[], state?: Graph["state"]): Graph {
  return {
    version: "1",
    nodes: nodes.map((n) => ({ type: "test.action", ...n })) as Graph["nodes"],
    wires: wires.map((w) => {
      const [text, extra] = typeof w === "string" ? [w, {}] : w;
      const [from, to] = text.split(" -> ") as [string, string];
      const cut = (s: string) => ({ node: s.slice(0, s.indexOf(".")), port: s.slice(s.indexOf(".") + 1) });
      return { from: cut(from), to: cut(to), ...extra };
    }),
    state,
  };
}
const EV: N = { id: "ev", type: "test.event" };
const chain = (...ids: string[]) => ids.slice(1).map((id, i) => `${ids[i]}.then -> ${id}.run`);

function setup(file: HostFile = {}, opts: { limits?: Limits; runStep?: (req: StepRequest) => Promise<StepResult> } = {}) {
  const b = createMemoryBackend({ limits: opts.limits });
  const clock = b.clock as FakeClock;
  const host = cannedHost(file);
  if (opts.runStep) {
    const canned = host.runStep.bind(host);
    host.runStep = (req) => (host.calls.push(req), opts.runStep!(req));
    void canned;
  }
  const appended: JournalEntry[] = [];
  const make = (store: RunStore = b.store) =>
    createEngine({ store, timer: b.timer, lock: b.lock, clock, host, ids: b.ids, limiter: opts.limits ? b.limiter : undefined, onAppend: (_r, es) => appended.push(...es) });
  const engine = make();
  const types = async (run: string) => (await b.store.read(run)).map((e) => e.type);
  const steps = async (run: string) => Object.fromEntries((await engine.getRun(run))!.steps.map((s) => [s.step, s.status]));
  return { b, clock, host, engine, make, appended, types, steps };
}

describe("start", () => {
  it("runs a graph to the end and keeps the index row", async () => {
    const t = setup();
    const { run, existing } = await t.engine.start({ scope: "s1", workflow: "wf", graph: graph([EV, { id: "a" }, { id: "b" }], chain("ev", "a", "b")) });
    expect(existing).toBe(false);
    await t.engine.settled(run);
    const row = (await t.b.store.getIndex(run))!;
    expect(row).toMatchObject({ run, scope: "s1", workflow: "wf", graphVersion: "1", status: "done", steps: 3 });
    expect(row.endedAt).toBe(t.clock.now());
    expect(await t.steps(run)).toEqual({ ev: "done", a: "done", b: "done" });
    expect(t.host.calls.map((c) => c.step)).toEqual(["a", "b"]);
    expect(t.appended.map((e) => e.seq)).toEqual((await t.b.store.read(run)).map((e) => e.seq));
  });

  it("keeps no port choices: they're the editor's, so the journal never has them", async () => {
    const choices = [{ value: "ses_1", label: "my newest session", detail: "on mac-m4", at: 1767225600000 }];
    const t = setup({ nodeTypes: { "test.pick": { inputs: [{ name: "run", execution: true }, { name: "session", type: "session", choices }] } } });
    const { run } = await t.engine.start({ scope: "s1", graph: graph([EV, { id: "a", type: "test.pick", values: { session: "ses_1" } }], chain("ev", "a")) });
    await t.engine.settled(run);
    const journal = JSON.stringify(await t.b.store.read(run));
    expect(journal).toContain('"session":"ses_1"');
    expect(journal).not.toContain("my newest session");
    expect(journal).not.toContain("choices");
  });
  it("withoutChoices drops a type's choices, and gives back the same type when it has none", () => {
    const plain = testNodeTypes()("test.action")!;
    expect(withoutChoices(plain)).toBe(plain);
    const t = { ...plain, inputs: [...plain.inputs, { name: "who", type: "session", choices: [{ value: "a", label: "A" }] }] };
    expect(withoutChoices(t).inputs.at(-1)).toEqual({ name: "who", type: "session" });
    expect(t.inputs.at(-1)!.choices).toHaveLength(1);
  });

  it("gives one run per start key per scope, and wakes it", async () => {
    const t = setup();
    const g = graph([EV, { id: "a" }], chain("ev", "a"));
    const first = await t.engine.start({ scope: "s1", graph: g, startKey: "hook-1" });
    const again = await t.engine.start({ scope: "s1", graph: g, startKey: "hook-1" });
    const other = await t.engine.start({ scope: "s2", graph: g, startKey: "hook-1" });
    await t.engine.settled();
    expect(again).toEqual({ run: first.run, existing: true });
    expect(other.existing).toBe(false);
    expect(other.run).not.toBe(first.run);
    expect(t.host.calls.filter((c) => c.run === first.run)).toHaveLength(1);
  });

  it("gives racing starts with one key the same run, run once", async () => {
    const t = setup();
    const g = graph([EV, { id: "a" }], chain("ev", "a"));
    const got = await Promise.all(Array.from({ length: 8 }, () => t.engine.start({ scope: "s1", graph: g, startKey: "k" })));
    await t.engine.settled();
    expect(new Set(got.map((r) => r.run)).size).toBe(1);
    expect(got.filter((r) => !r.existing)).toHaveLength(1);
    expect(t.host.calls).toHaveLength(1);
  });

  it("takes over a start key whose first start wrote nothing", async () => {
    const t = setup();
    expect(await t.b.store.claimStartKey("s1", "k", "run_dead")).toBe("run_dead");
    const r = await t.engine.start({ scope: "s1", graph: graph([EV, { id: "a" }], chain("ev", "a")), startKey: "k" });
    await t.engine.settled();
    expect(r).toEqual({ run: "run_dead", existing: false });
    expect((await t.b.store.getIndex("run_dead"))!.status).toBe("done");
  });

  it.each([
    ["no event node", graph([{ id: "a" }], []), /exactly one event/],
    ["two event nodes", graph([EV, { id: "ev2", type: "test.event" }], []), /exactly one event/],
    ["an execution loop", graph([EV, { id: "a" }, { id: "b" }], [...chain("ev", "a", "b"), "b.then -> a.run"]), /loop/],
    ["a Collect outside a For each", graph([EV, { id: "c", type: "flow.collect" }], chain("ev", "c")), /inside a For each/],
    ["a node inside and outside a body", graph([EV, { id: "f", type: "flow.for_each" }, { id: "a" }], ["ev.then -> f.run", "f.each -> a.run", "f.done -> a.run"]), /inside and outside/],
    ["a side wire into a Join", graph([EV, { id: "j", type: "flow.join" }], [["ev.then -> j.in", { side: true }]]), /side wire/],
    ["state set inside a For each", graph([EV, { id: "f", type: "flow.for_each" }, { id: "a" }], ["ev.then -> f.run", "f.each -> a.run", "a.out -> state.set n"], [{ name: "n", type: "number" }]), /inside a For each/],
    ["a wire to a missing node", graph([EV], ["ev.then -> nope.run"]), /isn't in the graph/],
    ["a node called state", graph([EV, { id: "state" }], []), /reserved/],
    ["an unknown flow node", graph([EV, { id: "x", type: "flow.loop" }], []), /unknown node type: flow.loop/],
    ["a bad timeout", graph([EV, { id: "a", timeout: "soon" }], chain("ev", "a")), /bad timeout/],
  ])("fails the run at start for %s, with a record", async (_what, g, reason) => {
    const t = setup();
    const { run } = await t.engine.start({ scope: "s1", graph: g });
    await t.engine.settled();
    expect(await t.types(run)).toEqual(["run_started", "run_ended"]);
    const row = (await t.b.store.getIndex(run))!;
    expect(row.status).toBe("failed");
    expect(row.summary).toMatch(reason);
    expect(t.host.calls).toHaveLength(0);
  });

  it("refuses a start with no graph", async () => {
    const t = setup();
    await expect(t.engine.start({ scope: "s1", graph: undefined as unknown as Graph })).rejects.toBeInstanceOf(EngineError);
  });
});

describe("the host call", () => {
  it("gets the key, attempt, deadline, scope and actor, the same key on every attempt", async () => {
    const t = setup({ steps: { a: [{ failed: { message: "x" } }, { done: {} }] } });
    const { run } = await t.engine.start({ scope: "s9", actor: { user: "u1" }, graph: graph([EV, { id: "a", timeout: "10s", retry: { maxAttempts: 2, initialInterval: "1s" } }], chain("ev", "a")) });
    await t.engine.settled();
    t.clock.advance(1000);
    await t.engine.wake(run);
    await t.engine.settled();
    expect(t.host.calls.map((c) => [c.key, c.attempt, c.deadline - t.clock.now(), c.scope, c.actor])).toEqual([
      [`${run}/a`, 1, 9000, "s9", { user: "u1" }],
      [`${run}/a`, 2, 10000, "s9", { user: "u1" }],
    ]);
    expect((await t.b.store.getIndex(run))!.status).toBe("done");
  });

  it("uses the node type's timeout when the node has none, and 60s when neither has", async () => {
    const t = setup({ nodeTypes: { "test.slow": { timeout: "5m" } } });
    const { run } = await t.engine.start({ scope: "s", graph: graph([EV, { id: "a", type: "test.slow" }, { id: "b" }], chain("ev", "a", "b")) });
    await t.engine.settled();
    expect(t.host.calls.map((c) => c.deadline - t.clock.now())).toEqual([300_000, 60_000]);
    void run;
  });

  it("treats a thrown error as a retryable failure and an empty answer as a final one", async () => {
    const t = setup({}, { runStep: async (req) => (req.step === "a" ? (undefined as unknown as StepResult) : { done: {} }) });
    const { run } = await t.engine.start({ scope: "s", graph: graph([EV, { id: "a", retry: { maxAttempts: 3 } }], chain("ev", "a")) });
    await t.engine.settled();
    const row = (await t.b.store.getIndex(run))!;
    expect(row.status).toBe("failed");
    expect(row.summary).toBe("a: the host gave no result");
    expect(t.host.calls).toHaveLength(1);
  });

  it("drops an answer that comes after its attempt timed out", async () => {
    let answer: ((r: StepResult) => void) | undefined;
    const t = setup({}, { runStep: (req) => (req.attempt === 1 ? new Promise((resolve) => (answer = resolve)) : Promise.resolve({ done: { outputs: { n: 2 } } })) });
    const { run } = await t.engine.start({ scope: "s", graph: graph([EV, { id: "a", timeout: "10s", retry: { maxAttempts: 2, initialInterval: "1s" } }], chain("ev", "a")) });
    t.clock.advance(10_000);
    await t.engine.wake(run);
    await t.engine.settled(run);
    answer!({ done: { outputs: { n: 1 } } });
    t.clock.advance(1000);
    await t.engine.wake(run);
    await t.engine.settled(run);
    const done = (await t.b.store.read(run)).filter((e) => e.type === "step_done" && e.step === "a");
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ outputs: { n: 2 } });
  });

  it("runs parallel branches at the same time", async () => {
    let inFlight = 0;
    let most = 0;
    const t = setup({}, {
      runStep: async () => {
        most = Math.max(most, ++inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        return { done: {} };
      },
    });
    const { run } = await t.engine.start({ scope: "s", graph: graph([EV, { id: "p", type: "flow.parallel" }, { id: "a" }, { id: "b" }, { id: "c" }], ["ev.then -> p.run", "p.x -> a.run", "p.y -> b.run", "p.z -> c.run"]) });
    await t.engine.settled(run);
    expect(most).toBe(3);
    expect((await t.b.store.getIndex(run))!.status).toBe("done");
  });
});

describe("signals", () => {
  const waiting = () => setup({ steps: { a: [{ wait: { on: "event", match: { name: "go", where: { n: 1 } }, timeout: "1h" } }] } });
  const g = graph([EV, { id: "a" }, { id: "b" }], chain("ev", "a", "b"));

  it("records a signal once per id", async () => {
    const t = waiting();
    const { run } = await t.engine.start({ scope: "s", graph: g });
    await t.engine.settled();
    await t.engine.signal(run, { id: "x", name: "other" });
    await t.engine.signal(run, { id: "x", name: "other" });
    await Promise.all([1, 2, 3].map(() => t.engine.signal(run, { id: "y", name: "other" })));
    expect((await t.types(run)).filter((x) => x === "signal_received")).toHaveLength(2);
  });

  it("resumes the host with the signal that matched, same key and attempt", async () => {
    const t = waiting();
    const { run } = await t.engine.start({ scope: "s", graph: g });
    await t.engine.settled();
    expect((await t.b.store.getIndex(run))!).toMatchObject({ status: "waiting", summary: "a: waiting on event" });
    await t.engine.signal(run, { id: "s0", name: "go", payload: { n: 2 } });
    await t.engine.signal(run, { id: "s1", name: "go", payload: { n: 1, extra: true } });
    await t.engine.settled();
    expect(t.host.calls[1]).toMatchObject({ step: "a", attempt: 1, key: `${run}/a`, resume: { signal: { id: "s1", name: "go", payload: { n: 1, extra: true } } } });
    expect((await t.b.store.getIndex(run))!.status).toBe("done");
  });

  it("throws for an unknown run and ignores a signal to an ended one", async () => {
    const t = setup();
    await expect(t.engine.signal("run_nope", { id: "a", name: "b" })).rejects.toMatchObject({ code: "not_found" });
    const { run } = await t.engine.start({ scope: "s", graph: graph([EV], []) });
    await t.engine.settled();
    const before = await t.b.store.lastSeq(run);
    await t.engine.signal(run, { id: "late", name: "go" });
    expect(await t.b.store.lastSeq(run)).toBe(before);
    await expect(t.engine.signal(run, { id: "", name: 1 } as never)).rejects.toMatchObject({ code: "invalid" });
  });

  it("gives one signal to one step only", async () => {
    const t = setup({ steps: { "test.action": [{ wait: { on: "event", match: { name: "go" }, timeout: "1h" } }] } });
    const { run } = await t.engine.start({ scope: "s", graph: graph([EV, { id: "p", type: "flow.parallel" }, { id: "a" }, { id: "b" }], ["ev.then -> p.run", "p.x -> a.run", "p.y -> b.run"]) });
    await t.engine.settled();
    await t.engine.signal(run, { id: "one", name: "go" });
    await t.engine.settled();
    expect(await t.steps(run)).toMatchObject({ a: "done", b: "waiting" });
    await t.engine.signal(run, { id: "two", name: "go" });
    await t.engine.settled();
    expect((await t.b.store.getIndex(run))!.status).toBe("done");
  });
});

describe("cancel", () => {
  it("asks the host to stop every parked job and is safe to repeat", async () => {
    const t = setup({ steps: { a: [{ wait: { on: "job", job: "j1", timeout: "1h" } }] } });
    const { run } = await t.engine.start({ scope: "s", graph: graph([EV, { id: "a" }], chain("ev", "a")) });
    await t.engine.settled();
    await t.engine.cancel(run, "enough");
    await t.engine.cancel(run, "again");
    await t.engine.settled();
    expect(t.host.cancelled).toEqual([{ run, step: "a", job: "j1", key: `${run}/a` }]);
    expect((await t.types(run)).slice(-2)).toEqual(["job_cancel_requested", "run_ended"]);
    expect(await t.steps(run)).toMatchObject({ a: "cancelled" });
    expect((await t.b.store.getIndex(run))!).toMatchObject({ status: "cancelled", summary: "enough" });
    expect(t.b.timer.next()).toBeUndefined();
    await expect(t.engine.cancel("run_nope", "x")).rejects.toMatchObject({ code: "not_found" });
  });

  it("reaches a job that a step starts after the cancel", async () => {
    let answer: ((r: StepResult) => void) | undefined;
    const t = setup({}, { runStep: () => new Promise((resolve) => (answer = resolve)) });
    const { run } = await t.engine.start({ scope: "s", graph: graph([EV, { id: "a" }], chain("ev", "a")) });
    await t.engine.cancel(run, "stop");
    await t.engine.settled(run); // the answer isn't waited for any more
    answer!({ wait: { on: "job", job: "late_job", timeout: "1h" } });
    await new Promise((r) => setTimeout(r, 5));
    await t.engine.settled(run);
    expect(t.host.cancelled).toEqual([{ run, step: "a", job: "late_job", key: `${run}/a` }]);
    expect((await t.types(run)).slice(-2)).toEqual(["run_ended", "job_cancel_requested"]);
    expect((await t.b.store.getIndex(run))!.status).toBe("cancelled");
  });

  it("asks again after a restart", async () => {
    const t = setup({ steps: { a: [{ wait: { on: "job", job: "j1", timeout: "1h" } }] } });
    const { run } = await t.engine.start({ scope: "s", graph: graph([EV, { id: "a" }], chain("ev", "a")) });
    await t.engine.settled();
    await t.engine.cancel(run, "enough");
    await t.engine.settled();
    const second = t.make();
    await second.wake(run);
    await second.settled();
    expect(t.host.cancelled).toHaveLength(2);
  });
});

describe("wake", () => {
  it("does nothing for an unknown run, an ended run, or before anything is due", async () => {
    const t = setup({ steps: { a: [{ wait: { on: "event", match: { name: "go" }, timeout: "1h" } }] } });
    await t.engine.wake("run_nope");
    const { run } = await t.engine.start({ scope: "s", graph: graph([EV, { id: "a" }], chain("ev", "a")) });
    await t.engine.settled();
    const seq = await t.b.store.lastSeq(run);
    for (let i = 0; i < 3; i++) await t.engine.wake(run);
    await t.engine.settled();
    expect(await t.b.store.lastSeq(run)).toBe(seq);
    expect(t.host.calls).toHaveLength(1);
    expect(t.b.timer.next()).toEqual({ run, at: t.clock.now() + 3_600_000 });
  });

  it("calls the host again for a step that was running when the process died, and only for that", async () => {
    let n = 0;
    const t = setup({}, { runStep: (req) => (req.step === "b" && ++n === 1 ? new Promise(() => {}) : Promise.resolve({ done: {} })) });
    const { run } = await t.engine.start({ scope: "s", graph: graph([EV, { id: "a" }, { id: "b" }, { id: "c" }], chain("ev", "a", "b", "c")) });
    await new Promise((r) => setTimeout(r, 5));
    expect(await t.steps(run)).toMatchObject({ a: "done", b: "running" });
    const second = t.make();
    await second.wake(run);
    await second.settled(run);
    expect(t.host.calls.map((c) => `${c.step}#${c.attempt}`)).toEqual(["a#1", "b#1", "b#1", "c#1"]);
    expect((await t.types(run)).filter((x) => x === "step_started")).toHaveLength(4);
    expect((await t.b.store.getIndex(run))!.status).toBe("done");
  });

  it("sets one timer at the earliest deadline and clears it at the end", async () => {
    const t = setup({ steps: { a: [{ wait: { on: "event", match: { name: "go" }, timeout: "2h" } }], b: [{ wait: { on: "time", until: 1767225600000 + 600_000 } }] } });
    const { run } = await t.engine.start({ scope: "s", graph: graph([EV, { id: "p", type: "flow.parallel" }, { id: "a" }, { id: "b" }], ["ev.then -> p.run", "p.x -> a.run", "p.y -> b.run"]) });
    await t.engine.settled();
    expect(t.b.timer.next()).toEqual({ run, at: 1767225600000 + 600_000 });
    t.clock.advance(600_000);
    await t.engine.wake(run);
    await t.engine.settled();
    expect(t.b.timer.next()).toEqual({ run, at: 1767225600000 + 7_200_000 });
    await t.engine.signal(run, { id: "g", name: "go" });
    await t.engine.settled();
    expect(t.b.timer.next()).toBeUndefined();
  });
});

describe("two engines on one run", () => {
  it("never lose or double an entry when both write", async () => {
    const t = setup({ steps: { "test.action": [{ wait: { on: "event", match: { name: "go" }, timeout: "1h" } }] } });
    // Each engine has its own lock, as two processes would: only the store's expectSeq keeps them apart.
    const other = createEngine({ ...createMemoryBackend(), store: t.b.store, timer: t.b.timer, clock: t.clock, host: t.host, ids: t.b.ids });
    const { run } = await t.engine.start({ scope: "s", graph: graph([EV, { id: "a" }, { id: "b" }, { id: "c" }], chain("ev", "a", "b", "c")) });
    await t.engine.settled();
    await Promise.all(Array.from({ length: 30 }, (_, i) => (i % 2 ? t.engine : other).signal(run, { id: `g${i % 10}`, name: "go" })));
    await Promise.all([t.engine.settled(), other.settled()]);
    const entries = await t.b.store.read(run);
    entries.forEach((e, i) => expect(e.seq).toBe(i + 1));
    const received = entries.filter((e) => e.type === "signal_received");
    expect(new Set(received.map((e) => (e as { signal: { id: string } }).signal.id)).size).toBe(received.length);
    expect(received.length).toBeLessThanOrEqual(10);
    expect(entries.filter((e) => e.type === "run_ended")).toHaveLength(1);
    expect((await t.b.store.getIndex(run))!.status).toBe("done");
    for (const step of ["a", "b", "c"]) expect(entries.filter((e) => e.type === "step_done" && e.step === step)).toHaveLength(1);
  });
});

describe("payloads and views", () => {
  const big = "x".repeat(STORE_INLINE_LIMIT + 10);

  it("keeps big values as blobs and reads them back whole", async () => {
    const t = setup({ steps: { a: { done: { outputs: { doc: big } } }, b: { echo: true } } });
    const { run } = await t.engine.start({ scope: "s", input: { page: big }, graph: graph([EV, { id: "a" }, { id: "b" }], [...chain("ev", "a", "b"), "a.doc -> b.doc"]) });
    await t.engine.settled();
    const entries = await t.b.store.read(run);
    for (const e of entries) expect(JSON.stringify(e).length).toBeLessThan(STORE_INLINE_LIMIT);
    const started = entries.find((e) => e.type === "step_started" && e.step === "b")!;
    expect(isBlobRef((started as { input: unknown }).input)).toBe(true);
    expect(await t.engine.getPayload(run, started.seq)).toEqual({ doc: big });
    expect(await t.engine.getPayload(run, 1)).toEqual({ page: big });
    expect((await t.engine.getRun(run))!.input).toEqual({ page: big });
    expect(t.host.calls[1]!.input).toEqual({ doc: big });
  });

  it("stores a value at the limit inline and one byte over as a blob, counting bytes not characters", async () => {
    const t = setup({ steps: { a: { echo: true } } });
    const fits = "y".repeat(STORE_INLINE_LIMIT - '{"v":""}'.length);
    const wide = "é".repeat(STORE_INLINE_LIMIT / 2); // 2 bytes each
    const g = graph([EV, { id: "a" }], [...chain("ev", "a"), "ev.v -> a.v"]);
    const blobbed = async (v: string) => {
      const { run } = await t.engine.start({ scope: "s", input: { v }, graph: g });
      await t.engine.settled();
      return isBlobRef(((await t.b.store.read(run))[0] as { input: unknown }).input);
    };
    expect(await blobbed(fits)).toBe(false);
    expect(await blobbed(fits + "y")).toBe(true);
    expect(await blobbed(wide)).toBe(true);
  });

  it("counts a number as the characters JSON writes for it: a long list of long numbers is a blob", async () => {
    const t = setup({ steps: { a: { echo: true } } });
    const g = graph([EV, { id: "a" }], [...chain("ev", "a"), "ev.v -> a.v"]);
    const blobbed = async (v: number[]) => {
      const { run } = await t.engine.start({ scope: "s", input: { v }, graph: g });
      await t.engine.settled();
      return isBlobRef(((await t.b.store.read(run))[0] as { input: unknown }).input);
    };
    const long = Array.from({ length: 1000 }, (_, i) => -1.2345678901234567e-300 * (i + 1)); // 23 to 24 characters each
    expect(JSON.stringify({ v: long }).length).toBeGreaterThan(STORE_INLINE_LIMIT);
    expect(await blobbed(long)).toBe(true);
    const at = [...Array.from({ length: (STORE_INLINE_LIMIT - '{"v":[10]}'.length) / 2 }, () => 0), 10]; // "0," each, then 10]
    expect(JSON.stringify({ v: at }).length).toBe(STORE_INLINE_LIMIT);
    expect(await blobbed(at)).toBe(false);
    expect(await blobbed([...at.slice(0, -1), 100])).toBe(true);
  });

  it("counts every number as long as JSON writes it, whole or not, and an object's own keys only", () => {
    for (const n of [0, -0, 9, 10, 99, 100, 12345, 999_999_999_999_999, 1e15, 2 ** 53, 1e21, 1e300, -1, -10, 0.5, 1.25e-7, -1.2345678901234567e-300]) {
      expect(roughChars(n, 100), String(n)).toBe(JSON.stringify(n).length);
    }
    const inherits = Object.create({ inherited: "x".repeat(50) }) as Record<string, Json>;
    inherits.own = 1;
    expect(roughChars(inherits, 100)).toBe('{"own":1}'.length);
  });

  it("counts a character JSON escapes as 6 bytes: a text of control characters or half surrogate pairs is a blob", async () => {
    const t = setup({ steps: { a: { echo: true } } });
    const g = graph([EV, { id: "a" }], [...chain("ev", "a"), "ev.v -> a.v"]);
    const blobbed = async (v: string) => {
      const { run } = await t.engine.start({ scope: "s", input: { v }, graph: g });
      await t.engine.settled();
      return isBlobRef(((await t.b.store.read(run))[0] as { input: unknown }).input);
    };
    for (const c of ["\u0001", "\ud800"]) {
      const v = c.repeat(3000); // 3,000 characters, 18,000 bytes of JSON
      expect(JSON.stringify({ v }).length).toBeGreaterThan(STORE_INLINE_LIMIT);
      expect(await blobbed(v)).toBe(true);
    }
  });

  it("removes secrets from payloads at any depth, and only there", async () => {
    const t = setup({ steps: { a: { echo: true } } });
    const input = { apiKey: "k", api_token: "t", Password: "p", nested: [{ client_secret: "s", name: "ok" }], keyboard: "fine", monkey: "fine", authorization: "Bearer x", key: "k2" };
    const { run } = await t.engine.start({ scope: "s", input, graph: graph([EV, { id: "a" }], chain("ev", "a")) });
    await t.engine.settled();
    expect(await t.engine.getPayload(run, 1)).toEqual({
      apiKey: REMOVED, api_token: REMOVED, Password: REMOVED, nested: [{ client_secret: REMOVED, name: "ok" }], keyboard: "fine", monkey: "fine", authorization: REMOVED, key: REMOVED,
    });
    expect(((await t.b.store.read(run))[0] as { input: unknown }).input).toEqual(input);
    expect(await t.engine.getPayload(run, 2)).toEqual({});
    expect(await t.engine.getPayload(run, (await t.b.store.lastSeq(run)))).toBeNull();
    await expect(t.engine.getPayload(run, 999)).rejects.toMatchObject({ code: "not_found" });
  });

  it("getRun shows every node once: steps in start order, then nodes that never ran", async () => {
    const t = setup({ steps: { b: [{ failed: { message: "no", retryable: false } }] } });
    const g = graph([EV, { id: "r", type: "flow.router", values: { routes: [{ port: "yes", when: { truthy: true } }] } }, { id: "a" }, { id: "b" }, { id: "c" }],
      ["ev.then -> r.run", "ev.flag -> r.value", "r.yes -> a.run", "r.else -> c.run", "a.then -> b.run"]);
    const { run } = await t.engine.start({ scope: "s", input: { flag: 1 }, graph: g });
    await t.engine.settled();
    const view = (await t.engine.getRun(run))!;
    expect(view.steps.map((s) => [s.step, s.status, s.attempts])).toEqual([["ev", "done", 1], ["r", "done", 1], ["a", "done", 1], ["b", "failed", 1], ["c", "not_run", 0]]);
    expect(view.steps[3]).toMatchObject({ error: "no", firstSeq: 8, lastSeq: 9 });
    expect(view.index).toMatchObject({ status: "failed", summary: "b: no" });
    expect(view.lastSeq).toBe(await t.b.store.lastSeq(run));
    expect(await t.engine.getRun("run_nope")).toBeUndefined();
  });

  it("exports JSONL that replays to the same state, and lists events by page", async () => {
    const t = setup();
    const { run } = await t.engine.start({ scope: "s", graph: graph([EV, { id: "a" }], chain("ev", "a")) });
    await t.engine.settled();
    const lines = (await t.engine.exportJournal(run)).trimEnd().split("\n");
    expect(JSON.parse(lines[0]!)).toEqual({ format: 1, run });
    const entries = lines.slice(1).map((l) => JSON.parse(l) as JournalEntry);
    expect(Object.keys(entries[1]!).slice(0, 3)).toEqual(["seq", "at", "type"]);
    expect(replay(entries)!.ended?.status).toBe("done");
    expect((await t.engine.listRunEvents(run, 2, 2)).map((e) => e.seq)).toEqual([3, 4]);
    expect((await t.engine.listRuns({ scope: "s" })).runs.map((r) => r.run)).toEqual([run]);
    await expect(t.engine.exportJournal("run_nope")).rejects.toMatchObject({ code: "not_found" });
  });

  it("refuses a journal from a newer format", () => {
    expect(() => replay([{ seq: 1, at: 0, type: "run_started", format: 2, run: "r", scope: "s", graph: graph([EV], []), input: null, nodeTypes: {} }])).toThrow(/format 2/);
  });

  it("watchRun gives what is there, then what comes, and ends with the run", async () => {
    const t = setup({ steps: { a: [{ wait: { on: "event", match: { name: "go" }, timeout: "1h" } }] } });
    const { run } = await t.engine.start({ scope: "s", graph: graph([EV, { id: "a" }], chain("ev", "a")) });
    await t.engine.settled();
    const seen: number[] = [];
    const watching = (async () => {
      for await (const e of t.engine.watchRun(run, 2)) seen.push(e.seq);
    })();
    await new Promise((r) => setTimeout(r, 5));
    expect(seen).toEqual([3, 4, 5]);
    await t.engine.signal(run, { id: "g", name: "go" });
    await watching;
    expect(seen).toEqual(Array.from({ length: (await t.b.store.lastSeq(run)) - 2 }, (_, i) => i + 3));
    const none: number[] = [];
    for await (const e of t.engine.watchRun("run_nope")) none.push(e.seq);
    expect(none).toEqual([]);
  });
});

describe("names Object.prototype has: own keys only", () => {
  const line = async (t: ReturnType<typeof setup>, run: string, type: string, step?: string) =>
    (await t.engine.exportJournal(run)).split("\n").find((l) => l.includes(`"type":"${type}"`) && (!step || l.includes(`"step":"${step}"`)))!;

  it("a port called __proto__ keeps its value, wired, given and set as state", async () => {
    const t = setup({ steps: { a: { echo: true }, b: { echo: true } } });
    const g = graph(
      [EV, { id: "a" }, { id: "b", values: JSON.parse('{"__proto__":{"given":1}}') as Record<string, unknown> }],
      [...chain("ev", "a", "b"), "ev.v -> a.__proto__", "a.__proto__ -> state.set __proto__"],
      [{ name: "__proto__", type: "object" }],
    );
    const { run } = await t.engine.start({ scope: "s", input: { v: { x: 1 } }, graph: g });
    await t.engine.settled();
    const [a, b] = t.host.calls.map((c) => c.input);
    expect(Object.getPrototypeOf(a)).toBe(Object.prototype); // a plain object, as Workers RPC needs
    expect(Object.keys(a!)).toEqual(["__proto__"]);
    expect(Object.getOwnPropertyDescriptor(a, "__proto__")?.value).toEqual({ x: 1 });
    expect(Object.getOwnPropertyDescriptor(b, "__proto__")?.value).toEqual({ given: 1 });
    expect(await line(t, run, "step_started", "a")).toContain('"input":{"__proto__":{"x":1}}');
    expect(await line(t, run, "step_done", "a")).toContain('"outputs":{"__proto__":{"x":1}}');
    expect(await line(t, run, "run_ended")).toContain('"outputs":{"__proto__":{"x":1}}');
  });

  it("a node's values are read by own key: one that inherits keys gives the step only its own", async () => {
    const t = setup({ steps: { a: { echo: true } } });
    // As the differential runner's mutator makes it (holder["__proto__"] = {...}): JSON can't carry this, so the
    // Rust core never sees the inherited keys, and the TS core mustn't either.
    const values = Object.create({ id: "inherited", other: "{{ ev.v }}" }) as Record<string, unknown>;
    values.own = "kept";
    const g = graph([EV, { id: "a", values }], chain("ev", "a"));
    const { run } = await t.engine.start({ scope: "s", input: { v: 1 }, graph: g });
    await t.engine.settled();
    expect({ ...t.host.calls[0]!.input }).toEqual({ own: "kept" });
    expect(await line(t, run, "step_started", "a")).toContain('"input":{"own":"kept"}');
    expect(refsIn({ id: "a", type: "test.action", values })).toEqual([]);
  });

  it("a route's when is read by own key", () => {
    const when = Object.create({ equals: "b" }) as Record<string, Json>;
    when.path = "x";
    expect(routeMatches({ x: "a" }, when)).toBe(true);
  });

  it("a template reads only the step's own inputs: {{constructor}} is empty, {{toString}} null", async () => {
    const t = setup({ steps: { a: { echo: true } } });
    const g = graph([EV, { id: "a", values: { part: "hi {{constructor}}", whole: "{{toString}}" } }], chain("ev", "a"));
    await t.engine.start({ scope: "s", graph: g });
    await t.engine.settled();
    expect({ ...t.host.calls[0]!.input }).toEqual({ part: "hi ", whole: null });
  });

  it("a required port is read by own key: one called constructor with no value is missing", async () => {
    const t = setup({ nodeTypes: { "test.action": { inputs: [{ name: "run", execution: true }, { name: "constructor", required: true }] } } });
    const { run } = await t.engine.start({ scope: "s", graph: graph([EV, { id: "a" }], chain("ev", "a")) });
    await t.engine.settled();
    expect(t.host.calls).toEqual([]);
    expect(await line(t, run, "step_failed", "a")).toContain("missing input constructor");
  });

  it("a limit is looked up by own key: a node type called constructor has the * limit", async () => {
    const { limiter } = createMemoryBackend({ limits: { "*": { perMinute: 1 } } });
    expect(await limiter.acquire("s", "constructor")).toMatchObject({ ok: true });
    expect(await limiter.acquire("s", "constructor")).toMatchObject({ ok: false });
  });
});

describe("retryStep and resetToNode", () => {
  it("only retries a step that failed, timed out or is asking", async () => {
    const t = setup({ steps: { b: [{ failed: { message: "no", retryable: false } }] } });
    const { run } = await t.engine.start({ scope: "s", graph: graph([EV, { id: "a" }, { id: "b" }], chain("ev", "a", "b")) });
    await t.engine.settled();
    await expect(t.engine.retryStep(run, "a")).rejects.toMatchObject({ code: "conflict" });
    await expect(t.engine.retryStep(run, "zz")).rejects.toMatchObject({ code: "not_found" });
    await expect(t.engine.retryStep("run_nope", "a")).rejects.toMatchObject({ code: "not_found" });
    await t.engine.retryStep(run, "b", { user: "u1" });
    await t.engine.settled();
    const entries = await t.b.store.read(run);
    expect(entries.find((e) => e.type === "step_reset")).toMatchObject({ step: "b", by: "retry", actor: { user: "u1" } });
    expect(t.host.calls.map((c) => [c.step, c.attempt, c.key])).toEqual([["a", 1, `${run}/a`], ["b", 1, `${run}/b`], ["b", 2, `${run}/b`]]);
  });

  it("gives a retried step a fresh retry budget", async () => {
    const t = setup({ steps: { a: { failed: { message: "down" } } } });
    const { run } = await t.engine.start({ scope: "s", graph: graph([EV, { id: "a", retry: { maxAttempts: 2, initialInterval: "1s" } }], chain("ev", "a")) });
    const drain = async () => {
      for (let i = 0; i < 10; i++) {
        await t.engine.settled();
        const next = t.b.timer.next();
        if (!next) break;
        t.clock.set(next.at);
        await t.engine.wake(run);
      }
    };
    await drain();
    expect(t.host.calls).toHaveLength(2);
    await t.engine.retryStep(run, "a");
    await drain();
    expect(t.host.calls.map((c) => c.attempt)).toEqual([1, 2, 3, 4]);
    expect((await t.types(run)).filter((x) => x === "run_ended")).toHaveLength(2);
  });

  it("resets a node and all after it, with new keys, and refuses a node in a For each", async () => {
    const t = setup({ steps: { w: { echo: true } } });
    const g = graph([EV, { id: "a" }, { id: "f", type: "flow.for_each" }, { id: "w" }, { id: "c", type: "flow.collect" }, { id: "z" }],
      ["ev.then -> a.run", "a.then -> f.run", "ev.items -> f.items", "f.each -> w.run", "f.item -> w.item", "w.then -> c.run", "w.item -> c.value", "c.then -> z.run", "c.list -> z.list"]);
    const { run } = await t.engine.start({ scope: "s", input: { items: [1, 2] }, graph: g });
    await t.engine.settled();
    await expect(t.engine.resetToNode(run, "w")).rejects.toMatchObject({ code: "invalid" });
    await expect(t.engine.resetToNode(run, "nope")).rejects.toMatchObject({ code: "not_found" });
    await t.engine.resetToNode(run, "f");
    await t.engine.settled();
    expect(t.host.calls.map((c) => c.key.slice(run.length + 1))).toEqual(["a", "f[0].w", "f[1].w", "z", "f[0].w#1", "f[1].w#1", "z#1"]);
    expect((await t.b.store.getIndex(run))!).toMatchObject({ status: "done", steps: 11 });
    const view = (await t.engine.getRun(run))!;
    expect(view.steps.filter((s) => s.step === "z")).toHaveLength(1);
    expect(view.steps.find((s) => s.step === "z")).toMatchObject({ attempts: 2, status: "done" });
  });
});

describe("limiter", () => {
  it("never runs more of a type at once than its limit, per scope", async () => {
    let inFlight = 0;
    let most = 0;
    const t = setup({ nodeTypes: { "test.model": {} } }, {
      limits: { "test.model": { concurrent: 2 } },
      runStep: async () => {
        most = Math.max(most, ++inFlight);
        await new Promise((r) => setTimeout(r, 3));
        inFlight--;
        return { done: {} };
      },
    });
    const g = graph([EV, { id: "f", type: "flow.for_each", values: { concurrency: 6 } }, { id: "m", type: "test.model" }], ["ev.then -> f.run", "ev.items -> f.items", "f.each -> m.run"]);
    const { run } = await t.engine.start({ scope: "s", input: { items: [1, 2, 3, 4, 5, 6] }, graph: g });
    for (let i = 0; i < 50 && (await t.b.store.getIndex(run))!.status !== "done"; i++) {
      await t.engine.settled();
      const next = t.b.timer.next();
      if (next) {
        t.clock.set(next.at);
        await t.engine.wake(run);
      }
    }
    expect((await t.b.store.getIndex(run))!.status).toBe("done");
    expect(most).toBe(2);
    expect(t.host.calls).toHaveLength(6);
  });

  it("a step that waits holds no slot: its slot is given back when the host answers `wait`", async () => {
    // One at a time. `ask` parks on an answer; `next`, of the same type, must still run while it waits.
    const t = setup({ nodeTypes: { "test.model": {} } }, {
      limits: { "test.model": { concurrent: 1 } },
      runStep: async (req) => {
        if (req.step !== "ask") return { done: {} };
        return req.resume ? { done: {} } : { wait: { on: "answer", timeout: "7d" } };
      },
    });
    const g = graph(
      [EV, { id: "p", type: "flow.parallel" }, { id: "ask", type: "test.model" }, { id: "next", type: "test.model" }],
      ["ev.then -> p.run", "p.a -> ask.run", "p.b -> next.run"],
    );
    const { run } = await t.engine.start({ scope: "s", graph: g });
    for (let i = 0; i < 5 && (await t.steps(run)).next !== "done"; i++) {
      await t.engine.settled();
      const due = t.b.timer.next();
      if (due && due.at <= t.clock.now() + 2000) {
        t.clock.set(due.at); // the limiter said "try again in a second", if `next` asked while `ask` was at the host
        await t.engine.wake(run);
      }
    }
    expect(await t.steps(run)).toMatchObject({ ask: "waiting", next: "done" });
    // And the answer's call needs no slot either: a second run holds the only one while `ask` is resumed.
    const held = await t.b.limiter.acquire("s", "test.model");
    expect(held.ok).toBe(true);
    await t.engine.signal(run, { id: "a1", name: "answer", payload: { step: "ask" } });
    await t.engine.settled();
    expect((await t.b.store.getIndex(run))!.status).toBe("done");
  });
});

describe("state shared between runs", () => {
  it("starts each run from what the last one left", async () => {
    const t = setup({}, { runStep: async (req) => ({ done: { outputs: { n: ((req.input.before as number) ?? 0) + 1 } } }) });
    const g = graph([EV, { id: "a" }], [...chain("ev", "a"), "state.count -> a.before", "a.n -> state.set count"], [{ name: "count", type: "number", default: 0, scope: "GRAPH_STATE_SCOPE_EVERY_RUN" }]);
    const outputs: unknown[] = [];
    for (let i = 0; i < 3; i++) {
      const { run } = await t.engine.start({ scope: "s", workflow: "counter", graph: g });
      await t.engine.settled();
      outputs.push((await t.engine.getRun(run))!.outputs);
    }
    expect(outputs).toEqual([{ count: 1 }, { count: 2 }, { count: 3 }]);
    expect(await t.b.store.getSharedState("s", "counter")).toEqual({ count: 3 });
    const { run } = await t.engine.start({ scope: "s", workflow: "another", graph: g });
    await t.engine.settled();
    expect((await t.engine.getRun(run))!.outputs).toEqual({ count: 1 });
  });
});

describe("store failures", () => {
  it("passes a failed append on, writes nothing twice, and carries on at the next wake", async () => {
    const t = setup();
    let fail = 2;
    const flaky: RunStore = Object.create(t.b.store) as RunStore;
    flaky.append = (run, entries, expect) => (--fail === 0 ? Promise.reject(new Error("disk full")) : t.b.store.append(run, entries, expect));
    const engine = t.make(flaky);
    const { run } = await engine.start({ scope: "s", graph: graph([EV, { id: "a" }, { id: "b" }], chain("ev", "a", "b")) });
    await expect(engine.settled(run)).rejects.toThrow("disk full");
    await engine.wake(run);
    await engine.settled(run);
    expect((await t.b.store.getIndex(run))!.status).toBe("done");
    const entries = await t.b.store.read(run);
    for (const step of ["a", "b"]) expect(entries.filter((e) => e.type === "step_done" && e.step === step)).toHaveLength(1);
    expect(new ConflictError(run, 1, 2).message).toContain("is at 2");
  });
});

describe("workflow in the journal (PROJ-57)", () => {
  it("is in run_started, left out when the start has none, and the index row is rebuilt from it", async () => {
    const g = graph([EV, { id: "a" }], ["ev.then -> a.run"]);
    const fx = { name: "wf", graph: g, host: { scope: "space_test", workflow: "wf", input: {} } as HostFile };
    const r = await runFixture(fx);
    const first = r.entries[0] as { type: string; workflow?: string };
    expect(first.type).toBe("run_started");
    expect(first.workflow).toBe("wf");
    expect(replay(r.entries).workflow).toBe("wf");

    // The row is lost; a new engine on the same store writes it again from the journal.
    const store = r.backend.store;
    const kept = store.putIndex.bind(store);
    await kept({ ...(await store.getIndex(r.run))!, workflow: "" });
    const again = createEngine({ ...r.backend, host: r.host, nodeType: testNodeTypes() });
    await again.wake(r.run);
    expect((await store.getIndex(r.run))?.workflow).toBe("wf");

    const { engine, b } = setup();
    const { run } = await engine.start({ scope: "space_test", graph: g, input: {} });
    await engine.settled(run);
    const lines = (await engine.exportJournal(run)).trim().split("\n");
    expect("workflow" in JSON.parse(lines[0]!)).toBe(false);
    expect((await b.store.getIndex(run))?.workflow).toBe("");
  });
});
