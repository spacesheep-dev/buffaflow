import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { JournalEntry, RunIndexRow } from "@buffaflow/core";
import { deriveView } from "../mock/derive.ts";
import { fixtureRuns } from "../mock/fixtures.ts";
import {
  buildRows,
  buildScale,
  buildSegments,
  chipCounts,
  defaultRow,
  filterRuns,
  fmtDur,
  fmtOffset,
  isAsking,
  itemRanges,
  prettySummary,
  sortRuns,
  stepTitle,
  type Seg,
  laneItems,
  workflowLabel,
  workflowNames,
} from "../src/model.ts";

const S = 1000;
const M = 60 * S;
const D = 86_400_000;
const NOW = new Date("2026-12-07T11:00:00").getTime();
const runs = fixtureRuns(NOW);
const byWorkflow = (w: string) => runs.find((r) => r.workflow === w)!;

describe("formatting", () => {
  it("says durations the way the design does", () => {
    expect(fmtDur(180)).toBe("180\u00a0ms");
    expect(fmtDur(9800)).toBe("9.8\u00a0s");
    expect(fmtDur(60 * S)).toBe("60\u00a0s");
    expect(fmtDur(3 * M + 12 * S)).toBe("3\u00a0m\u00a012\u00a0s");
    expect(fmtDur(3 * D + 2 * 3_600_000)).toBe("3\u00a0d\u00a02\u00a0h");
    expect(fmtDur(D - 20 * S)).toBe("1\u00a0d"); // not "23 h 60 m"
    expect(fmtDur(59 * M + 50 * S)).toBe("59\u00a0m\u00a050\u00a0s");
    expect(fmtOffset(90 * S)).toBe("1\u00a0m\u00a030");
    expect(fmtOffset(0)).toBe("0\u00a0s");
  });
  it("writes item numbers as ranges", () => {
    expect(itemRanges([1, 2, 3, 4])).toBe("1–4");
    expect(itemRanges([5, 6, 8])).toBe("5, 6, 8");
    expect(itemRanges([9, 10, 11, 12, 1])).toBe("1, 9–12");
  });
});

describe("the engine's words", () => {
  it("names the step in a summary the way people do", () => {
    expect(prettySummary("each_commit[6].summarise: Timed out after 60 s")).toBe("Summarise 7: Timed out after 60 s");
    expect(prettySummary("fetch: HTTP 401: token expired")).toBe("Fetch: HTTP 401: token expired");
    expect(prettySummary("week_later: waiting on time")).toBe("Week later: waiting on time");
    expect(prettySummary("Cancelled by James")).toBe("Cancelled by James");
  });
  it("knows a step that asks a person after an unknown outcome", () => {
    const base = { node: "send", attempts: 1, status: "waiting" as const };
    expect(isAsking({ ...base, step: "send", waitingOn: { on: "answer", match: { name: "answer", where: { step: "send" } }, timeout: "7d" } })).toBe(true);
    expect(isAsking({ ...base, step: "ask", waitingOn: { on: "answer", match: { name: "answer" }, timeout: "2d" } })).toBe(false);
  });
});

describe("the runs list", () => {
  const rows: RunIndexRow[] = runs.map((r) => deriveView(r).index);
  it("puts the runs that need you (failed, waiting) first, then newest first", () => {
    const sorted = sortRuns(rows);
    const needs = (r: (typeof rows)[number]) => r.status === "failed" || r.status === "waiting";
    const firstNotFailed = sorted.findIndex((r) => !needs(r));
    expect(sorted.slice(0, firstNotFailed).every(needs)).toBe(true);
    expect(sorted.slice(firstNotFailed).some(needs)).toBe(false);
    const rest = sorted.slice(firstNotFailed);
    expect(rest.every((r, i) => i === 0 || rest[i - 1]!.startedAt >= r.startedAt)).toBe(true);
  });
  it("filters by chip, workflow and search, and counts what each chip would show", () => {
    const look = filterRuns(rows, { chip: "look", workflow: "", query: "" });
    expect(look.every((r) => r.status === "failed" || r.status === "waiting")).toBe(true);
    expect(filterRuns(rows, { chip: "all", workflow: "Daily reminder", query: "" })).toHaveLength(20);
    expect(filterRuns(rows, { chip: "all", workflow: "", query: "invoice" })).toHaveLength(1);
    const c = chipCounts(rows, { chip: "all", workflow: "", query: "" });
    expect(c.all).toBe(rows.length);
    expect(c.look).toBe(c.failed + c.waiting);
  });
  it("finds a run by its workflow's name too, and filters by id", () => {
    const names = workflowNames([{ id: "Daily reminder", name: "Morning nudge" }]);
    expect(filterRuns(rows, { chip: "all", workflow: "", query: "nudge" })).toHaveLength(0);
    expect(filterRuns(rows, { chip: "all", workflow: "", query: "nudge" }, names)).toHaveLength(20);
    expect(chipCounts(rows, { chip: "all", workflow: "", query: "nudge" }, names).all).toBe(20);
    expect(filterRuns(rows, { chip: "all", workflow: "Daily reminder", query: "" }, names)).toHaveLength(20);
  });
});

describe("a workflow's label", () => {
  const names = workflowNames([
    { id: "weekly-digest", name: "Weekly digest" },
    { id: "release" },
    { id: "blank", name: "  " },
  ]);
  it("is its name when the library gives one", () => {
    expect(workflowLabel("weekly-digest", names)).toBe("Weekly digest");
  });
  it("is its id with no name, a blank name, a workflow not in the list, or no library", () => {
    expect(workflowLabel("release", names)).toBe("release");
    expect(workflowLabel("blank", names)).toBe("blank");
    expect(workflowLabel("gone", names)).toBe("gone");
    expect(workflowLabel("weekly-digest")).toBe("weekly-digest");
    expect(workflowLabel("weekly-digest", workflowNames(undefined))).toBe("weekly-digest");
  });
  it("keeps only named workflows, trimmed", () => {
    expect([...workflowNames([{ id: "a", name: " A " }, { id: "b" }])]).toEqual([["a", "A"]]);
  });
});

describe("the timeline", () => {
  it("draws each try of a retried step, with the backoff between", () => {
    const run = byWorkflow("Release notes");
    const segs = buildSegments(run.entries, NOW).get("each_commit[6].summarise")!;
    expect(segs.map((g) => g.kind)).toEqual(["fail", "gap", "fail", "gap", "fail"]);
    expect(segs.filter((g) => g.kind === "fail").map((g) => g.to - g.from)).toEqual([60 * S, 60 * S, 60 * S]);
    expect(segs.filter((g) => g.kind === "fail").map((g) => g.attempt)).toEqual([1, 2, 3]);
  });

  it("counts a For each's items across all its body nodes (the real engine's journal)", () => {
    // buffaflow dev: 12 commits, 4 at once, each item Summarise then Join; commit 7 fails 3 times and the run fails
    const entries = readFileSync(new URL("./real-release-notes.jsonl", import.meta.url), "utf8")
      .split("\n")
      .filter((l) => l.startsWith('{"seq"'))
      .map((l) => JSON.parse(l) as JournalEntry);
    const run = { workflow: "Release notes", entries };
    const end = entries.at(-1)!.at;
    const rows = buildRows(deriveView(run), buildSegments(entries, end));
    // not overwritten by the Join rows: they are the same items
    expect(rows.find((r) => r.key === "each_commit")!.meta).toBe("8 ✓ 1 ✕ · 4 at once");
  });

  it("packs finished For-each items onto shared rows and gives a failed item its own", () => {
    const run = byWorkflow("Release notes");
    const view = deriveView(run);
    const rows = buildRows(view, buildSegments(run.entries, NOW));
    const loop = rows.find((r) => r.key === "each_commit")!;
    expect(loop.container).toBe(true);
    expect(loop.meta).toBe("11 ✓ 1 ✕ · 4 at once");
    // the For each step itself closed at once; its row shows its items: failed, spanning them
    expect(view.steps.find((s) => s.step === "each_commit")!.status).toBe("done");
    expect(loop.status).toBe("failed");
    expect(loop.span![1] - loop.span![0]).toBeGreaterThan(3 * M);
    // iterations (each_commit[3]) are bookkeeping, not rows
    expect(rows.some((r) => r.steps.some((s) => /\]$/.test(s.step)))).toBe(false);
    const items = rows.filter((r) => r.depth === 1);
    expect(items.flatMap((r) => r.steps)).toHaveLength(12);
    expect(items.length).toBeLessThanOrEqual(5); // 4 lanes of finished items + the failed one
    // a packed row names the items it ran one after another, so rows of the same size differ
    const packed = items.filter((r) => r.items && r.items.length > 1);
    expect(packed.length).toBeGreaterThan(0);
    for (const r of packed) expect(r.label).toBe(`Summarise · ${laneItems(r.items!)}`);
    expect(new Set(packed.map((r) => r.label)).size).toBe(packed.length);
    expect(items.flatMap((r) => r.items ?? []).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 8, 9, 10, 11, 12]);
    const failed = rows[defaultRow(rows)]!;
    expect(failed.label).toBe("Summarise 7 · 3 tries");
    expect(stepTitle(view, failed.steps[0]!)).toBe("Summarise · 7 of 12");
    expect(view.steps.find((s) => s.step === "each_commit")!.items).toBe(12);
    // nodes that never ran come last, once each
    expect(rows.slice(-4).map((r) => [r.key, r.status])).toEqual([
      ["join", "not_run"],
      ["draft", "not_run"],
      ["ask", "not_run"],
      ["post", "not_run"],
    ]);
  });

  it("is linear when nothing waits long", () => {
    const run = byWorkflow("Release notes");
    const segs = [...buildSegments(run.entries, NOW).values()].flat();
    const v = deriveView(run);
    const s = buildScale(segs, v.index.startedAt, v.index.endedAt!);
    expect(s.breaks).toEqual([]);
    expect(s.ticks.map((t) => t.label)).toEqual(["0\u00a0s", "30\u00a0s", "1\u00a0m", "1\u00a0m\u00a030", "2\u00a0m", "2\u00a0m\u00a030", "3\u00a0m"]);
    const mid = (v.index.startedAt + v.index.endedAt!) / 2;
    expect(s.x(mid)).toBeCloseTo(0.5, 2);
  });

  it("squashes waits of days behind break marks, longest first", () => {
    const run = byWorkflow("Onboard new member");
    const segs = [...buildSegments(run.entries, NOW).values()].flat();
    const v = deriveView(run);
    const s = buildScale(segs, v.index.startedAt, NOW);
    // the 3-day wait for the intro, and the day it has waited since
    expect(s.breaks.map((b) => b.label)).toEqual(["3\u00a0d\u00a02\u00a0h", "1\u00a0d"]);
    // the seconds of work either side of the first break get most of the width
    const firstWork = segs.filter((g) => g.kind === "done").map((g) => s.x(g.to));
    expect(Math.max(...firstWork) - s.x(v.index.startedAt)).toBeGreaterThan(0.5);
  });

  it("keeps a still-running attempt open until now", () => {
    const e: JournalEntry[] = [
      { seq: 1, at: 0, type: "run_started", format: 1, run: "run_x", scope: "s", graph: { nodes: [], wires: [], version: "1" }, input: null, nodeTypes: {} },
      { seq: 2, at: 100, type: "step_started", step: "a", node: "a", input: {}, key: "run_x/a", attempt: 1 },
    ];
    const seg = buildSegments(e, 5000).get("a")![0] as Seg;
    expect(seg).toMatchObject({ kind: "run", from: 100, to: 5000, open: true });
  });

  it("dims what came before a retry", () => {
    const run = byWorkflow("Invoice totals");
    const entries: JournalEntry[] = [
      ...run.entries,
      { seq: run.entries.length + 1, at: NOW, type: "step_reset", step: "fetch", by: "retry" },
      { seq: run.entries.length + 2, at: NOW, type: "step_started", step: "fetch", node: "fetch", input: {}, key: "k", attempt: 3 },
    ];
    const segs = buildSegments(entries, NOW + 500).get("fetch")!;
    expect(segs.filter((g) => g.old).length).toBe(3); // try 1, its backoff, try 2
    expect(segs.at(-1)).toMatchObject({ kind: "run", attempt: 3, open: true });
  });
});

describe("a step's title", () => {
  it("counts a For each's items from the loop's own count, the ones not started too", () => {
    const view = deriveView(byWorkflow("Release notes"));
    // only 3 of the 12 items started: "of 12" still, from the For each's items
    const started = (s: { step: string }) => !/^each_commit\[(\d+)\]/.test(s.step) || Number(s.step.match(/\[(\d+)\]/)![1]) < 3;
    const early = { ...view, steps: view.steps.filter(started) };
    const item = early.steps.find((s) => s.step === "each_commit[2].summarise")!;
    expect(stepTitle(early, item)).toBe("Summarise · 3 of 12");
    // an engine without the count: the items started so far
    const bare = { ...early, steps: early.steps.map((s) => (s.step === "each_commit" ? { ...s, items: undefined } : s)) };
    expect(stepTitle(bare, item)).toBe("Summarise · 3 of 3");
  });
});

describe("a packed lane's label", () => {
  it("names its items: a run as a range, else a list, cut when long", () => {
    expect(laneItems([1, 2])).toBe("items 1–2");
    expect(laneItems([3, 7, 11])).toBe("items 3, 7, 11");
    expect(laneItems([5, 4, 6, 7])).toBe("items 4–7");
    expect(laneItems([1, 5, 9, 13, 17, 21, 25])).toBe("items 1, 5, 9, 13… (7)");
  });
});
