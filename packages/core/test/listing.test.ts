// ListRuns with order "waiting": what the engine refuses before any store is asked, and the order's key.
// The stores' side (300 waiting runs, paged) is in packages/conformance.
import { describe, expect, it } from "vitest";
import { checkListQuery, compareWaiting, createEngine, createMemoryBackend, waitingKey, waitRank, type RunIndexRow } from "../src/index.ts";

describe("ListRuns: order waiting", () => {
  it("is refused with what it replaces, and its kind filter is refused without it", () => {
    expect(() => checkListQuery({ order: "waiting" })).not.toThrow();
    expect(() => checkListQuery({ order: "waiting", waitingOn: ["job"], scope: "s", workflow: "w", limit: 5, cursor: "c" })).not.toThrow();
    expect(() => checkListQuery({ order: "waiting", status: ["waiting"] })).toThrow(/leave out status/);
    expect(() => checkListQuery({ order: "waiting", before: 1 })).toThrow(/before/);
    expect(() => checkListQuery({ order: "waiting", failedFirst: true })).toThrow(/failedFirst/);
    expect(() => checkListQuery({ waitingOn: ["job"] })).toThrow(/needs order/);
    expect(() => checkListQuery({ order: "waiting", waitingOn: ["lunch" as "job"] })).toThrow(/lunch isn't one of answer, event, job, time/);
    expect(() => checkListQuery({ order: "newest" as "waiting" })).toThrow(/only order/);
  });

  it("is refused by the engine as an invalid request", async () => {
    const b = createMemoryBackend();
    const engine = createEngine({ ...b, host: { run: async () => ({ outputs: {} }) } });
    await expect(engine.listRuns({ order: "waiting", failedFirst: true })).rejects.toMatchObject({ code: "invalid" });
    expect(await engine.listRuns({ order: "waiting" })).toEqual({ runs: [] });
  });

  it("orders by kind, then deadline with none last, then the longest wait, then the id", () => {
    const row = (over: Partial<RunIndexRow>): RunIndexRow => ({ run: "r", scope: "s", workflow: "w", graphVersion: "", status: "waiting", startedAt: 0, updatedAt: 10, steps: 0, ...over });
    const before = (a: Partial<RunIndexRow>, b: Partial<RunIndexRow>) => compareWaiting(waitingKey(row(a)), waitingKey(row(b))) < 0;
    expect(before({ waitingOn: "answer" }, { waitingOn: "event", deadline: 1 })).toBe(true);
    expect(before({ waitingOn: "time", deadline: 5 }, { deadline: 1 })).toBe(true); // a row that doesn't say is last
    expect(before({ waitingOn: "job", deadline: 5 }, { waitingOn: "job" })).toBe(true);
    expect(before({ waitingOn: "job", updatedAt: 9 }, { waitingOn: "job", updatedAt: 10 })).toBe(true);
    expect(before({ waitingOn: "job", run: "a" }, { waitingOn: "job", run: "b" })).toBe(true);
    expect([waitRank("answer"), waitRank("event"), waitRank("job"), waitRank("time"), waitRank(undefined)]).toEqual([0, 1, 2, 3, 4]);
  });
});
