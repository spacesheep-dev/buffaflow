import type { RunStore } from "../../src/contract.ts";

export type AppendPhase = "before" | "after";
export type FaultMode = "throw" | "kill";

export interface AppendFault {
  nth: number;
  phase: AppendPhase;
  mode: FaultMode;
}

export class InjectedAppendFailure extends Error {
  constructor(attempt: number, phase: AppendPhase) {
    super(`Injected failure ${phase} append ${attempt}`);
  }
}

/** Forward the whole store contract and inject one fault around an atomic append. */
export function faultStore(inner: RunStore, fault?: AppendFault) {
  if (fault && (!Number.isSafeInteger(fault.nth) || fault.nth < 1)) {
    throw new RangeError("The append number must be a positive integer");
  }

  let attempts = 0;
  let fired = false;

  function inject(phase: AppendPhase, attempt: number): void {
    if (fault?.nth !== attempt || fault.phase !== phase) return;
    fired = true;
    if (fault.mode === "kill") process.kill(process.pid, "SIGKILL");
    throw new InjectedAppendFailure(attempt, phase);
  }

  const append: RunStore["append"] = async (run, entries, expectSeq) => {
    const attempt = ++attempts;
    inject("before", attempt);
    const seq = await inner.append(run, entries, expectSeq);
    inject("after", attempt);
    return seq;
  };

  const store = new Proxy(inner, {
    get(target, property) {
      if (property === "append") return append;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  return {
    store,
    get attempts() { return attempts; },
    get fired() { return fired; },
  };
}
