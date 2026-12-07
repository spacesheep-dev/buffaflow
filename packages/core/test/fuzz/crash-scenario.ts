import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { EngineApi, EngineOptions, Graph, NodeTypeInfo, Signal, StepResult } from "../../src/contract.ts";
import { CrashStore, readJson, writeJson } from "./crash-store.ts";
import { faultStore } from "./fault-store.ts";
import type { AppendFault } from "./fault-store.ts";

export const run = "run_00000000000000000000000001";
export const graph = JSON.parse(readFileSync(
  new URL("../../../../testdata/fuzz/crash/crash-recovery.json", import.meta.url),
  "utf8",
)) as Graph;

const now = 1_700_000_000_000;
const signal: Signal = { id: "fixed-answer", name: "confirmed", payload: { code: 42 } };

interface Invocation {
  startCalls: number;
  resumeCalls: number;
  effects: number;
  result: StepResult;
}

export function hostLedger(directory: string): Record<string, Invocation> {
  return readJson(join(directory, "host.json"), {});
}

function nodeType(name: string): NodeTypeInfo | undefined {
  const then = { name: "then", execution: true };
  if (name === "test.crash.trigger") {
    return { name, kind: "event", inputs: [], outputs: [then] };
  }
  if (name === "test.crash.effect" || name === "test.crash.wait") {
    return {
      name,
      kind: "action",
      inputs: [{ name: "run", execution: true }],
      outputs: [then, { name: "failed", execution: true }, { name: "value" }],
    };
  }
}

export function crashScenario(directory: string, fault?: AppendFault) {
  const store = new CrashStore(directory, run);
  const injection = faultStore(store, fault);
  const ledger = hostLedger(directory);
  const options: EngineOptions = {
    store: injection.store,
    clock: { now: () => now },
    ids: { run: () => run },
    timer: { async wakeAt() {}, async clear() {} },
    lock: { withRun: async (_run, fn) => fn() },
    host: {
      nodeType,
      async runStep(req) {
        const cached = ledger[req.key];
        if (req.resume) {
          if (!cached || !("signal" in req.resume) || req.resume.signal.id !== signal.id) {
            throw new Error(`Unexpected resume for ${req.key}`);
          }
          cached.resumeCalls++;
          writeJson(join(directory, "host.json"), ledger);
          return { done: { outputs: { value: req.resume.signal.payload ?? null } } };
        }
        if (cached) {
          cached.startCalls++;
          writeJson(join(directory, "host.json"), ledger);
          return cached.result;
        }
        const result: StepResult = req.node.type === "test.crash.wait"
          ? { wait: { on: "event", match: { name: signal.name }, timeout: "30s" } }
          : { done: { outputs: { value: req.step } } };
        ledger[req.key] = { startCalls: 1, resumeCalls: 0, effects: 1, result };
        writeJson(join(directory, "host.json"), ledger);
        return result;
      },
    },
  };
  return { options, injection, store };
}

export const startRequest = { scope: "crash-test", workflow: "append-crash", graph };

export function deliverAnswer(engine: Pick<EngineApi, "signal">) {
  return engine.signal(run, signal);
}
