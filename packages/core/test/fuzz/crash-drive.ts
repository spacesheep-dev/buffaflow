import * as core from "../../src/index.ts";
import type { EngineApi, EngineOptions, RunId } from "../../src/contract.ts";
import { crashScenario, deliverAnswer, run, startRequest } from "./crash-scenario.ts";
import type { AppendFault } from "./fault-store.ts";

type CreateEngine = (options: EngineOptions) => EngineApi & { settled(run: RunId): Promise<void> };
export const createCrashEngine = (core as { createEngine?: CreateEngine }).createEngine;

export async function driveCrashScenario(directory: string, fault?: AppendFault, restart = false) {
  if (!createCrashEngine) throw new Error("The crash matrix requires core's createEngine");
  const scenario = crashScenario(directory, fault);
  const engine = createCrashEngine(scenario.options);
  const journal = await scenario.store.read(run);

  // A failure before run_started leaves no run to wake. The caller can resubmit start.
  if (journal.length === 0) {
    await engine.start(startRequest);
    await engine.settled(run);
  }
  if (restart) {
    await engine.wake(run);
    await engine.settled(run);
  }
  // If the input did not commit, the sender resubmits it after restart.
  if (!journal.some(entry => entry.type === "signal_received")) {
    await deliverAnswer(engine);
    await engine.settled(run);
  }
  return scenario;
}
