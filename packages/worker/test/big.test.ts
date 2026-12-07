// Long journals and big payloads in the real Worker: every read is a page, and the pages add up to the journal.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { EVENTS_PAGE_MAX, type Graph, type JournalEntry } from "@graph-engine/core";
import { engine, runObject, sleep } from "./helpers.ts";

const http = (path: string) => engine.fetch(new Request(`https://engine${path}`));
const wire = (from: string, port: string, to: string) => ({ from: { node: from, port }, to: { node: to, port: "run" } });

/** ev -> each over `items` -> `steps` echoes of `value` an item. */
function loop(items: number, steps: number, value: string): Graph {
  const body = Array.from({ length: steps }, (_, i) => `b${i}`);
  return {
    version: "v1",
    nodes: [
      { id: "ev", type: "test.start" },
      { id: "each", type: "flow.for_each", values: { items: Array.from({ length: items }, (_, i) => i), concurrency: 20 } },
      ...body.map((id) => ({ id, type: "test.echo", values: { value } })),
    ],
    wires: [wire("ev", "then", "each"), wire("each", "each", body[0]!), ...body.slice(1).map((id, i) => wire(body[i]!, "then", id))],
  } as Graph;
}

/** Wait for the run to end without asking for its whole view each time. */
async function done(run: string, ms: number): Promise<{ lastSeq: number }> {
  for (const end = Date.now() + ms; ; await sleep(100)) {
    const st = await runObject(run).status();
    if (st.runStatus === "done") return { lastSeq: st.lastSeq };
    if (st.runStatus === "failed" || Date.now() > end) throw new Error(`${run} is ${st.runStatus ?? "not started"} at seq ${st.lastSeq}`);
  }
}

async function pagesOf(run: string): Promise<JournalEntry[][]> {
  const pages: JournalEntry[][] = [];
  for (let after = 0; ; ) {
    const page = (await engine.listRunEvents(run, after)) as JournalEntry[];
    if (!page.length) return pages;
    pages.push(page);
    after = page[page.length - 1]!.seq;
  }
}

describe("a journal of big payloads (12 KB in and out of every step)", () => {
  it("is read in pages bounded by bytes: events, the streamed export and a watch from the start all give every entry", async () => {
    const big = "x".repeat(12_000);
    const { run } = await engine.start({ scope: "space_big", graph: loop(300, 1, big), input: {} });
    const view = await done(run, 60_000);
    expect(view.lastSeq).toBeGreaterThan(900);

    // About 7 MB of entries: more than one page of 4 MB, though far under 5,000 entries.
    const pages = await pagesOf(run);
    expect(pages.length).toBeGreaterThan(1);
    const all = pages.flat();
    expect(all.map((e) => e.seq)).toEqual(Array.from({ length: view.lastSeq }, (_, i) => i + 1));
    for (const p of pages) expect(JSON.stringify(p).length).toBeLessThan(5 * 1024 * 1024);

    const res = await http(`/v1/runs/${run}/journal`);
    expect(res.status).toBe(200);
    const text = await res.text();
    const lines = text.trimEnd().split("\n");
    expect(JSON.parse(lines[0]!)).toEqual({ format: 1, run });
    expect(lines.length - 1).toBe(view.lastSeq);
    expect(text).toBe(await engine.exportJournal(run));

    const watched = await new Response((await engine.watchRun(run, 0)) as ReadableStream<Uint8Array>).text();
    expect(watched.trimEnd().split("\n").map((l) => (JSON.parse(l) as JournalEntry).seq)).toEqual(all.map((e) => e.seq));

    // The run finished with the values right, though its state kept none of them in memory.
    const last = all.filter((e) => e.type === "step_done" && e.step === "each[299].b0");
    expect(last[0]).toMatchObject({ outputs: { value: big } });
    await runObject(run).testAbort().catch(() => {});
    expect(((await engine.getRun(run)) as { index: { status: string } }).index.status).toBe("done");
  }, 90_000);
});

describe("a long journal", () => {
  it("listRunEvents gives EVENTS_PAGE_MAX entries at most; the pages are the whole journal", async () => {
    // The test Worker lets a scope start 300 steps a minute: this scope gets no such limit.
    const limiter = (env as unknown as { LIMITER: DurableObjectNamespace }).LIMITER.getByName("space_long") as unknown as { testSetLimits(json: string): Promise<void> };
    await limiter.testSetLimits(JSON.stringify({ "*": { concurrent: 20 } }));
    const { run } = await engine.start({ scope: "space_long", graph: loop(1300, 1, "v"), input: {} });
    const view = await done(run, 110_000);
    expect(view.lastSeq).toBeGreaterThan(EVENTS_PAGE_MAX);
    expect(((await engine.listRunEvents(run)) as JournalEntry[]).length).toBe(EVENTS_PAGE_MAX);
    expect(((await engine.listRunEvents(run, 0, 1_000_000)) as JournalEntry[]).length).toBe(EVENTS_PAGE_MAX);
    const pages = await pagesOf(run);
    expect(pages.map((p) => p.length).reduce((a, b) => a + b, 0)).toBe(view.lastSeq);
    const res = await http(`/v1/runs/${run}/journal`);
    expect((await res.text()).trimEnd().split("\n").length - 1).toBe(view.lastSeq);
  }, 120_000);

  it("the export of a run that doesn't exist is an error, not an empty stream", async () => {
    const res = await http(`/v1/runs/run_00000000000000000000000000/journal`);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(/no run/);
  });
});
