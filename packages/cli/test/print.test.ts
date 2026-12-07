import { describe, expect, it } from "vitest";
import type { JournalEntry } from "@graph-engine/core";
import { JournalPrinter, runTable } from "../src/print.ts";
import { formatDuration, parseArgs, parseDuration, ulid } from "../src/util.ts";
import { inferNodeTypes } from "../src/types.ts";
import { scaffold } from "../src/scaffold.ts";

const t0 = new Date(2026, 11, 7, 14, 3, 22, 51).getTime();

describe("JournalPrinter", () => {
  it("prints one line per entry with its time, and a step's duration when it's done", () => {
    const lines: string[] = [];
    const p = new JournalPrinter((l) => lines.push(l), { color: false }, () => t0);
    const entries: JournalEntry[] = [
      { seq: 1, at: t0, type: "run_started", format: 1, run: "run_X", scope: "local", graph: { version: "3", nodes: [{ id: "a", type: "t" }], wires: [] }, input: {}, nodeTypes: {} },
      { seq: 2, at: t0 + 10, type: "step_started", step: "send", node: "send", input: {}, key: "run_X/send", attempt: 1 },
      { seq: 3, at: t0 + 1510, type: "step_failed", step: "send", attempt: 1, message: "rate limited", then: { retryAt: t0 + 2510 } },
      { seq: 4, at: t0 + 2600, type: "step_done", step: "send", outputs: { sent: true }, port: "then", next: [] },
      { seq: 5, at: t0 + 2600, type: "step_waiting", step: "ok", wait: { on: "answer", match: { name: "answer", where: { step: "ok" } }, timeout: "1d" }, deadline: t0 + 86_400_000 },
      { seq: 6, at: t0 + 2700, type: "run_ended", status: "done", outputs: { n: 1 } },
    ];
    for (const e of entries) p.print(e);
    expect(lines).toHaveLength(6);
    expect(lines[0]).toBe("14:03:22.051  run run_X started: 1 node, graph 3");
    expect(lines[1]).toMatch(/^14:03:22\.061  ▶ send +started$/);
    expect(lines[2]).toContain("✗ send");
    expect(lines[2]).toContain("rate limited; retry at 14:03:24.561");
    expect(lines[3]).toMatch(/✓ send +done  2\.6s  \{"sent":true\}$/);
    expect(lines[4]).toContain('waits on answer "answer" {"step":"ok"}, gives up 2026-12-08 14:03:22.051');
    expect(lines[5]).toContain('■ run done  {"n":1}');
  });

  it("colours only when asked", () => {
    const lines: string[] = [];
    new JournalPrinter((l) => lines.push(l), { color: true }).print({ seq: 9, at: t0, type: "run_ended", status: "failed", reason: "x" });
    expect(lines[0]).toContain("\x1b[");
  });
});

describe("runTable", () => {
  it("says what to do with no runs, else one row each", () => {
    expect(runTable([])).toContain("no runs yet");
    const table = runTable([{ run: "run_1", scope: "l", workflow: "", graphVersion: "1", status: "failed", startedAt: t0, endedAt: t0 + 61_000, updatedAt: t0, steps: 2, summary: "send: boom" }], t0);
    expect(table.split("\n")[1]).toMatch(/^run_1 +failed +- +2 +14:03:22\.051 +1m1s +send: boom$/);
  });
});

describe("util", () => {
  it("parses and formats durations", () => {
    expect(parseDuration("1.5s")).toBe(1500);
    expect(parseDuration("200ms")).toBe(200);
    expect(parseDuration("2d")).toBe(172_800_000);
    expect(() => parseDuration("soon")).toThrow("not a duration");
    expect(formatDuration(340)).toBe("340ms");
    expect(formatDuration(90_061_000)).toBe("1d1h");
  });

  it("makes sortable ULIDs", () => {
    const a = ulid(1000), b = ulid(2000);
    expect(a).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(a < b).toBe(true);
  });

  it("parses flags", () => {
    expect(parseArgs(["g.json", "--input", "x.json", "--json", "--db=a.sqlite", "--", "--literal"], ["json"])).toEqual({
      positional: ["g.json", "--literal"],
      flags: { input: "x.json", json: true, db: "a.sqlite" },
    });
  });
});

describe("new", () => {
  it("scaffolds a graph whose host types read right and whose fixtures cover every host node", () => {
    const { graph, fixtures } = scaffold("hello");
    const kinds = Object.fromEntries(inferNodeTypes(graph).map((t) => [t.name, t.kind]));
    expect(kinds).toEqual({ "demo.start": "event", "demo.greet": "action", "demo.ask_person": "action", "demo.notify": "action" });
    for (const n of graph.nodes) if (!n.type.startsWith("flow.") && n.type !== "demo.start") expect(fixtures.steps?.[n.id]).toBeDefined();
  });
});
