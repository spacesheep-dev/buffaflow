// Properties of the harness itself, so a green engine run means something: the generator only makes valid graphs,
// the journal checker catches broken journals, and the store double refuses racing appends like a real store.

import fc from "fast-check";
import { ConflictError, JOURNAL_FORMAT, type Graph, type JournalEntry, type NewEntry } from "../../src/index.ts";
import { MemStore, type Gate } from "./doubles.ts";
import { buildGraph, expect as oracle, graphProblems, treeArb } from "./graphs.ts";
import { journalProblems } from "./journal.ts";
import { define } from "./props.ts";

export const graphsValid = define("harness-graphs-valid", () =>
  fc.property(treeArb(3), (tree) => {
    const c = buildGraph(tree);
    const problems = graphProblems(c.graph);
    if (problems.length) throw new Error(problems.join("\n"));
    const want = oracle(c);
    for (const [node, n] of Object.entries(want.done)) {
      if (!c.graph.nodes.some((x) => x.id === node)) throw new Error(`oracle counts ${node}, not in the graph`);
      if (!(n >= 1)) throw new Error(`oracle count ${n} for ${node}`);
    }
  }),
);

// ---------- a small valid journal, and ways to break it ----------

const RUN = "run_00000000000000000000000001";
const graph: Graph = {
  nodes: [
    { id: "start", type: "test.start" },
    { id: "a1", type: "test.act", retry: { maxAttempts: 2 } },
    { id: "w2", type: "flow.wait", values: { event: "go", timeout: "10m" } },
  ],
  wires: [
    { from: { node: "start", port: "then" }, to: { node: "a1", port: "run" } },
    { from: { node: "a1", port: "then" }, to: { node: "w2", port: "run" } },
  ],
  version: "v1",
};

export function validJournal(): JournalEntry[] {
  const t = 1_000;
  const k = (s: string) => `${RUN}/${s}`;
  const e: NewEntry[] = [
    { type: "run_started", at: t, format: JOURNAL_FORMAT, run: RUN, scope: "s", graph, input: {}, nodeTypes: {} },
    { type: "step_started", at: t, step: "start", node: "start", input: {}, key: k("start"), attempt: 1 },
    { type: "step_done", at: t, step: "start", outputs: {}, port: "then", next: ["a1"] },
    { type: "step_started", at: t, step: "a1", node: "a1", input: {}, key: k("a1"), attempt: 1 },
    { type: "step_failed", at: t + 1, step: "a1", attempt: 1, message: "flaky", then: { retryAt: t + 1001 } },
    { type: "step_started", at: t + 1001, step: "a1", node: "a1", input: {}, key: k("a1"), attempt: 2 },
    { type: "step_done", at: t + 1002, step: "a1", outputs: { out: "x" }, port: "then", next: ["w2"] },
    { type: "step_started", at: t + 1002, step: "w2", node: "w2", input: {}, key: k("w2"), attempt: 1 },
    { type: "step_waiting", at: t + 1002, step: "w2", wait: { on: "event", match: { name: "go" }, timeout: "10m" }, deadline: t + 601_002 },
    { type: "signal_received", at: t + 2000, signal: { id: "s1", name: "go" } },
    { type: "signal_taken", at: t + 2000, signalId: "s1", step: "w2" },
    { type: "step_done", at: t + 2000, step: "w2", outputs: { signal: "s1" }, port: "then", next: [] },
    { type: "run_ended", at: t + 2000, status: "done" },
  ];
  return e.map((x, i) => ({ ...x, seq: i + 1 }) as JournalEntry);
}

const renumber = (j: JournalEntry[]) => j.map((e, i) => ({ ...e, seq: i + 1 }) as JournalEntry);
const at = (j: JournalEntry[], type: string, nth = 0) => j.filter((e) => e.type === type)[nth]!;

/** Each breaks one rule. */
export const mutations: Record<string, (j: JournalEntry[]) => JournalEntry[]> = {
  "gap in seq": (j) => j.filter((e) => e.seq !== 4).map((e) => e),
  "repeated seq": (j) => [...j.slice(0, 3), j[2]!, ...j.slice(3)],
  "done twice": (j) => renumber([...j.slice(0, 7), j[6]!, ...j.slice(7)]),
  "time goes back": (j) => j.map((e) => (e.seq === 6 ? { ...e, at: 0 } : e)),
  "entry after run_ended": (j) => renumber([...j, { ...j[1]!, type: "step_started" } as JournalEntry]),
  "signal taken twice": (j) => renumber([...j.slice(0, 11), j[10]!, ...j.slice(11)]),
  "taken but never received": (j) => renumber(j.filter((e) => e.type !== "signal_received")),
  "retried before retryAt": (j) => j.map((e) => (e === at(j, "step_started", 2) ? { ...e, at: 1_500 } : e)),
  "attempt over maxAttempts": (j) => j.map((e) => (e === at(j, "step_started", 2) ? { ...e, attempt: 3 } : e)),
  "wrong key": (j) => j.map((e) => (e.type === "step_started" && e.step === "a1" ? { ...e, key: "other" } : e)),
  "done while still waiting": (j) => renumber(j.filter((e) => e.type !== "signal_taken" && e.type !== "signal_received" && !(e.type === "step_done" && e.step === "w2"))),
  "first entry not run_started": (j) => renumber(j.slice(1)),
  "newer format": (j) => j.map((e) => (e.type === "run_started" ? { ...e, format: JOURNAL_FORMAT + 1 } : e)),
  "next never ran": (j) => j.map((e) => (e.type === "step_done" && e.step === "w2" ? { ...e, next: ["zz"] } : e)),
};

export const checkerBites = define("harness-journal-checker-bites", () =>
  fc.property(fc.constantFrom(...Object.keys(mutations)), (name) => {
    const ok = journalProblems(RUN, validJournal(), graph);
    if (ok.length) throw new Error(`the valid journal fails: ${ok.join("; ")}`);
    const bad = journalProblems(RUN, mutations[name]!(validJournal()), graph);
    if (bad.length === 0) throw new Error(`"${name}" passes the checker`);
  }),
);

// ---------- the store double under racing appends ----------

export const storeRefusesRaces = define("harness-store-refuses-races", () =>
  fc.asyncProperty(fc.scheduler(), fc.integer({ min: 2, max: 5 }), fc.nat({ max: 3 }), async (s, writers, pre) => {
    const gate: Gate = (label) => s.schedule(Promise.resolve(), label);
    const store = new MemStore(gate);
    const entry = (i: number): NewEntry => ({ type: "signal_received", at: i, signal: { id: `x${i}`, name: "n" } });
    for (let i = 0; i < pre; i++) await s.waitFor(store.append(RUN, [entry(i)], i));
    const results = await s.waitFor(
      Promise.allSettled(Array.from({ length: writers }, (_, w) => store.append(RUN, [entry(100 + w), entry(200 + w)], pre))),
    );
    const won = results.filter((r) => r.status === "fulfilled");
    if (won.length !== 1) throw new Error(`${won.length} writers won at seq ${pre}`);
    if ((won[0] as PromiseFulfilledResult<number>).value !== pre + 2) throw new Error(`winner got ${(won[0] as PromiseFulfilledResult<number>).value}`);
    for (const r of results) {
      if (r.status === "fulfilled") continue;
      const e = r.reason;
      if (!(e instanceof ConflictError) || e.expected !== pre || e.actual !== pre + 2) throw new Error(`loser threw ${String(e)}`);
    }
    const seqs = store.entries(RUN).map((e) => e.seq);
    if (seqs.join() !== Array.from({ length: pre + 2 }, (_, i) => i + 1).join()) throw new Error(`seqs ${seqs}`);
    if (store.conflicts !== writers - 1) throw new Error(`conflicts ${store.conflicts}`);
  }),
);
