// What every journal must be, whatever the graph: the contract's rules, checked entry by entry.
// Returns the broken rules in words (empty: fine), so a failing property says which one and where.

import { JOURNAL_FORMAT, type Graph, type JournalEntry, type RunId, type StepId } from "../../src/index.ts";
import { isFlow, nodeOfStep } from "./dialect.ts";

type E<T extends JournalEntry["type"]> = Extract<JournalEntry, { type: T }>;

export interface JournalFacts {
  started: E<"run_started"> | undefined;
  ended: E<"run_ended"> | undefined;
  /** step -> its node id (from step_started, else from the step id). */
  nodeOf: Map<StepId, string>;
  doneSteps: E<"step_done">[];
  /** steps waiting now: no answer, timeout, failure or done after their step_waiting */
  openWaits: Map<StepId, E<"step_waiting">>;
  /** steps parked for a person: step_failed with then.ask and nothing after */
  asks: Set<StepId>;
}

export function facts(entries: JournalEntry[]): JournalFacts {
  const f: JournalFacts = { started: undefined, ended: undefined, nodeOf: new Map(), doneSteps: [], openWaits: new Map(), asks: new Set() };
  for (const e of entries) {
    switch (e.type) {
      case "run_started":
        f.started ??= e;
        break;
      case "run_ended":
        f.ended = e;
        break;
      case "step_started":
        f.nodeOf.set(e.step, e.node);
        f.asks.delete(e.step);
        break;
      case "step_waiting":
        f.openWaits.set(e.step, e);
        break;
      case "signal_taken":
      case "step_timed_out":
        f.openWaits.delete(e.step);
        break;
      case "step_done":
        f.doneSteps.push(e);
        f.openWaits.delete(e.step);
        f.asks.delete(e.step);
        break;
      case "step_failed":
        f.openWaits.delete(e.step);
        if ("ask" in e.then) f.asks.add(e.step);
        break;
      case "step_reset":
        f.openWaits.delete(e.step);
        f.asks.delete(e.step);
        break;
    }
  }
  return f;
}

export function nodeFor(f: JournalFacts, step: StepId): string {
  return f.nodeOf.get(step) ?? nodeOfStep(step);
}

export function journalProblems(run: RunId, entries: JournalEntry[], graph?: Graph): string[] {
  const out: string[] = [];
  const say = (e: JournalEntry | undefined, msg: string) => out.push(e ? `#${e.seq} ${e.type}: ${msg}` : msg);
  if (entries.length === 0) return ["empty journal"];

  // numbering and order
  entries.forEach((e, i) => {
    if (e.seq !== i + 1) say(e, `seq ${e.seq} at position ${i + 1} (gap or repeat)`);
    const prev = entries[i - 1];
    if (prev && e.at < prev.at) say(e, `time goes back (${e.at} < ${prev.at})`);
  });
  const first = entries[0]!;
  if (first.type !== "run_started") say(first, "the first entry is not run_started");
  else {
    if (first.format !== JOURNAL_FORMAT) say(first, `format ${first.format}`);
    if (first.run !== run) say(first, `run ${first.run}, not ${run}`);
  }
  entries.slice(1).forEach((e) => e.type === "run_started" && say(e, "a second run_started"));
  const endAt = entries.findIndex((e) => e.type === "run_ended");
  if (endAt >= 0 && endAt !== entries.length - 1) say(entries[endAt], `${entries.length - 1 - endAt} entries after run_ended`);

  const g = graph ?? (first.type === "run_started" ? first.graph : undefined);
  const typeOf = new Map(g?.nodes.map((n) => [n.id, n.type]) ?? []);
  const maxAttempts = new Map(g?.nodes.map((n) => [n.id, n.retry?.maxAttempts ?? 1]) ?? []);

  // per step
  const lastAttempt = new Map<StepId, number>();
  const done = new Set<StepId>();
  const waiting = new Map<StepId, E<"step_waiting">>();
  const retryAt = new Map<StepId, number>();
  const asked = new Set<StepId>();
  const answered = new Set<StepId>(); // asked, then a person's answer taken
  const received = new Set<string>();
  const taken = new Set<string>();
  const nextOwed = new Map<StepId, number>(); // a step named in some `next`, not yet seen
  let stopped: JournalEntry | undefined; // a runFails entry: nothing may start after it

  for (const e of entries) {
    if (g && e.type === "step_started" && !typeOf.has(e.node)) say(e, `node ${e.node} is not in the pinned graph`);
    switch (e.type) {
      case "step_started": {
        nextOwed.delete(e.step);
        if (stopped) say(e, `starts after the run failed at #${stopped.seq}`);
        if (done.has(e.step)) say(e, `${e.step} starts again after step_done, with no step_reset`);
        if (asked.has(e.step)) say(e, `${e.step} retried after an unknown outcome, with no answer or reset`);
        const prev = lastAttempt.get(e.step) ?? 0;
        if (e.attempt !== prev + 1 && e.attempt !== prev) say(e, `${e.step} attempt ${e.attempt} after ${prev}`);
        const ra = retryAt.get(e.step);
        if (ra !== undefined && e.at < ra) say(e, `${e.step} retried at ${e.at}, before its retryAt ${ra}`);
        lastAttempt.set(e.step, e.attempt);
        const max = maxAttempts.get(e.node);
        // A person's "retry" answer to an unknown outcome is an attempt past the budget, by design.
        if (max !== undefined && e.attempt > max && !answered.has(e.step)) say(e, `${e.step} attempt ${e.attempt} > maxAttempts ${max}`);
        if (e.key !== `${run}/${e.step}`) say(e, `key ${e.key} is not "<run>/<step>"`);
        break;
      }
      case "step_done": {
        nextOwed.delete(e.step);
        if (done.has(e.step)) say(e, `${e.step} done twice`);
        const node = nodeOfStep(e.step);
        const type = typeOf.get(node);
        if (type && !isFlow(type) && !lastAttempt.has(e.step)) say(e, `${e.step} done with no step_started`);
        done.add(e.step);
        waiting.delete(e.step);
        asked.delete(e.step);
        for (const s of e.next) if (!done.has(s)) nextOwed.set(s, e.seq);
        break;
      }
      case "step_waiting":
        nextOwed.delete(e.step);
        if (done.has(e.step)) say(e, `${e.step} waits after it is done`);
        if (e.wait.on !== "time" && !e.wait.timeout) say(e, `a wait on ${e.wait.on} with no timeout`);
        if (e.deadline === null && e.wait.on !== "time") say(e, `a wait with no deadline`);
        waiting.set(e.step, e);
        break;
      case "step_failed": {
        nextOwed.delete(e.step);
        if (done.has(e.step)) say(e, `${e.step} fails after it is done`);
        waiting.delete(e.step);
        const t = e.then;
        if ("retryAt" in t) {
          if (t.retryAt < e.at) say(e, `retryAt ${t.retryAt} before now ${e.at}`);
          retryAt.set(e.step, t.retryAt);
          const max = maxAttempts.get(nodeOfStep(e.step)) ?? maxAttempts.get(e.step);
          if (max !== undefined && e.attempt >= max) say(e, `retry scheduled after attempt ${e.attempt} of ${max}`);
        }
        if ("ask" in t) asked.add(e.step);
        else asked.delete(e.step);
        if ("runFails" in t) stopped = e;
        if ("port" in t) for (const s of t.next) nextOwed.set(s, e.seq);
        break;
      }
      case "signal_received":
        if (received.has(e.signal.id)) say(e, `signal ${e.signal.id} recorded twice`);
        received.add(e.signal.id);
        break;
      case "signal_taken": {
        if (!received.has(e.signalId)) say(e, `takes ${e.signalId}, never received`);
        if (taken.has(e.signalId)) say(e, `signal ${e.signalId} taken twice`);
        taken.add(e.signalId);
        if (!waiting.has(e.step)) say(e, `${e.step} takes a signal while not waiting`);
        waiting.delete(e.step);
        if (asked.delete(e.step)) answered.add(e.step);
        break;
      }
      case "step_timed_out": {
        const w = waiting.get(e.step);
        asked.delete(e.step);
        if (!w) say(e, `${e.step} times out while not waiting`);
        else if (w.deadline !== null && e.at < w.deadline) say(e, `${e.step} timed out at ${e.at}, before its deadline ${w.deadline}`);
        waiting.delete(e.step);
        for (const s of e.next) nextOwed.set(s, e.seq);
        break;
      }
      case "step_reset":
        done.delete(e.step);
        asked.delete(e.step);
        lastAttempt.delete(e.step);
        retryAt.delete(e.step);
        waiting.delete(e.step);
        break;
      case "run_ended":
        if (e.status === "done") {
          if (waiting.size) say(e, `done with steps still waiting: ${[...waiting.keys()].join(", ")}`);
          if (asked.size) say(e, `done with steps waiting on a person: ${[...asked].join(", ")}`);
          if (nextOwed.size) say(e, `done, but ${[...nextOwed.keys()].join(", ")} were made ready and never ran`);
        }
        if (e.status === "failed" && !stopped && !entries.some((x) => x.type === "step_failed")) say(e, `failed with no step_failed`);
        break;
    }
  }
  return out;
}
