import type { Clock, Limiter, Lock, RunId, RunStore, Timer } from "@graph-engine/core";

/**
 * Limits per node type, applied per scope. "*" is the default for types not named.
 * A type with no entry (and no "*") is unlimited.
 */
export type LimitConfig = Record<string, { concurrent?: number; perMinute?: number }>;

/** A Timer that a process drives: start() delivers due wakes to onWake until the returned stop is called. */
export interface PollingTimer extends Timer {
  start(onWake: (run: RunId) => void | Promise<void>, everyMs?: number): () => void;
}

/** What a store package hands an engine. The worker's Durable Object store may give only some of these. */
export interface Backend {
  store: RunStore;
  timer: Timer;
  lock: Lock;
  limiter: Limiter;
  close(): Promise<void>;
}

/** What the suite hands a target when it opens a fresh, empty backend for one test. */
export interface OpenContext {
  /** Real time plus an offset the test can move forward. Use it for timers and the limiter. */
  clock: Clock;
  limits: LimitConfig;
  /** Every wake the timer fires goes here. */
  onWake: (run: RunId) => void;
  /** Lock lease length, for stores whose locks expire (short in tests). */
  leaseMs: number;
}

/** One line a lock-holder child prints: `held <ms>` once inside withRun, `released <ms>` once out. */
export interface LockHolder {
  /** Resolves with the wall-clock ms the child printed for that line. */
  line(kind: "held" | "released"): Promise<number>;
  kill(): void;
  exited: Promise<number | null>;
}

export type Part = "store" | "timer" | "lock" | "limiter";

export interface ConformanceTarget {
  name: string;
  /** A fresh, empty backend for one test. Parts it doesn't have are skipped (list them in `skip`). */
  open(ctx: OpenContext): Promise<Partial<Backend> & { close(): Promise<void> }>;
  skip?: Part[];
  /**
   * The runs index is kept per scope and `listRuns` needs one (the Worker: an index object per scope). The list
   * tests then keep every row in one scope and always name it; listing across scopes is not tested.
   */
  listNeedsScope?: boolean;
  /**
   * Cross-process locks: start another process on the same database that takes withRun(run) and holds it for
   * holdMs (Infinity: until killed). Leave it out for stores that live in one process (memory, Durable Object).
   * Called after open(ctx), with the same ctx.
   */
  spawnLockHolder?(ctx: OpenContext, run: RunId, holdMs: number): LockHolder;
}
