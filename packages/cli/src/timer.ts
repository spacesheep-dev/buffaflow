// Timers for a local process: wakes runs in this process, and passes each wake to a stored timer (when there is one)
// so a later `resume` or `dev` finds it.
import type { RunId, Timer } from "@graph-engine/core";

/** setTimeout's longest delay; longer waits re-arm. */
const MAX_DELAY = 2 ** 31 - 1;

export class LocalTimer implements Timer {
  private due = new Map<RunId, { at: number; handle: ReturnType<typeof setTimeout> | undefined }>();
  /** Called when a wake is due. Unset: wakes are only recorded (a short-lived command looks at nextAt). */
  onDue: ((run: RunId) => void) | undefined;
  stored: Timer | undefined;
  now: () => number;

  constructor(opts: { stored?: Timer; now?: () => number } = {}) {
    this.stored = opts.stored;
    this.now = opts.now ?? Date.now;
  }

  async wakeAt(run: RunId, at: number): Promise<void> {
    this.unarm(run);
    this.due.set(run, { at, handle: undefined });
    this.arm(run);
    await this.stored?.wakeAt(run, at);
  }

  async clear(run: RunId): Promise<void> {
    this.unarm(run);
    this.due.delete(run);
    await this.stored?.clear(run);
  }

  /** When this run next wakes, if it has a wake set in this process. */
  nextAt(run: RunId): number | undefined {
    return this.due.get(run)?.at;
  }

  /** Start calling `onDue`: arms every wake set so far. */
  start(onDue: (run: RunId) => void): void {
    this.onDue = onDue;
    for (const run of this.due.keys()) this.arm(run);
  }

  stop(): void {
    this.onDue = undefined;
    for (const run of this.due.keys()) this.unarm(run);
  }

  private arm(run: RunId): void {
    const entry = this.due.get(run);
    if (!entry || !this.onDue) return;
    const delay = Math.max(0, entry.at - this.now());
    entry.handle = setTimeout(
      () => {
        entry.handle = undefined;
        if (entry.at > this.now()) return this.arm(run);
        if (this.due.get(run) === entry) this.due.delete(run);
        this.onDue?.(run);
      },
      Math.min(delay, MAX_DELAY),
    );
    entry.handle.unref?.();
  }

  private unarm(run: RunId): void {
    const entry = this.due.get(run);
    if (entry?.handle) clearTimeout(entry.handle);
    if (entry) entry.handle = undefined;
  }
}
