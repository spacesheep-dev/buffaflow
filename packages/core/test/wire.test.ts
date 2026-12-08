// Every contract type maps to its proto message and back. For the journal that is checked on every entry of every
// golden: to proto, through binary and through proto JSON, and back to the same format-1 line, byte for byte.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { fromBinary, fromJson, toBinary, toJson } from "@bufbuild/protobuf";
import { JournalEntrySchema, RunStepRequestSchema, RunStepResponseSchema, RunViewSchema, StartRunRequestSchema } from "@buffaflow/proto";
import { describe, expect, it } from "vitest";
import {
  durationFromProto, durationToProto, journalEntryFromProto, journalEntryToProto, listRunsFromProto, listRunsToProto, nodeTypeFromProto, nodeTypeToProto,
  runFixture, runViewFromProto, runViewToProto, startFromProto, startToProto, stepRequestFromProto, stepRequestToProto, stepResultFromProto,
  stepResultToProto, type Graph, type HostFile, type JournalEntry, type StepResult,
} from "../src/index.ts";

const root = fileURLToPath(new URL("../../../testdata/", import.meta.url));
const names = readdirSync(root + "golden").filter((f) => f.endsWith(".jsonl")).map((f) => f.slice(0, -6)).sort();
const fixture = (name: string) => ({
  name,
  graph: JSON.parse(readFileSync(`${root}graphs/${name}.json`, "utf8")) as Graph,
  host: JSON.parse(readFileSync(`${root}graphs/${name}.host.json`, "utf8")) as HostFile,
});

describe("wire: the journal", () => {
  it("has all 39 goldens", () => expect(names.length).toBe(39));

  let entries = 0;
  for (const name of names) {
    it(`${name}: every entry maps to proto and back, byte for byte`, () => {
      const lines = readFileSync(`${root}golden/${name}.jsonl`, "utf8").trimEnd().split("\n").slice(1);
      for (const line of lines) {
        const m = journalEntryToProto(JSON.parse(line) as JournalEntry);
        expect(JSON.stringify(journalEntryFromProto(m))).toBe(line);
        expect(JSON.stringify(journalEntryFromProto(fromBinary(JournalEntrySchema, toBinary(JournalEntrySchema, m))))).toBe(line);
        expect(JSON.stringify(journalEntryFromProto(fromJson(JournalEntrySchema, JSON.parse(JSON.stringify(toJson(JournalEntrySchema, m))))))).toBe(line);
        entries++;
      }
    });
  }
  it("covered every golden entry and every entry type", () => {
    expect(entries).toBe(630);
  });

  it("keeps what the goldens don't have: a trace, a null deadline, an actor on a reset", () => {
    const back = (e: JournalEntry) => journalEntryFromProto(fromBinary(JournalEntrySchema, toBinary(JournalEntrySchema, journalEntryToProto(e))));
    const each: JournalEntry[] = [
      { seq: 1, at: 5, type: "run_started", format: 1, run: "run_1", scope: "s", trace: { traceparent: "00-a-b-01", tracestate: "k=v" }, graph: { nodes: [{ id: "a", type: "t", values: { n: 1.5, deep: { list: [null, true, "x"] } }, refInputs: [{ name: "find.record", type: "record" }], label: "A", at: { x: 3, y: -4 } }], wires: [], version: "" }, input: null, actor: null, nodeTypes: {} },
      { seq: 2, at: 6, type: "step_waiting", step: "a", wait: { on: "answer", match: { name: "answer" }, timeout: "1.5s" }, deadline: null },
      { seq: 3, at: 7, type: "step_reset", step: "a", by: "reset", actor: { user: "u" } },
      { seq: 4, at: 8, type: "run_ended", status: "failed", reason: "why", outputs: { a: [1, 2] }, code: "step_failed" },
    ];
    for (const e of each) expect(JSON.stringify(back(e))).toBe(JSON.stringify(e));
  });
});

describe("wire: durations", () => {
  it("come back in the largest unit that divides them", () => {
    for (const d of ["30s", "1.5s", "5m", "366d", "1h", "90s", "250ms", "0s"]) {
      expect(durationFromProto(durationToProto(d))).toBe(d === "250ms" ? "0.25s" : d);
    }
    expect(durationFromProto(durationToProto("60s"))).toBe("1m");
    expect(() => durationToProto("soon")).toThrow(/not a duration/);
  });
});

describe("wire: views and calls", () => {
  for (const name of names) {
    it(`${name}: its run view, start and every host call map to proto and back`, async () => {
      const fx = fixture(name);
      const r = await runFixture(fx);
      const view = (await r.engine.getRun(r.run))!;
      expect(runViewFromProto(fromBinary(RunViewSchema, toBinary(RunViewSchema, runViewToProto(view))))).toEqual(view);
      expect(runViewFromProto(fromJson(RunViewSchema, JSON.parse(JSON.stringify(toJson(RunViewSchema, runViewToProto(view))))))).toEqual(view);

      const start = { scope: "space_test", workflow: name, graph: fx.graph, input: { a: 1 }, startKey: "k", actor: { user: "u" }, trace: { traceparent: "00-a-b-01" } };
      expect(startFromProto(fromBinary(StartRunRequestSchema, toBinary(StartRunRequestSchema, startToProto(start))))).toEqual(start);

      for (const call of r.host.calls) {
        expect(stepRequestFromProto(fromBinary(RunStepRequestSchema, toBinary(RunStepRequestSchema, stepRequestToProto(call))))).toEqual(call);
      }
    });
  }

  it("step results", () => {
    const each: StepResult[] = [
      { done: {} },
      { done: { outputs: { n: 1, s: "x" }, port: "yes" } },
      { wait: { on: "job", match: { name: "job.done", where: { job: "j1" } }, timeout: "1h", job: "j1" } },
      { wait: { on: "time", until: 1767225600000 } },
      { failed: { message: "no" } },
      { failed: { message: "no", retryable: false, unknownOutcome: true } },
      { failed: { message: "no", retryable: true } },
    ];
    for (const r of each) expect(stepResultFromProto(fromBinary(RunStepResponseSchema, toBinary(RunStepResponseSchema, stepResultToProto(r))))).toEqual(r);
  });

  it("list queries and node types", () => {
    const q = { scope: "s", workflow: "w", status: ["failed" as const, "waiting" as const], before: 1767225600000, limit: 20, cursor: "c", failedFirst: true };
    expect(listRunsFromProto(listRunsToProto(q))).toEqual(q);
    expect(listRunsFromProto(listRunsToProto({}))).toEqual({});
    const waiting = { scope: "s", order: "waiting" as const, waitingOn: ["answer" as const, "time" as const], limit: 20 };
    expect(listRunsFromProto(listRunsToProto(waiting))).toEqual(waiting);
    const t = { name: "x.y", kind: "action" as const, inputs: [{ name: "run", execution: true }, { name: "n", type: "number", required: true, description: "how many" }], outputs: [{ name: "then", execution: true }], timeout: "30s", version: "2", title: "When x", mayWait: [{ on: "answer" as const, timeout: "1d" }, { on: "job" as const }] };
    expect(nodeTypeFromProto(nodeTypeToProto(t))).toEqual(t);
    for (const effect of ["reads", "changes"] as const) {
      const e = { ...t, effect, group: "GitHub", contained: true };
      expect(nodeTypeFromProto(nodeTypeToProto(e))).toEqual(e);
    }
    expect(nodeTypeToProto(t).effect).toBe(0); // unset: NODE_EFFECT_UNSPECIFIED, and back to absent
  });
  it("a port's picker choices: label, detail and when, each optional part left out when unset", () => {
    const choices = [{ value: "ses_1", label: "buffaflow", detail: "on mac-m4", at: 1767225600123 }, { value: "ses_2", label: "loupe" }, { value: "tasks", label: "Tasks", for: { port: "space", value: "sp_1" } }];
    const t = { name: "s.message", kind: "action" as const, inputs: [{ name: "run", execution: true }, { name: "session", type: "session", choices }], outputs: [{ name: "then", execution: true }] };
    expect(nodeTypeFromProto(nodeTypeToProto(t))).toEqual(t);
    expect(nodeTypeToProto(t).inputs[1]!.choices[1]!.at).toBeUndefined();
    expect(nodeTypeFromProto(nodeTypeToProto({ ...t, inputs: [{ name: "session", type: "session", choices: [] }] })).inputs[0]).toEqual({ name: "session", type: "session" });
  });
});
