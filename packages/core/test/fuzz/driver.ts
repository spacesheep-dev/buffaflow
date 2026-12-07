// Drives one run to its end the way Spacesheep and the timer would: start, then send each signal a waiting step
// asks for, move the clock to each wake-up and call wake, until the run ends or nothing more can happen.
// `Noise` varies how that delivery happens; none of it may change the outcome.

import fc from "fast-check";
import type { EngineApi, EngineOptions, JournalEntry, Json, RunId, Signal } from "../../src/index.ts";
import * as core from "../../src/index.ts";
import { FakeClock, FakeTimer, MemStore, MutexLock, ScriptedHost, SeqIds, type Gate, noGate } from "./doubles.ts";
import { facts, nodeFor } from "./journal.ts";
import type { Case } from "./graphs.ts";

export type CreateEngine = (opts: EngineOptions) => EngineApi;

/** core's createEngine, once it exists. */
export const createEngine: CreateEngine | undefined = (core as unknown as { createEngine?: CreateEngine }).createEngine;

export interface Noise {
  /** Send every signal twice, with the same id. */
  dupSignals: boolean;
  /** Before each real signal, one no step waits for. */
  decoys: boolean;
  /** Call wake twice per timer fire. */
  dupWakes: boolean;
  /** Call wake at these loop turns even though no timer is due. */
  spurious: number[];
  /** ms past each wake-up time the timer fires. */
  lateMs: number;
  /** A new engine (a deploy, a restart) before every call. */
  restart: boolean;
}

export const quiet: Noise = { dupSignals: false, decoys: false, dupWakes: false, spurious: [], lateMs: 0, restart: false };

export const noiseArb: fc.Arbitrary<Noise> = fc.record({
  dupSignals: fc.boolean(),
  decoys: fc.boolean(),
  dupWakes: fc.boolean(),
  spurious: fc.uniqueArray(fc.nat({ max: 30 }), { maxLength: 4 }),
  lateMs: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 120_000 })),
  restart: fc.boolean(),
});

export interface World {
  store: MemStore;
  clock: FakeClock;
  timer: FakeTimer;
  host: ScriptedHost;
  ids: SeqIds;
  appended: { run: RunId; entries: JournalEntry[] }[];
  opts(extra?: Partial<EngineOptions>): EngineOptions;
}

export function world(c: Case, gate: Gate = noGate): World {
  const clock = new FakeClock();
  const store = new MemStore(gate);
  const timer = new FakeTimer();
  const host = new ScriptedHost(c.plans, clock, gate);
  const ids = new SeqIds();
  const lock = new MutexLock();
  const appended: World["appended"] = [];
  return {
    store,
    clock,
    timer,
    host,
    ids,
    appended,
    opts: (extra) => ({
      store,
      timer,
      lock,
      clock,
      host,
      ids,
      onAppend: (run, entries) => appended.push({ run, entries: structuredClone(entries) }),
      ...extra,
    }),
  };
}

export interface Outcome {
  run: RunId;
  entries: JournalEntry[];
  /** How the driver stopped: the run ended, nothing left to deliver, or it ran out of turns. */
  stop: "ended" | "stuck" | "budget";
  signalsSent: Signal[];
  turns: number;
}

/** core's extra: resolves once the run has nothing in flight in this process (semantics.md 1.6). */
type Settles = { settled?: (run: RunId) => Promise<void> };

/**
 * Let an engine that works after its call returns finish: its settled(run), then until the journal stops growing
 * for a few ticks (for an engine without settled).
 */
export async function settle(store: MemStore, run: RunId, engine?: EngineApi): Promise<void> {
  await (engine as Settles | undefined)?.settled?.(run);
  let last = -1;
  let still = 0;
  for (let i = 0; i < 200 && still < 3; i++) {
    await new Promise((r) => setImmediate(r));
    const n = store.entries(run).length;
    still = n === last ? still + 1 : 0;
    last = n;
  }
}

export const startRequest = (c: Case) => ({ scope: "space_1", workflow: "wf_fuzz", graph: c.graph, input: { n: 1 } });

/** Drive a run to its end: a new one, or `existing` (picked up where other engines left it). */
export async function drive(c: Case, w: World, make: CreateEngine, noise: Noise = quiet, budget = 300, existing?: RunId, sigPrefix = "d"): Promise<Outcome> {
  let engine = make(w.opts());
  const api = () => (noise.restart ? (engine = make(w.opts())) : engine);
  const signalsSent: Signal[] = [];
  const handled = new Set<string>(); // waits already answered (or let go), by step
  let sigN = 0;
  const send = async (run: RunId, name: string, payload?: Json) => {
    const s: Signal = { id: `${sigPrefix}-${++sigN}`, name, ...(payload === undefined ? {} : { payload }) };
    if (noise.decoys) {
      const decoy: Signal = { id: `${sigPrefix}-decoy-${sigN}`, name: "nobody.waits.for.this", payload: { n: sigN } };
      signalsSent.push(decoy);
      await api().signal(run, decoy);
      await settle(w.store, run, engine);
    }
    signalsSent.push(s);
    await api().signal(run, s);
    await settle(w.store, run, engine);
    if (noise.dupSignals) {
      await api().signal(run, s);
      await settle(w.store, run, engine);
    }
  };

  const run = existing ?? (await api().start(startRequest(c))).run;
  await settle(w.store, run, engine);
  if (existing) {
    await api().wake(run);
    await settle(w.store, run, engine);
  }

  // Signals sent before their wait is reached: the journal must keep them until the step takes them.
  for (const [node, mode] of Object.entries(existing ? {} : c.waits)) {
    if (mode !== "early") continue;
    const nd = c.graph.nodes.find((x) => x.id === node);
    const name = nd?.values?.event;
    if (typeof name !== "string") throw new Error(`early wait ${node} has no event name`);
    await send(run, name);
  }

  let turns = 0;
  for (; turns < budget; turns++) {
    const entries = w.store.entries(run);
    const f = facts(entries);
    if (f.ended) return { run, entries, stop: "ended", signalsSent, turns };
    const before = entries.length;

    if (noise.spurious.includes(turns)) {
      await api().wake(run);
      await settle(w.store, run, engine);
    }

    // Answer each waiting step its plan says to answer.
    for (const [step, wait] of f.openWaits) {
      if (handled.has(step)) continue;
      const node = nodeFor(f, step);
      const mode = c.waits[node];
      if (wait.wait.on === "time" || !wait.wait.match) continue;
      if (wait.wait.on === "answer") {
        // A person's answer to an unknown outcome, or none (the 7-day timeout decides).
        handled.add(step);
        const decision = c.plans[node]?.unknown;
        if (decision && decision !== "silent") await send(run, wait.wait.match.name, { ...(wait.wait.match.where ?? {}), step, decision } as Json);
        continue;
      }
      if (mode === "timeout") {
        handled.add(step);
        continue;
      }
      if (mode === "early" && entries.some((e) => e.type === "signal_received" && e.signal.name === wait.wait.match?.name)) {
        handled.add(step); // its signal is in the journal already
        continue;
      }
      handled.add(step);
      await send(run, wait.wait.match.name, (wait.wait.match.where ?? undefined) as Json | undefined);
    }
    if (w.store.entries(run).length !== before) continue;

    // Nothing to send: let the timer fire.
    const at = w.timer.pending.get(run);
    if (at === undefined) {
      // A run may need a wake to pick up what it was sent; one more try, then it's stuck.
      await api().wake(run);
      await settle(w.store, run, engine);
      if (w.store.entries(run).length !== before) continue;
      return { run, entries: w.store.entries(run), stop: "stuck", signalsSent, turns };
    }
    w.timer.pending.delete(run);
    w.clock.advanceTo(at + noise.lateMs);
    await api().wake(run);
    await settle(w.store, run, engine);
    if (noise.dupWakes) {
      await api().wake(run);
      await settle(w.store, run, engine);
    }
    if (w.store.entries(run).length === before && !w.timer.pending.has(run)) {
      // A wake that changed nothing and set no new timer: try once more next turn, then stuck.
      await api().wake(run);
      await settle(w.store, run, engine);
      if (w.store.entries(run).length === before) return { run, entries: w.store.entries(run), stop: "stuck", signalsSent, turns };
    }
  }
  return { run, entries: w.store.entries(run), stop: "budget", signalsSent, turns };
}
