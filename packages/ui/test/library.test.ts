// The library's logic: routes, the start form's fields, Waiting on you's order and answers, and paging a run's events.
import { afterEach, describe, expect, it, vi } from "vitest";
import { create, fromJson, toJson } from "@bufbuild/protobuf";
import { compareWaiting, journalEntryToProto, listRunsFromProto, runIndexRowToProto, waitingCursor, waitingKey, runViewToProto, type Json, type JournalEntry, type ListRunsQuery, type NodeTypeInfo, type RunIndexRow, type RunView, type StepView } from "@buffaflow/core";
import { GetRunResponseSchema, ListRunEventsResponseSchema, ListRunsRequestSchema, ListRunsResponseSchema } from "@buffaflow/proto";
import { Client, errorText, MAX_EVENTS, WAITING_PAGE, waitKind } from "../src/api.ts";
import { nodeStates } from "../src/canvas.tsx";
import { parseRoute } from "../src/shell.tsx";
import { answerFormFor, approvalTitle, choicesFor, fillingTimes, isApproval, questionOf, shortValue, textAnswer, waitingSteps } from "../src/waiting.tsx";
import { idFromName, paletteFind, paletteTree, startFields, starterGraph } from "../src/workflows.tsx";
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
  it("marks a new, unsaved workflow", () => {
    expect(parseRoute("#/workflows/release-notes?new")).toEqual({ page: "workflow", id: "release-notes", start: false, fresh: true });
    expect(parseRoute("/workflows/release-notes?new")).toEqual({ page: "workflow", id: "release-notes", start: false, fresh: true });
    expect(parseRoute("#/workflows/weekly-digest?new&name=Weekly%20digest")).toEqual({ page: "workflow", id: "weekly-digest", start: false, fresh: true, name: "Weekly digest" });
    // the name only means something for a new one
    expect(parseRoute("#/workflows/weekly-digest?name=Weekly%20digest")).toEqual({ page: "workflow", id: "weekly-digest", start: false });
  });
});

describe("a new workflow", () => {
  it("takes its id from the name, as the library's ids allow", () => {
    expect(idFromName("Release notes!")).toBe("release-notes");
    expect(idFromName("  Café  sync  ")).toBe("cafe-sync");
    expect(idFromName("PR #42 → Linear")).toBe("pr-42-linear");
    expect(idFromName("!!!")).toBe("");
    const long = idFromName("a".repeat(63) + " b");
    expect(long).toMatch(/^[a-z0-9][a-z0-9_-]{0,63}$/);
    expect(long.endsWith("-")).toBe(false);
  });
  it("starts on the host's manual trigger, else its first event type, else nothing", () => {
    const ev = (name: string) => ({ name, kind: "event", inputs: [], outputs: [] }) as unknown as NodeTypeInfo;
    const act = { name: "notify", kind: "action", inputs: [], outputs: [] } as unknown as NodeTypeInfo;
    expect(starterGraph([act, ev("github.pr_merged"), ev("automation.manual")]).nodes).toEqual([{ id: "start", type: "automation.manual" }]);
    expect(starterGraph([act, ev("github.pr_merged")]).nodes).toEqual([{ id: "start", type: "github.pr_merged" }]);
    expect(starterGraph([act])).toEqual({ version: "", nodes: [], wires: [] });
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

describe("answering an ask in place", () => {
  /** One step waiting on an answer, on a node of `type` with `values`. */
  const asking = (type: string, values?: Record<string, Json>, where: Record<string, Json> = {}) =>
    waitingSteps([view("r", [step({ step: "q", node: "q", waitingOn: { on: "answer", match: { name: "answer", where } } })], [{ id: "q", type, label: "Post the notes?", ...(values ? { values } : {}) }])])[0]!;

  it("an ask with choices gets a button each", () => {
    const f = answerFormFor(asking("ask", { choices: ["approve", "reject"] }), nodeTypes);
    expect(f.kind).toBe("choices");
    expect(f.kind === "choices" && f.choices.map((c) => c.label)).toEqual(["Approve", "Reject"]);
    // a type's extra execution outputs are choices too
    expect(answerFormFor(asking("ask"), nodeTypes).kind).toBe("choices");
  });

  it("Spacesheep's ask (no choices, an untyped answer) gets a text box", () => {
    expect(answerFormFor(asking("spacesheep.ask"), nodeTypes)).toEqual({ kind: "text" });
  });

  it("a type the host doesn't describe gets a text box too, not JSON", () => {
    expect(answerFormFor(asking("somewhere.ask"), [])).toEqual({ kind: "text" });
  });

  it("only an ask whose answer is an object or a list falls back to JSON", () => {
    expect(answerFormFor(asking("ask.form"), nodeTypes)).toEqual({ kind: "json" });
    const listy = { ...nodeTypes.find((t) => t.name === "ask.form")!, name: "ask.list", outputs: [{ name: "answer", type: "list" }] };
    expect(answerFormFor(asking("ask.list"), [listy])).toEqual({ kind: "json" });
  });

  it("events, jobs and timers aren't asks: their signal goes through the JSON form", () => {
    const w = waitingSteps([view("r", [step({ waitingOn: { on: "event", match: { name: "x" } } })])])[0]!;
    expect(answerFormFor(w, nodeTypes)).toEqual({ kind: "signal" });
  });

  it("a typed answer is sent as {answer}, with the wait's match values", () => {
    expect(textAnswer(asking("spacesheep.ask", undefined, { key: "run_x/q", to: "james" }), "Yes, post it")).toEqual({ key: "run_x/q", to: "james", answer: "Yes, post it" });
  });

  it("the heading is the question the step got, else the node's typed one, else none (the label)", () => {
    const w = asking("spacesheep.ask", { question: "Post these?" });
    expect(questionOf(w, { question: "Post the release notes to the team?", to: "james" })).toBe("Post the release notes to the team?");
    expect(questionOf(w)).toBe("Post these?");
    expect(questionOf(asking("spacesheep.ask", { question: "Post {{ draft.title }}?" }))).toBeUndefined();
    expect(questionOf(asking("spacesheep.ask"), { question: "  " })).toBeUndefined();
    expect(questionOf(asking("spacesheep.ask"))).toBeUndefined();
  });
});

describe("an approval (a step that changes something, held for a yes)", () => {
  const held = (values?: Record<string, Json>, type = "record.set") =>
    waitingSteps([view("r", [step({ step: "send", node: "send", waitingOn: { on: "answer", match: { name: "answer", where: { key: "run_x/send", to: "u1" } } } })], [{ id: "send", type, ...(values ? { values } : {}) }])])[0]!;

  it("is an answer wait on a type that changes things and isn't an ask", () => {
    expect(isApproval(held(), nodeTypes)).toBe(true);
    expect(isApproval(held(undefined, "record.get"), nodeTypes)).toBe(false); // reads
    expect(isApproval(held(undefined, "spacesheep.ask"), nodeTypes)).toBe(false); // an ask
    expect(isApproval(held(), [])).toBe(false); // a type nobody describes
  });

  it("answers Yes or No, as {answer} with the wait's match values", () => {
    const f = answerFormFor(held(), nodeTypes);
    expect(f).toEqual({
      kind: "choices",
      choices: [
        { label: "Yes", payload: { key: "run_x/send", to: "u1", answer: "yes" } },
        { label: "No", payload: { key: "run_x/send", to: "u1", answer: "no" } },
      ],
    });
  });

  it("is titled with what it will change: the type's title and its key input, never the node id", () => {
    // The step's input (its step_started entry) first: the record it got, by name.
    expect(approvalTitle(held(), nodeTypes, { id: "rec_9", fields: { done: true } })).toBe("Change a record's fields · rec_9");
    // A typed value when there's no input yet; a {{ ref }} isn't shown; then the type's title alone.
    expect(approvalTitle(held({ id: "rec_7" }), nodeTypes)).toBe("Change a record's fields · rec_7");
    expect(approvalTitle(held({ id: "{{ find.id }}" }), nodeTypes)).toBe("Change a record's fields");
    expect(approvalTitle(held(undefined, "record.get"), nodeTypes, { id: "rec_9" })).toBeUndefined();
  });

  it("names an object input by repo#number, key or title", () => {
    expect(shortValue({ repo: "flowtest/demo", number: 12, title: "Flaky test", url: "https://github.com/flowtest/demo/issues/12" })).toBe("flowtest/demo#12");
    expect(shortValue({ key: "ALRT-2", title: "Add a Done alert" })).toBe("ALRT-2");
    expect(shortValue({ title: "  Weekly\n sync " })).toBe("Weekly sync");
    expect(shortValue(["a"])).toBeUndefined();
    expect(shortValue("x".repeat(80))).toHaveLength(60);
  });
});

describe("the graph", () => {
  it("gives a node the worst state of its steps", () => {
    expect(nodeStates([step({ node: "s", status: "done" }), step({ node: "s", status: "failed" }), step({ node: "t", status: "done" })])).toEqual({ s: "failed", t: "done" });
  });
});

describe("a run's events", () => {
  afterEach(() => vi.unstubAllGlobals());
  const entries = (from: number, n: number): JournalEntry[] =>
    Array.from({ length: n }, (_, i) => ({ seq: from + i, at: 0, type: "step_started", step: "s", node: "s", input: {}, key: "k", attempt: 1 }));
  /** EngineService over a stubbed fetch, in proto JSON: ListRunEvents from `pages`, GetRun an empty view. */
  const serve = (pages: (after: number) => JournalEntry[]) => {
    const asked: number[] = [];
    const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (new URL(url).pathname.endsWith("/ListRunEvents")) {
        const after = (JSON.parse(new TextDecoder().decode(init.body as Uint8Array)) as { afterSeq?: number }).afterSeq ?? 0;
        asked.push(after);
        return json(toJson(ListRunEventsResponseSchema, create(ListRunEventsResponseSchema, { events: pages(after).map(journalEntryToProto) })));
      }
      return json(toJson(GetRunResponseSchema, create(GetRunResponseSchema, { run: runViewToProto(view("r", [])) })));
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

/** ListRuns as the engine's stores answer it: the waiting order paged by its cursor, else newest first. */
function listRunsOf(all: RunIndexRow[], q: ListRunsQuery): { runs: RunIndexRow[]; cursor?: string } {
  const limit = Math.min(Math.max(1, Math.floor(q.limit ?? 50)), 500);
  if (q.order !== "waiting") return { runs: [...all].sort((a, b) => b.startedAt - a.startedAt).slice(0, limit) };
  const after = q.cursor ? waitingCursor(q.cursor) : undefined;
  const kinds = q.waitingOn?.length ? new Set<string | undefined>(q.waitingOn) : undefined;
  const keys = all
    .filter((r) => r.status === "waiting" && (!kinds || kinds.has(r.waitingOn)))
    .map(waitingKey)
    .filter((k) => !after || compareWaiting(k, after) > 0)
    .sort(compareWaiting);
  const page = keys.slice(0, limit);
  return { runs: page.map((k) => all.find((r) => r.run === k.r)!), ...(keys.length > limit ? { cursor: JSON.stringify(page[page.length - 1]) } : {}) };
}

describe("the calls a long list costs: 300 runs", () => {
  afterEach(() => vi.unstubAllGlobals());
  const KINDS = ["answer", "time", "event", "job"] as const;
  /** 300 runs, all waiting: run i waits on KINDS[i % 4], and was last touched at `at(i)`. */
  const rows = (at: (i: number) => number = (i) => 1000 + i) =>
    Array.from({ length: 300 }, (_, i): RunIndexRow => ({ run: `run_${i}`, scope: "x", workflow: "w", graphVersion: "1", status: "waiting", startedAt: i, updatedAt: at(i), summary: `s: waiting on ${KINDS[i % 4]}`, waitingOn: KINDS[i % 4]!, steps: 1 }));
  /**
   * EngineService over a stubbed fetch: counts each method's calls; `hold` leaves GetRun unanswered until aborted.
   * ListRuns is answered as the engine's stores answer it (listRunsOf, through the wire).
   */
  const serve = (list: () => ReturnType<typeof rows>, hold = false) => {
    const calls: Record<string, number> = {};
    const got: string[] = [];
    const asked: ListRunsQuery[] = [];
    const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const method = new URL(url).pathname.split("/").pop()!;
      calls[method] = (calls[method] ?? 0) + 1;
      const body = JSON.parse(new TextDecoder().decode(init.body as Uint8Array)) as { run?: string; limit?: number; status?: string[] };
      if (method === "ListRuns") {
        const q = listRunsFromProto(fromJson(ListRunsRequestSchema, body as never));
        asked.push(q);
        const page = listRunsOf(list(), q);
        return json(toJson(ListRunsResponseSchema, create(ListRunsResponseSchema, { runs: page.runs.map(runIndexRowToProto), cursor: page.cursor ?? "" })));
      }
      if (method === "GetRun") {
        got.push(body.run!);
        if (hold) return new Promise<Response>((_, no) => init.signal!.addEventListener("abort", () => no(new DOMException("aborted", "AbortError"))));
        const row = list().find((r) => r.run === body.run)!;
        return json(toJson(GetRunResponseSchema, create(GetRunResponseSchema, { run: runViewToProto({ ...view(row.run, [step({ waitingOn: { on: "answer" } })]), index: row }) })));
      }
      throw new Error(`unexpected call: ${method}`);
    });
    return { calls, got, asked };
  };

  it("the Runs list is one ListRuns: no call per run", async () => {
    const { calls } = serve(() => rows());
    expect((await new Client("http://e").listRuns()).length).toBe(300);
    expect(calls).toEqual({ ListRuns: 1 });
  });

  it("Waiting on you reads a view only for the cards it shows, and only once while the run doesn't move", async () => {
    let list = rows();
    const { calls, got } = serve(() => list);
    const client = new Client("http://e");
    const parts: Array<[number, number]> = [];
    const first = await client.waitingRuns({}, undefined, (l) => parts.push([l.rows.length, l.views.length]));
    // the list is there to draw as soon as ListRuns answers, before any view; then each view as it arrives
    expect(parts[0]).toEqual([200, 0]);
    expect(parts.length).toBe(1 + WAITING_PAGE);
    expect(parts.at(-1)).toEqual([200, WAITING_PAGE]);
    // one ListRuns (200 rows at most) and a GetRun for each of the 20 cards: questions first, the longest wait first
    expect(calls).toEqual({ ListRuns: 1, GetRun: WAITING_PAGE });
    expect(first.rows.length).toBe(200);
    expect(first.views.length).toBe(WAITING_PAGE);
    expect(first.rows.slice(0, 50).every((r) => waitKind(r) === "answer")).toBe(true);
    expect(got).toEqual(first.rows.slice(0, WAITING_PAGE).map((r) => r.run));
    expect(got.slice(0, 3)).toEqual(["run_0", "run_4", "run_8"]);
    // the look every 10 s: one call while nothing moved
    await client.waitingRuns();
    await client.waitingRuns();
    expect(calls).toEqual({ ListRuns: 3, GetRun: WAITING_PAGE });
    // one shown run moved (its row's updatedAt): that one is read again, the rest are kept
    list = rows((i) => (i === 4 ? 5000 : 1000 + i));
    await client.waitingRuns();
    expect(calls).toEqual({ ListRuns: 4, GetRun: WAITING_PAGE + 1 });
    // "Show more" reads the next page only; a kind's chip reads that kind's first page
    await client.waitingRuns({ show: 2 * WAITING_PAGE });
    expect(calls.GetRun).toBe(2 * WAITING_PAGE + 1);
    // 300 wait and 200 rows were read, so a chip asks the store for its kind: one more ListRuns
    const timers = await client.waitingRuns({ kind: "time" });
    expect(timers.views.length).toBe(WAITING_PAGE);
    expect(timers.shown.every((r) => r.waitingOn === "time")).toBe(true);
    expect([timers.more, timers.of, timers.ofMore]).toEqual([true, 75, false]);
    expect(calls).toEqual({ ListRuns: 7, GetRun: 3 * WAITING_PAGE + 1 });
  });

  it("the soonest deadline is on the first card though it started first of 300, and the list pages on past 200", async () => {
    // newest started first, 200 rows: run 0 was never read. The store's order puts it first.
    const list = rows().map((r, i) => (i === 0 ? { ...r, deadline: 5_000 } : i % 4 === 0 ? { ...r, deadline: 9_000_000 + i } : r));
    const { calls, got, asked } = serve(() => list);
    const client = new Client("http://e");
    const first = await client.waitingRuns();
    expect(asked[0]).toEqual({ order: "waiting", limit: 200 });
    expect(first.shown[0]!.run).toBe("run_0");
    expect(got[0]).toBe("run_0");
    expect([first.rows.length, first.more, first.of, first.ofMore]).toEqual([200, true, 200, true]);
    expect(calls.ListRuns).toBe(1);
    // "Show more" up to the rows read is no more rows; past them is the next page, from the cursor
    await client.waitingRuns({ show: 200 });
    expect(calls.ListRuns).toBe(2);
    const past = await client.waitingRuns({ show: 220 });
    expect(calls.ListRuns).toBe(4);
    expect(asked.at(-1)).toMatchObject({ order: "waiting", limit: 200 });
    expect(asked.at(-1)!.cursor).toBeTruthy();
    expect([past.rows.length, past.more, past.shown.length]).toEqual([300, false, 220]);
    // with all of them read, a chip is the rows at hand: no second ListRuns
    const jobs = await client.waitingRuns({ kind: "job", show: 300 });
    expect([jobs.of, jobs.ofMore, jobs.shown.length]).toEqual([75, false, 75]);
  });

  it("the cards that load are the ones that run out first: questions, then soonest deadline, then longest wait", async () => {
    // Run 196 is a question touched last of all, so by wait alone it is card 50 of 50; its approval runs out first.
    // Run 8 has a later deadline; run 6 is an event with a sooner one than either, and stays under the questions.
    const deadline: Record<number, number> = { 196: 5_000, 8: 9_000, 6: 1_000 };
    const list = rows().map((r, i) => (deadline[i] !== undefined ? { ...r, deadline: deadline[i] } : r));
    const { got } = serve(() => list);
    const first = await new Client("http://e").waitingRuns();
    expect(first.rows.slice(0, 4).map((r) => r.run)).toEqual(["run_196", "run_8", "run_0", "run_4"]);
    expect(first.rows.find((r) => r.run === "run_196")?.deadline).toBe(5_000); // it came over the wire
    expect(got.slice(0, 2)).toEqual(["run_196", "run_8"]);
    const events = first.rows.filter((r) => waitKind(r) === "event");
    expect(events.slice(0, 2).map((r) => r.run)).toEqual(["run_6", "run_2"]);
    expect(first.rows.indexOf(events[0]!)).toBe(75); // under all 75 questions
  });

  it("leaving the screen cancels its pending reads, and they aren't taken for a network that's gone", async () => {
    const { calls } = serve(() => rows(), true);
    const leave = new AbortController();
    const pending = new Client("http://e").waitingRuns({}, leave.signal);
    await vi.waitFor(() => expect(calls.GetRun).toBe(WAITING_PAGE));
    leave.abort();
    const e = await pending.then(
      () => undefined,
      (x: Error) => x,
    );
    expect(e).toBeInstanceOf(Error);
    expect(e?.constructor.name).not.toBe("OfflineError");
    expect(calls).toEqual({ ListRuns: 1, GetRun: WAITING_PAGE });
  });
});

// the node types the mock serves include core's flow types, so the catalogue shows them
it("the mock's catalogue has the flow types", () => {
  expect((nodeTypes as NodeTypeInfo[]).filter((t) => t.kind === "flow").length).toBeGreaterThanOrEqual(6);
});

describe("saveWorkflow", () => {
  afterEach(() => vi.unstubAllGlobals());
  // the run's header calls a run by its workflow's name from the cached list: a workflow saved just now is in it
  it("puts a new workflow's name in the cached list, and a renamed one's new name", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      const json = (b: unknown) => new Response(JSON.stringify(b), { headers: { "content-type": "application/json" } });
      return new URL(url).pathname.endsWith("/ListWorkflows") ? json({ workflows: [{ id: "old", name: "Old one", nodes: 1 }] }) : json({});
    });
    const c = new Client("http://e");
    expect(await c.hasLibrary()).toBe(true);
    const graph = { version: "v1", nodes: [{ id: "ev", type: "test.start" }], wires: [] } as never;
    await c.saveWorkflow("e2e-20261208t1309", graph, "e2e 20261208T1309");
    await c.saveWorkflow("old", graph, "Old one, renamed");
    const names = new Map(c.cached<Array<{ id: string; name?: string }>>("workflows")!.data.map((w) => [w.id, w.name]));
    expect(names.get("e2e-20261208t1309")).toBe("e2e 20261208T1309");
    expect(names.get("old")).toBe("Old one, renamed");
    expect(names.size).toBe(2);
  });
});

describe("archiveWorkflow", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("asks with includeArchived only for the archived list, and moves a workflow between the cached lists at once", async () => {
    const asked: unknown[] = [];
    let archivedAt: string | undefined;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const json = (b: unknown) => new Response(JSON.stringify(b), { headers: { "content-type": "application/json" } });
      const path = new URL(url).pathname;
      const body = init.body ? JSON.parse(new TextDecoder().decode(init.body as Uint8Array)) : {};
      if (path.endsWith("/ListWorkflows")) {
        asked.push(body);
        const all = [{ id: "a", name: "A", nodes: 1 }, { id: "b", name: "B", nodes: 1, ...(archivedAt ? { archivedAt } : {}) }];
        return json({ workflows: body.includeArchived ? all : all.filter((w) => !("archivedAt" in w)) });
      }
      if (path.endsWith("/ArchiveWorkflow")) {
        archivedAt = body.archived ? "2026-12-08T13:00:00Z" : undefined;
        return json({ id: body.workflow, ...(archivedAt ? { archivedAt } : {}) });
      }
      return json({});
    });
    const c = new Client("http://e");
    await c.listWorkflows();
    await c.listWorkflows(true);
    expect(asked).toEqual([{}, { includeArchived: true }]);
    const ids = (k: string) => c.cached<Array<{ id: string; archivedAt?: number }>>(k)!.data.map((w) => `${w.id}${w.archivedAt ? "*" : ""}`);

    const r = await c.archiveWorkflow("b", true);
    expect(r).toEqual({ id: "b", archivedAt: Date.parse("2026-12-08T13:00:00Z") });
    expect(ids("workflows")).toEqual(["a"]);
    expect(ids("workflows:all")).toEqual(["a", "b*"]);

    expect(await c.archiveWorkflow("b", false)).toEqual({ id: "b" });
    expect(ids("workflows").sort()).toEqual(["a", "b"]);
    expect(ids("workflows:all")).toEqual(["a", "b"]);
  });
});

describe("hasLibrary", () => {
  afterEach(() => vi.unstubAllGlobals());
  const answer = (status: number, body: unknown) => vi.stubGlobal("fetch", async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
  it("is false only when LibraryService is unimplemented (the Worker)", async () => {
    answer(501, { code: "unimplemented", message: "buffaflow.v1.LibraryService is not implemented" });
    expect(await new Client("http://e").hasLibrary()).toBe(false);
  });
  // True against the dev server: real-engine.test.ts asks it of `buffaflow dev` before anything else.
  it("throws on any other failure, so the last answer stands", async () => {
    answer(500, { code: "internal", message: "internal error" });
    await expect(new Client("http://e").hasLibrary()).rejects.toThrow();
  });
});

describe("errorText", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  it("shows only the server's message, and logs the call, status and code", async () => {
    const said = "Fix 1 problem first: unknown node type: e2e.no.such.type";
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ code: "failed_precondition", message: said }), { status: 400, headers: { "content-type": "application/json" } }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const e = await new Client("http://e").startRun({ workflow: "e2e-broken", graph: { nodes: [], wires: [] } as never, input: {} }).catch((x: unknown) => x);
    expect(errorText(e)).toBe(said);
    expect(warn).toHaveBeenCalledWith(`buffaflow.v1.EngineService/StartRun → 400 FailedPrecondition: ${said}`);
  });
  it("takes any other error's message as it is", () => {
    expect(errorText(new Error("plain"))).toBe("plain");
    expect(errorText("odd")).toBe("odd");
  });
});

describe("a Waiting on you card still loading", () => {
  const now = Date.UTC(2026, 11, 8, 15, 0);
  it("says no deadline until its view is back: the line only ever gains one", () => {
    const t = fillingTimes("answer", { updatedAt: now - 3600e3 }, now);
    expect(t).not.toMatch(/deadline/i);
    expect(t).toMatch(/waiting 1\sh/);
  });
  it("shows a deadline its row already has", () => {
    expect(fillingTimes("event", { updatedAt: now - 60e3, deadline: now + 2 * 3600e3 }, now)).toMatch(/· Times out in 2\sh/);
  });
  it("a timer shows its summary", () => {
    expect(fillingTimes("time", { updatedAt: now, summary: "week_later: waiting on time" }, now)).toBe("Week later: waiting on time");
  });
});

// the add-node list: the host decides sections, folders and their order; Buffaflow sorts nothing
describe("paletteTree", () => {
  const t = (name: string, kind: NodeTypeInfo["kind"], section?: string, group?: string, title?: string): NodeTypeInfo =>
    ({ name, kind, inputs: [], outputs: [], ...(section ? { section } : {}), ...(group ? { group } : {}), ...(title ? { title } : {}) });
  const host = [
    t("automation.manual", "event", "Core", "Start", "Run by hand"),
    t("spacesheep.record.find", "action", "Core", "Records", "Find a record"),
    t("zoom.meeting.find", "action", "Integrations", "Zoom", "Find a Zoom meeting"),
    t("automation.pr.merged", "event", "Integrations", "GitHub", "A pull request is merged"),
    t("github.issue.create", "action", "Integrations", "GitHub", "Create an issue"),
    t("flow.router", "flow", "Flow", "Flow"),
  ];
  it("keeps the host's order of sections, folders and types: Zoom before GitHub, as sent", () => {
    expect(paletteTree(host).map((s) => [s.section, s.folders.map((f) => [f.group, f.types.map((x) => x.name)])])).toEqual([
      ["Core", [["Start", ["automation.manual"]], ["Records", ["spacesheep.record.find"]]]],
      ["Integrations", [["Zoom", ["zoom.meeting.find"]], ["GitHub", ["automation.pr.merged", "github.issue.create"]]]],
      ["Flow", [["Flow", ["flow.router"]]]],
    ]);
  });
  it("a host with no sections or groups gets its kinds' folders, in its order", () => {
    expect(paletteTree([t("a.do", "action"), t("a.on", "event"), t("flow.wait", "flow")])).toEqual([
      { section: "", folders: [{ group: "Actions", types: [expect.objectContaining({ name: "a.do" })] }, { group: "Triggers", types: [expect.objectContaining({ name: "a.on" })] }, { group: "Flow", types: [expect.objectContaining({ name: "flow.wait" })] }] },
    ]);
  });
  it("a search keeps only the matches, by title, name, folder or section, and drops what's left empty", () => {
    const tree = paletteTree(host);
    expect(paletteFind(tree, "issue").map((s) => [s.section, s.folders.map((f) => f.types.map((x) => x.name))])).toEqual([["Integrations", [["github.issue.create"]]]]);
    expect(paletteFind(tree, "github").flatMap((s) => s.folders.flatMap((f) => f.types.map((x) => x.name)))).toEqual(["automation.pr.merged", "github.issue.create"]);
    expect(paletteFind(tree, "core run")[0]!.folders.map((f) => f.group)).toEqual(["Start"]);
    expect(paletteFind(tree, "  ")).toBe(tree);
    expect(paletteFind(tree, "nothing like it")).toEqual([]);
  });
});

// NodeType.section crosses the wire both ways, and an unset one stays unset
it("a node type's section survives the proto", async () => {
  const { nodeTypeToProto, nodeTypeFromProto } = await import("@buffaflow/core");
  const typ: NodeTypeInfo = { name: "github.issue.create", kind: "action", inputs: [], outputs: [], group: "GitHub", section: "Integrations" };
  expect(nodeTypeFromProto(nodeTypeToProto(typ))).toMatchObject({ group: "GitHub", section: "Integrations" });
  expect(nodeTypeFromProto(nodeTypeToProto({ ...typ, section: undefined }))).not.toHaveProperty("section");
});
