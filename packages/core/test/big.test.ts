// Big runs: the journal's cap, pages of events and of the export, and payloads the state leaves in the journal.
import { describe, expect, it } from "vitest";
import {
  EVENTS_PAGE_MAX, MAX_ITEMS_BYTES, MAX_JOURNAL_ENTRIES, FakeClock, InJournal, createEngine, createMemoryBackend, replay, testNodeTypes,
  type Engine, type Graph, type StepRequest, type StepResult,
} from "../src/index.ts";

const wire = (from: string, to: string) => {
  const cut = (s: string) => ({ node: s.slice(0, s.indexOf(".")), port: s.slice(s.indexOf(".") + 1) });
  return { from: cut(from), to: cut(to) };
};
const graph = (nodes: { id: string; type?: string; values?: Record<string, unknown> }[], wires: string[]): Graph =>
  ({ version: "1", nodes: nodes.map((n) => ({ type: "test.action", ...n })), wires: wires.map((w) => wire(...(w.split(" -> ") as [string, string]))) }) as unknown as Graph;

function setup(runStep: (req: StepRequest) => Promise<StepResult> | StepResult, more: { maxJournalEntries?: number; maxItemsBytes?: number } = {}) {
  const b = createMemoryBackend({});
  const calls: StepRequest[] = [];
  const cancelled: string[] = [];
  const host = { nodeType: testNodeTypes(), cancelJob: async (c: { job: string }) => void cancelled.push(c.job), runStep: async (req: StepRequest) => (calls.push(req), runStep(req)) };
  const make = (): Engine & { settled(run?: string): Promise<void> } =>
    createEngine({ store: b.store, timer: b.timer, lock: b.lock, clock: b.clock as FakeClock, host, ids: b.ids, ...more }) as Engine & { settled(run?: string): Promise<void> };
  return { b, calls, cancelled, make, engine: make() };
}

/** ev -> each(items) -> a -> b, then `after`. */
const loop = graph(
  [{ id: "ev", type: "test.event" }, { id: "each", type: "flow.for_each", values: { concurrency: 4 } }, { id: "a" }, { id: "b" }, { id: "after" }],
  ["ev.then -> each.run", "ev.items -> each.items", "each.each -> a.run", "a.then -> b.run", "each.done -> after.run"],
);
const items = (n: number) => ({ items: Array.from({ length: n }, (_, i) => i) });

describe("the journal's cap", () => {
  it("is 200,000 entries unless the host says otherwise", () => {
    expect(MAX_JOURNAL_ENTRIES).toBe(200_000);
  });

  it("fails the run with journal_full when its journal reaches the cap, and calls the host no more", async () => {
    const t = setup(() => ({ done: {} }), { maxJournalEntries: 60 });
    const { run } = await t.engine.start({ scope: "s", graph: loop, input: items(500) });
    await t.engine.settled();
    const journal = await t.b.store.read(run);
    const end = journal[journal.length - 1]!;
    expect(end).toMatchObject({ type: "run_ended", status: "failed", code: "journal_full" });
    expect((end as { reason: string }).reason).toMatch(/^journal_full: the run's journal has \d+ entries; the most is 60\b/);
    // At most one transaction past the cap: here 4 iterations at a time, a few entries each.
    expect(journal.length).toBeGreaterThanOrEqual(60);
    expect(journal.length).toBeLessThan(60 + 24);
    const row = (await t.b.store.getIndex(run))!;
    expect(row.status).toBe("failed");
    // Nothing runs after the end: every call the host got is a step the journal started before it.
    const callsAtEnd = t.calls.length;
    await t.engine.wake(run);
    await t.engine.settled();
    expect(t.calls.length).toBe(callsAtEnd);
    expect((await t.b.store.read(run)).length).toBe(journal.length);
    // And a replay agrees.
    expect(replay(journal).ended).toMatchObject({ status: "failed" });
  });

  it("a run under the cap is untouched", async () => {
    const t = setup(() => ({ done: {} }), { maxJournalEntries: 60 });
    const { run } = await t.engine.start({ scope: "s", graph: loop, input: items(5) });
    await t.engine.settled();
    expect((await t.b.store.getIndex(run))!.status).toBe("done");
  });

  it("cancels the jobs of waiting steps when the cap ends the run", async () => {
    // `a` of the first item parks on a job; the others fill the journal.
    const t = setup((req) => (req.step === "each[0].a" ? { wait: { on: "job", job: "job_1", timeout: "1d" } } : { done: {} }), { maxJournalEntries: 60 });
    const { run } = await t.engine.start({ scope: "s", graph: loop, input: items(500) });
    await t.engine.settled();
    expect((await t.b.store.getIndex(run))!.status).toBe("failed");
    expect(t.cancelled).toEqual(["job_1"]);
  });
});

const ending = async (t: ReturnType<typeof setup>, run: string) => {
  const journal = await t.b.store.read(run);
  return journal[journal.length - 1] as { type: string; status: string; code?: string; reason?: string };
};

describe("a For each's items", () => {
  const big = (n: number, chars: number) => ({ items: Array.from({ length: n }, (_, i) => ({ i, text: "x".repeat(chars) })) });

  it("may take 8 MB unless the host says otherwise", () => {
    expect(MAX_ITEMS_BYTES).toBe(8 * 1024 * 1024);
  });

  it("over the limit fail the run with items_too_big, before any item starts, and the list isn't held", async () => {
    const t = setup(() => ({ done: {} }), { maxItemsBytes: 64 * 1024 });
    const { run } = await t.engine.start({ scope: "s", graph: loop, input: big(100, 1024) });
    await t.engine.settled();
    const end = await ending(t, run);
    expect(end).toMatchObject({ type: "run_ended", status: "failed", code: "items_too_big" });
    expect(end.reason).toMatch(/^each: items_too_big: items is over 64 KB; .* Pass references/);
    expect(t.calls.length).toBe(0);
    const journal = await t.b.store.read(run);
    expect(journal.some((e) => e.type === "step_started" && e.step.startsWith("each["))).toBe(false);
    expect(journal.find((e) => e.type === "step_failed")).toMatchObject({ step: "each", then: { runFails: true } });
    const st = replay(journal);
    expect(st.ended).toMatchObject({ status: "failed" });
    expect(st.steps.get("each")!.items).toBeUndefined();
    // A new engine (a restart) leaves the ended run as it is.
    const again = t.make();
    await again.wake(run);
    await again.settled();
    expect((await t.b.store.read(run)).length).toBe(journal.length);
  });

  it("under the limit run as before", async () => {
    const t = setup(() => ({ done: {} }), { maxItemsBytes: 64 * 1024 });
    const { run } = await t.engine.start({ scope: "s", graph: loop, input: big(50, 1024) });
    await t.engine.settled();
    expect(await ending(t, run)).toMatchObject({ status: "done" });
    expect(t.calls.length).toBe(101);
  });

  it("600 items of 16 KB (9.6 MB) are over the default; 400 (6.4 MB) are not", async () => {
    const t = setup(() => ({ done: {} }));
    const over = await t.engine.start({ scope: "s", graph: loop, input: big(600, 16 * 1024) });
    const under = await t.engine.start({ scope: "s", graph: loop, input: big(400, 16 * 1024) });
    await t.engine.settled();
    expect(await ending(t, over.run)).toMatchObject({ status: "failed", code: "items_too_big" });
    expect((await ending(t, over.run)).reason).toContain("items is over 8 MB");
    expect(await ending(t, under.run)).toMatchObject({ status: "done" });
  });

  it("go to the For each's failed port when it is wired, and the run carries on", async () => {
    const g = graph(
      [{ id: "ev", type: "test.event" }, { id: "each", type: "flow.for_each" }, { id: "a" }, { id: "caught" }],
      ["ev.then -> each.run", "ev.items -> each.items", "each.each -> a.run", "each.failed -> caught.run"],
    );
    const t = setup(() => ({ done: {} }), { maxItemsBytes: 64 * 1024 });
    const { run } = await t.engine.start({ scope: "s", graph: g, input: big(100, 1024) });
    await t.engine.settled();
    expect(await ending(t, run)).toMatchObject({ status: "done" });
    expect(t.calls.map((c) => c.step)).toEqual(["caught"]);
  });
});

describe("run_ended.code", () => {
  const one = (node: Record<string, unknown> = {}) => graph([{ id: "ev", type: "test.event" }, { id: "a", ...node }], ["ev.then -> a.run"]);

  it("is step_failed when a step fails for good", async () => {
    const t = setup(() => ({ failed: { message: "boom", retryable: false } }));
    const { run } = await t.engine.start({ scope: "s", graph: one() });
    await t.engine.settled();
    expect(await ending(t, run)).toMatchObject({ status: "failed", code: "step_failed", reason: "a: boom" });
  });

  it("is timed_out when a step's last attempt times out", async () => {
    const t = setup(() => new Promise<StepResult>(() => {}));
    const { run } = await t.engine.start({ scope: "s", graph: one({ timeout: "10s" }) });
    (t.b.clock as FakeClock).advance(11_000);
    await t.engine.wake(run);
    expect(await ending(t, run)).toMatchObject({ status: "failed", code: "timed_out", reason: "a: timed out after 10s" });
  });

  it("is timed_out when a wait with no timeout port runs out", async () => {
    const t = setup(() => ({ done: {} }));
    const g = graph([{ id: "ev", type: "test.event" }, { id: "w", type: "flow.wait", values: { event: "go", timeout: "1h" } }], ["ev.then -> w.run"]);
    const { run } = await t.engine.start({ scope: "s", graph: g });
    await t.engine.settled();
    (t.b.clock as FakeClock).advance(3_600_001);
    await t.engine.wake(run);
    await t.engine.settled();
    expect(await ending(t, run)).toMatchObject({ status: "failed", code: "timed_out", reason: "w: timed out waiting on event" });
  });

  it("is too_many_items for a list longer than a For each takes", async () => {
    const t = setup(() => ({ done: {} }));
    const { run } = await t.engine.start({ scope: "s", graph: loop, input: items(10_001) });
    await t.engine.settled();
    expect(await ending(t, run)).toMatchObject({ status: "failed", code: "too_many_items" });
  });

  it("is unset on a run that is done or cancelled", async () => {
    const t = setup(() => ({ done: {} }));
    const done = await t.engine.start({ scope: "s", graph: one() });
    await t.engine.settled();
    expect(await ending(t, done.run)).not.toHaveProperty("code");
    const t2 = setup(() => new Promise<StepResult>(() => {}));
    const stopped = await t2.engine.start({ scope: "s", graph: one() });
    await t2.engine.cancel(stopped.run, "stop");
    expect(await ending(t2, stopped.run)).toMatchObject({ status: "cancelled", reason: "stop" });
    expect(await ending(t2, stopped.run)).not.toHaveProperty("code");
  });
});

describe("pages", () => {
  it("listRunEvents gives at most EVENTS_PAGE_MAX entries a call; paging by the last seq gives the whole journal", async () => {
    const t = setup(() => ({ done: {} }));
    const { run } = await t.engine.start({ scope: "s", graph: loop, input: items(1300) });
    await t.engine.settled();
    const all = await t.b.store.read(run);
    expect(all.length).toBeGreaterThan(EVENTS_PAGE_MAX);
    expect((await t.engine.listRunEvents(run)).length).toBe(EVENTS_PAGE_MAX);
    expect((await t.engine.listRunEvents(run, 0, 1e9)).length).toBe(EVENTS_PAGE_MAX);
    expect((await t.engine.listRunEvents(run, 0, 7)).length).toBe(7);
    const paged = [];
    for (let after = 0; ; ) {
      const page = await t.engine.listRunEvents(run, after);
      if (!page.length) break;
      paged.push(...page);
      after = page[page.length - 1]!.seq;
    }
    expect(paged).toEqual(all);
  });

  it("exportJournalPages gives the same JSONL as exportJournal, in more than one page for a long run", async () => {
    const t = setup(() => ({ done: {} }));
    const { run } = await t.engine.start({ scope: "s", graph: loop, input: items(600) });
    await t.engine.settled();
    const pages: string[] = [];
    for await (const p of t.engine.exportJournalPages(run)) pages.push(p);
    expect(pages.length).toBeGreaterThan(2);
    expect(pages.join("")).toBe(await t.engine.exportJournal(run));
    for (const p of pages) expect(p.endsWith("\n")).toBe(true);
    expect(JSON.parse(pages[0]!)).toMatchObject({ format: 1, run });
    await expect((async () => { for await (const _ of t.engine.exportJournalPages("run_nope")) void _; })()).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("payloads the state leaves in the journal", () => {
  const big = "x".repeat(2000);
  const g = graph(
    [{ id: "ev", type: "test.event" }, { id: "a" }, { id: "b" }, { id: "c" }],
    ["ev.then -> a.run", "a.then -> b.run", "b.then -> c.run", "a.value -> b.in", "a.value -> c.in"],
  );
  const host = (req: StepRequest): StepResult => {
    if (req.step === "a") return { done: { outputs: { value: big } } };
    if (req.step === "b" && !req.resume) return { wait: { on: "event", match: { name: "go" }, timeout: "1d" } };
    return { done: { outputs: { got: (req.input.in as string).length } } };
  };

  it("keeps a big input or output as a place in the journal, and a small one as it is", async () => {
    const t = setup(host);
    const { run } = await t.engine.start({ scope: "s", graph: g });
    await t.engine.settled();
    const st = replay(await t.b.store.read(run));
    expect(st.steps.get("a")!.outputs).toBeInstanceOf(InJournal);
    expect(st.steps.get("b")!.input).toBeInstanceOf(InJournal);
    expect(st.steps.get("a")!.input).toEqual({});
  });

  it("a new engine reads them back: a resumed step gets its input, a later step its wired value", async () => {
    const t = setup(host);
    const { run } = await t.engine.start({ scope: "s", graph: g });
    await t.engine.settled();
    const e2 = t.make(); // nothing in memory: the values come from the journal
    await e2.signal(run, { id: "s1", name: "go" });
    await e2.settled();
    expect((await t.b.store.getIndex(run))!.status).toBe("done");
    const resumed = t.calls.find((c) => c.step === "b" && c.resume)!;
    expect(resumed.input.in).toBe(big);
    expect(t.calls.find((c) => c.step === "c")!.input.in).toBe(big);
    const done = (await t.b.store.read(run)).filter((e) => e.type === "step_done" && e.step === "c");
    expect(done[0]).toMatchObject({ outputs: { got: 2000 } });
  });

  it("a reset to a node whose input came from a value in the journal runs it with that value again", async () => {
    const t = setup(host);
    const { run } = await t.engine.start({ scope: "s", graph: g });
    await t.engine.settled();
    await t.engine.signal(run, { id: "s1", name: "go" });
    await t.engine.settled();
    const e2 = t.make();
    await e2.resetToNode(run, "c");
    await e2.settled();
    const cs = t.calls.filter((c) => c.step === "c");
    expect(cs.length).toBe(2);
    expect(cs[1]!.input.in).toBe(big);
    expect((await t.b.store.getIndex(run))!.status).toBe("done");
  });
});
