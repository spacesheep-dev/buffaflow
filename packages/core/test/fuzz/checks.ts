// A finished drive, held against the oracle, the journal rules and the host's log. Returns broken rules in words.

import { STORE_INLINE_LIMIT, type BlobRef, type EngineApi, type JournalEntry, type Json } from "../../src/index.ts";
import { T } from "./dialect.ts";
import type { Outcome, World } from "./driver.ts";
import { expect as oracle, type Case } from "./graphs.ts";
import { facts, journalProblems, nodeFor } from "./journal.ts";
import { outValue } from "./doubles.ts";

const isBlobRef = (v: unknown): v is BlobRef =>
  !!v && typeof v === "object" && typeof (v as BlobRef).blob === "string" && typeof (v as BlobRef).bytes === "number";

export interface CheckOptions {
  /** Hold host calls per attempt to exactly one (no restarts mid-step, no racing engines). */
  exactCalls: boolean;
}

export async function outcomeProblems(c: Case, w: World, o: Outcome, api: EngineApi, opt: CheckOptions): Promise<string[]> {
  const out = [...journalProblems(o.run, o.entries, c.graph), ...w.host.problems];
  const f = facts(o.entries);
  const want = oracle(c);

  // where it stopped
  if (o.stop === "budget") out.push(`still going after ${o.turns} turns`);
  if (!f.ended) out.push(`never ended (${o.stop}); should end ${want.status}${want.stoppedAt ? ` at ${want.stoppedAt}` : ""}`);
  else if (want.exact && f.ended.status !== want.status) out.push(`ended ${f.ended.status}, should be ${want.status}${want.stoppedAt ? ` (at ${want.stoppedAt})` : ""}`);
  else if (!want.exact && f.ended.status === "cancelled") out.push(`ended cancelled`);

  // what ran
  const got: Record<string, number> = {};
  for (const d of f.doneSteps) {
    const node = nodeFor(f, d.step);
    if (c.graph.nodes.find((n) => n.id === node)?.type === T.act) got[node] = (got[node] ?? 0) + 1;
  }
  const nodes = new Set([...Object.keys(got), ...Object.keys(want.done)]);
  for (const n of nodes) {
    const g = got[n] ?? 0;
    const e = want.done[n] ?? 0;
    if (want.exact ? g !== e : g > maxDone(c, n)) out.push(`${n} done ${g} times, expected ${want.exact ? e : `at most ${maxDone(c, n)}`}`);
  }

  // host calls per step: attempts 1..n, each once
  if (opt.exactCalls) {
    const bySteps = new Map<string, number[]>();
    for (const call of w.host.calls) bySteps.set(call.step, [...(bySteps.get(call.step) ?? []), call.attempt]);
    for (const [step, attempts] of bySteps) {
      const node = nodeFor(f, step);
      const n = want.calls[node];
      const plan = c.plans[node];
      if (n === undefined || plan?.wait) continue;
      if (!want.exact) continue;
      const expected = Array.from({ length: n }, (_, i) => i + 1);
      if (attempts.join() !== expected.join()) out.push(`${step}: host attempts [${attempts}], expected [${expected}]`);
    }
  }
  for (const call of w.host.calls) {
    const endSeq = f.ended?.seq;
    if (endSeq !== undefined && call.now > f.ended!.at) out.push(`host called for ${call.step} after the run ended`);
  }

  // a timed Wait waits at least its duration
  for (const d of f.doneSteps) {
    const secs = c.timed[nodeFor(f, d.step)];
    if (secs === undefined) continue;
    const w = o.entries.find((e) => e.type === "step_waiting" && e.step === d.step);
    if (!w) out.push(`#${d.seq} ${d.step}: a timed Wait done without step_waiting`);
    else if (d.at - w.at < secs * 1000) out.push(`#${d.seq} ${d.step}: waited ${d.at - w.at} ms of ${secs}s`);
  }

  // big values: a BlobRef in the journal, the value itself from getPayload
  for (const d of f.doneSteps) {
    const node = nodeFor(f, d.step);
    if (!c.plans[node]?.big) continue;
    if (!isBlobRef(d.outputs)) {
      const bytes = JSON.stringify(d.outputs).length;
      if (bytes > STORE_INLINE_LIMIT) out.push(`#${d.seq} ${d.step}: ${bytes} bytes of outputs inline, not a BlobRef`);
      continue;
    }
    const p = (await api.getPayload(o.run, d.seq)) as { out?: Json } | Json;
    const outv = p && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, Json>).out : undefined;
    if (outv !== outValue(node, true)) out.push(`#${d.seq} ${d.step}: getPayload doesn't give back the big output`);
  }

  // the read calls agree with the journal
  out.push(...(await readProblems(api, o)));
  return out;
}

/** Upper bound on step_done for a node when for_each runs items at once: every item, every time. */
function maxDone(c: Case, node: string): number {
  let best = 0;
  const walk = (items: Case["tree"], mult: number): void => {
    for (const it of items) {
      if (it.id === node || ("handler" in it && it.handler === node)) best = Math.max(best, mult);
      if (it.k === "router") it.branchesB.forEach((b) => walk(b, mult));
      if (it.k === "each") walk(it.bodyB, mult * it.n);
    }
  };
  walk(c.tree, 1);
  return best;
}

export async function readProblems(api: EngineApi, o: Outcome): Promise<string[]> {
  const out: string[] = [];
  const f = facts(o.entries);
  const events: JournalEntry[] = [];
  for (;;) {
    const page = await api.listRunEvents(o.run, events.length ? events[events.length - 1]!.seq : 0);
    if (!page.length) break;
    events.push(...page);
  }
  if (JSON.stringify(events) !== JSON.stringify(o.entries)) out.push(`listRunEvents differs from the store's journal (${events.length} vs ${o.entries.length})`);
  const view = await api.getRun(o.run);
  if (!view) return [...out, `getRun gives nothing`];
  if (view.lastSeq !== o.entries.length) out.push(`getRun.lastSeq ${view.lastSeq}, journal has ${o.entries.length}`);
  const st = view.index.status;
  if (f.ended && st !== f.ended.status) out.push(`index status ${st}, run_ended says ${f.ended.status}`);
  if (!f.ended && st !== "running" && st !== "waiting") out.push(`index status ${st} for a run that hasn't ended`);
  if (view.index.steps !== f.doneSteps.length) out.push(`index steps ${view.index.steps}, journal has ${f.doneSteps.length} step_done`);
  const listed = await api.listRuns({ scope: "space_1" });
  if (!listed.runs.some((r) => r.run === o.run)) out.push(`listRuns doesn't list the run`);
  const jsonl = (await api.exportJournal(o.run)).trim().split("\n");
  try {
    const head = JSON.parse(jsonl[0] ?? "") as { format?: number; run?: string };
    if (head.format !== 1 || head.run !== o.run) out.push(`exportJournal's first line is ${jsonl[0]?.slice(0, 80)}`);
    const rest = jsonl.slice(1).map((l) => JSON.parse(l) as JournalEntry);
    if (rest.length && rest.length !== o.entries.length) out.push(`exportJournal has ${rest.length} entries, journal ${o.entries.length}`);
  } catch (e) {
    out.push(`exportJournal isn't JSONL: ${(e as Error).message}`);
  }
  return out;
}
