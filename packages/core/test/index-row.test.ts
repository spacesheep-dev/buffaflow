// A waiting run's row says its soonest deadline, so a list of waiting runs can order by it without reading each
// run. The same cases as crates/buffaflow-core/tests/index_row.rs.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { indexRowOf, replay, type JournalEntry } from "../src/index.ts";

const root = fileURLToPath(new URL("../../../testdata/golden/", import.meta.url));
/** A golden journal's entries up to `seq`, each changed by `edit`. */
const upTo = (name: string, seq: number, edit: (e: JournalEntry) => JournalEntry = (e) => e) =>
  readFileSync(`${root}${name}.jsonl`, "utf8").split("\n").slice(1).filter(Boolean).map((l) => JSON.parse(l) as JournalEntry).filter((e) => e.seq <= seq).map(edit);
const row = (entries: JournalEntry[]) => indexRowOf(replay(entries)!);

describe("a run's row: deadline", () => {
  it("is the waiting step's deadline", () => {
    expect(row(upTo("approval_times_out", 5))).toMatchObject({ status: "waiting", summary: "ask: waiting on answer", deadline: 1767484800000 });
    expect(row(upTo("wait_time", 7))).toMatchObject({ status: "waiting", deadline: 1767229200000 });
  });

  it("is the soonest of the steps it waits on, whichever the summary names", () => {
    const sooner = (e: JournalEntry) => (e.type === "step_waiting" && e.step === "laptop" ? { ...e, deadline: 1767227400000 } : e);
    expect(row(upTo("cancel_reaches_jobs", 11, sooner))).toMatchObject({ status: "waiting", summary: "box: waiting on job", deadline: 1767227400000 });
  });

  it("is unset when no waiting step has one", () => {
    const none = (e: JournalEntry) => (e.type === "step_waiting" ? { ...e, deadline: null } : e);
    const r = row(upTo("cancel_reaches_jobs", 11, none));
    expect(r.status).toBe("waiting");
    expect("deadline" in r).toBe(false);
  });

  it("is unset while it runs and once it has ended", () => {
    expect("deadline" in row(upTo("cancel_reaches_jobs", 9))).toBe(false); // box waits, laptop and quick still run
    expect("deadline" in row(upTo("approval_times_out", 6))).toBe(false); // timed out: the step carries on
    expect("deadline" in row(upTo("cancel_reaches_jobs", 14))).toBe(false);
  });
});

describe("a run's row: waitingOn", () => {
  it("is what the waiting step waits on", () => {
    expect(row(upTo("approval_times_out", 5)).waitingOn).toBe("answer");
    expect(row(upTo("wait_time", 7)).waitingOn).toBe("time");
    expect(row(upTo("cancel_reaches_jobs", 11)).waitingOn).toBe("job");
  });

  it("is the first of answer, event, job, time among the steps it waits on, whichever the summary names", () => {
    const asks = (e: JournalEntry) => (e.type === "step_waiting" && e.step === "laptop" ? { ...e, wait: { ...e.wait, on: "answer" as const } } : e);
    expect(row(upTo("cancel_reaches_jobs", 11, asks))).toMatchObject({ status: "waiting", summary: "box: waiting on job", waitingOn: "answer" });
    const sleeps = (e: JournalEntry) => (e.type === "step_waiting" && e.step === "box" ? { ...e, wait: { ...e.wait, on: "time" as const } } : e);
    expect(row(upTo("cancel_reaches_jobs", 11, sleeps))).toMatchObject({ summary: "box: waiting on time", waitingOn: "job" });
  });

  it("is unset while it runs and once it has ended", () => {
    expect("waitingOn" in row(upTo("cancel_reaches_jobs", 9))).toBe(false);
    expect("waitingOn" in row(upTo("approval_times_out", 6))).toBe(false);
    expect("waitingOn" in row(upTo("cancel_reaches_jobs", 14))).toBe(false);
  });
});
