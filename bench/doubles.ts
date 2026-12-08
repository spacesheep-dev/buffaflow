// Deterministic stand-ins for what the engine is handed: a host that answers at once, a clock the driver moves, a
// timer that only records, an in-process lock, and sortable ids. The store is the thing being measured, so it is
// never a double: it comes from the core (memory) or store-sqlite.

import type { Clock, Host, Ids, Json, Lock, RunId, StepRequest, StepResult, Timer } from "../packages/core/src/contract.ts";
import { BENCH_TYPES } from "./graphs.ts";

/** Answers every bench.step at once with its input; bench.wait parks on a person's answer for a year. */
export class BenchHost implements Host {
  calls = 0;
  async runStep(req: StepRequest): Promise<StepResult> {
    this.calls++;
    if (req.node.type === "bench.wait") {
      return { wait: { on: "answer", match: { name: "answer", where: { step: req.step } }, timeout: "366d" } };
    }
    if (req.node.type === "bench.start") return { done: { outputs: { items: (req.input.items ?? []) as Json } } };
    const n = (req.input.n ?? 0) as Json;
    return { done: { outputs: req.input.doc === undefined ? { n } : { n, doc: req.input.doc } } };
  }
  nodeType(name: string) {
    return BENCH_TYPES[name];
  }
}

export class StepClock implements Clock {
  t: number;
  constructor(start = Date.UTC(2026, 11, 7)) {
    this.t = start;
  }
  now(): number {
    return this.t;
  }
}

/** Keeps the one wake per run; the driver fires it. */
export class RecordingTimer implements Timer {
  due = new Map<RunId, number>();
  async wakeAt(run: RunId, at: number): Promise<void> {
    this.due.set(run, at);
  }
  async clear(run: RunId): Promise<void> {
    this.due.delete(run);
  }
}

/** One writer per run inside this process: a promise chain per run. */
export class ProcessLock implements Lock {
  #tails = new Map<RunId, Promise<unknown>>();
  async withRun<T>(run: RunId, fn: () => Promise<T>): Promise<T> {
    const prev = this.#tails.get(run) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.#tails.set(run, tail);
    try {
      return await next;
    } finally {
      if (this.#tails.get(run) === tail) this.#tails.delete(run);
    }
  }
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** "run_" + 26 chars, sortable: a counter, so ids are the same on every bench run. */
export class CountingIds implements Ids {
  #n = 0;
  run(): RunId {
    let n = ++this.#n;
    let s = "";
    for (let i = 0; i < 26; i++) {
      s = CROCKFORD[n % 32] + s;
      n = Math.floor(n / 32);
    }
    return `run_${s}`;
  }
}
