// The engine's properties. Each takes a generated tree of router / for_each / join / wait blocks, builds its graph,
// runs it on core's createEngine with the doubles, and holds the result to the oracle and the journal rules.

import fc from "fast-check";
import { ConflictError, type EngineApi, type JournalEntry, type RunId } from "../../src/index.ts";
import { outcomeProblems } from "./checks.ts";
import { OpenLock, noGate, type Gate } from "./doubles.ts";
import { createEngine, drive, noiseArb, quiet, settle, startRequest, world, type CreateEngine, type Noise, type Outcome } from "./driver.ts";
import { buildGraph, treeArb, type Case } from "./graphs.ts";
import { facts, journalProblems, nodeFor } from "./journal.ts";
import { define } from "./props.ts";

const coreEngine: CreateEngine = (opts) => {
  if (!createEngine) throw new Error("packages/core/src/index.ts has no createEngine yet");
  return createEngine(opts);
};

export interface RaceStats {
  runs: number;
  storeConflicts: number;
  surfaced: number;
}

function brief(entries: JournalEntry[]): string {
  return entries
    .map((e) => {
      const step = "step" in e ? ` ${e.step}` : "";
      const port = e.type === "step_done" ? ` →${e.port} [${e.next.join(",")}]` : "";
      const then = e.type === "step_failed" ? ` ${JSON.stringify(e.then)}` : "";
      const sig = e.type === "signal_received" ? ` ${e.signal.id}:${e.signal.name}` : e.type === "signal_taken" ? ` ${e.signalId}` : "";
      const end = e.type === "run_ended" ? ` ${e.status} ${e.reason ?? ""}` : "";
      return `  #${e.seq} +${e.at - (entries[0]?.at ?? 0)}ms ${e.type}${step}${port}${then}${sig}${end}`;
    })
    .join("\n");
}

function verdict(problems: string[], c: Case, o: Outcome): void {
  if (problems.length === 0) return;
  throw new Error(
    `${problems.length} broken:\n- ${problems.join("\n- ")}\n\ngraph: ${c.graph.nodes.map((n) => `${n.id}:${n.type}`).join(" ")}\n` +
      `wires: ${c.graph.wires.map((w) => `${w.from.node}.${w.from.port}->${w.to.node}.${w.to.port}`).join(" ")}\n` +
      `journal (${o.stop}):\n${brief(o.entries)}`,
  );
}

type Op = "wakeA" | "wakeB" | "signalA" | "signalB";
const roundArb = fc.record({
  advance: fc.boolean(),
  ops: fc.array(fc.constantFrom<Op>("wakeA", "wakeB", "signalA", "signalB"), { minLength: 1, maxLength: 3 }),
});


/**
 * The engine properties for one engine: core's (no prefix) or the fuzz model's ("model-"). Returns the race stats
 * the racing property fills in.
 */
export function engineProps(prefix: string, make: CreateEngine): RaceStats {
  const stats: RaceStats = { runs: 0, storeConflicts: 0, surfaced: 0 };
  // 1. Any valid graph, delivered cleanly, does what the oracle says, and every rule of the journal holds.
  define(`${prefix}runs-match-oracle`, () =>
    fc.asyncProperty(treeArb(2), async (tree) => {
      const c = buildGraph(tree);
      const w = world(c);
      const o = await drive(c, w, make);
      verdict(await outcomeProblems(c, w, o, make(w.opts()), { exactCalls: true }), c, o);
    }),
  );

  // 2. Duplicate and stray signals, early signals, duplicate, spurious and late wakes, restarts between calls:
  //    none of it changes what runs, and the host still sees each attempt once.
  define(`${prefix}noise-keeps-outcome`, () =>
    fc.asyncProperty(treeArb(2), noiseArb, async (tree, noise: Noise) => {
      const c = buildGraph(tree);
      const w = world(c);
      const o = await drive(c, w, make, noise);
      const problems = await outcomeProblems(c, w, o, make(w.opts()), { exactCalls: true });
      if (noise.dupSignals) {
        const ids = o.entries.flatMap((e) => (e.type === "signal_received" ? [e.signal.id] : []));
        if (new Set(ids).size !== ids.length) problems.push(`a signal id recorded twice`);
      }
      verdict(problems, c, o);
    }),
  );

  // 3. Replay is a pure function of the journal: a run with a new engine before every call writes the very same
  //    journal, entry for entry, as one engine that kept its memory, and asks the host the same things.
  define(`${prefix}restarts-are-invisible`, () =>
    fc.asyncProperty(treeArb(2), async (tree) => {
      const c = buildGraph(tree);
      const w1 = world(c);
      const o1 = await drive(c, w1, make, quiet);
      const w2 = world(c);
      const o2 = await drive(c, w2, make, { ...quiet, restart: true });
      const problems: string[] = [];
      const a = JSON.stringify(o1.entries);
      const b = JSON.stringify(o2.entries);
      if (a !== b) {
        const i = o1.entries.findIndex((e, k) => JSON.stringify(e) !== JSON.stringify(o2.entries[k]));
        problems.push(`journals differ from #${i + 1}: ${JSON.stringify(o1.entries[i])?.slice(0, 200)} vs ${JSON.stringify(o2.entries[i])?.slice(0, 200)}`);
      }
      const calls = (x: typeof w1) => x.host.calls.map((h) => `${h.step}#${h.attempt}`).join(" ");
      if (calls(w1) !== calls(w2)) problems.push(`host calls differ:\n  one engine: ${calls(w1)}\n  restarts:   ${calls(w2)}`);
      verdict(problems, c, o2);
    }),
  );

  // 4. Two engines, no lock between them, one store: fast-check's scheduler interleaves every store and host call.
  //    A call may lose (ConflictError) but never corrupts: the journal keeps every rule, and once one engine carries
  //    the run on alone it ends as the oracle says.
  define(`${prefix}racing-engines`, () =>
    fc.asyncProperty(treeArb(2), fc.scheduler(), fc.array(roundArb, { minLength: 1, maxLength: 6 }), async (tree, s, rounds) => {
      const c = buildGraph(tree);
      const gate: Gate = (label) => s.schedule(Promise.resolve(), label);
      const w = world(c, gate);
      const lock = new OpenLock();
      const engines: EngineApi[] = [make(w.opts({ lock })), make(w.opts({ lock }))];
      const surfaced: unknown[] = [];
      const caught = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => void surfaced.push(e));
      const settledAll = (run: RunId) =>
        Promise.all(engines.map((e) => caught((e as { settled?: (r: RunId) => Promise<void> }).settled?.(run) ?? Promise.resolve())));

      const started = await s.waitFor(engines[0]!.start(startRequest(c)));
      const run = started.run;
      await s.waitFor(settledAll(run));
      const sentFor = new Set<string>();
      let n = 0;

      for (const round of rounds) {
        const f = facts(w.store.entries(run));
        if (f.ended) break;
        // Move time only when no wait is still owed its signal: a deadline passing first would change the outcome.
        const owed = [...f.openWaits].some(([step, wt]) => {
          const node = nodeFor(f, step);
          if (wt.wait.on === "time" || c.waits[node] === "timeout") return false;
          return wt.wait.on !== "answer" || (c.plans[node]?.unknown ?? "silent") !== "silent";
        });
        const at = w.timer.pending.get(run);
        if (round.advance && !owed && at !== undefined) w.clock.advanceTo(at);
        const ops = round.ops.map((op) => {
          const e = engines[op.endsWith("A") ? 0 : 1]!;
          if (op.startsWith("wake")) return caught(e.wake(run));
          // the first waiting step not yet sent its signal (a time wait or a "timeout" plan gets none)
          for (const [step, wt] of f.openWaits) {
            const mode = c.waits[nodeFor(f, step)];
            const decision = c.plans[nodeFor(f, step)]?.unknown;
            if (sentFor.has(step) || !wt.wait.match || wt.wait.on === "time" || mode === "timeout") continue;
            if (wt.wait.on === "answer" && (!decision || decision === "silent")) continue;
            sentFor.add(step);
            const payload = wt.wait.on === "answer" ? { ...(wt.wait.match.where ?? {}), step, decision: decision ?? "skip" } : (wt.wait.match.where ?? {});
            return caught(e.signal(run, { id: `race-${++n}`, name: wt.wait.match.name, payload }));
          }
          return caught(e.wake(run));
        });
        await s.waitFor(Promise.all(ops));
        await s.waitFor(settledAll(run));
      }
      await s.waitIdle();

      const problems: string[] = [];
      for (const e of surfaced) if (!(e instanceof ConflictError)) problems.push(`a racing call threw ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`);
      problems.push(...journalProblems(run, w.store.entries(run), c.graph).map((p) => `while racing: ${p}`));
      stats.runs++;
      stats.storeConflicts += w.store.conflicts;
      stats.surfaced += surfaced.length;

      // One engine, honest lock, carries it on to the end.
      w.store.gate = noGate;
      w.host.gate = noGate;
      const o = await drive(c, w, make, quiet, 300, run, "after");
      problems.push(...(await outcomeProblems(c, w, o, make(w.opts()), { exactCalls: false })));
      // Racing engines may both call the host for one attempt (the key makes it safe); never for a closed step.
      verdict(problems, c, o);
    }),
  );
  return stats;
}

/** core's createEngine (skipped while it doesn't exist). */
export const raceStats = engineProps("", coreEngine);

export { settle };
