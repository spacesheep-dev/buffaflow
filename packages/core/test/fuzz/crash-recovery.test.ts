import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import type { JournalEntry } from "../../src/contract.ts";
import { createCrashEngine, driveCrashScenario } from "./crash-drive.ts";
import { hostLedger, run, startRequest } from "./crash-scenario.ts";
import { CrashStore } from "./crash-store.ts";
import { InjectedAppendFailure } from "./fault-store.ts";
import type { AppendFault, AppendPhase, FaultMode } from "./fault-store.ts";

const worker = fileURLToPath(new URL("./crash-worker.ts", import.meta.url));
const expectedSteps = ["await_answer", "first", "last"];

async function interrupt(directory: string, fault: AppendFault): Promise<void> {
  if (fault.mode === "throw") {
    await expect(driveCrashScenario(directory, fault)).rejects.toBeInstanceOf(InjectedAppendFailure);
    return;
  }
  const child = spawnSync(process.execPath, [
    "--experimental-strip-types", worker, directory, String(fault.nth), fault.phase,
  ], { encoding: "utf8", timeout: 5_000, killSignal: "SIGKILL" });
  if (child.error) throw child.error;
  expect(child.signal, child.stderr || child.stdout).toBe("SIGKILL");
}

function hasHostResult(journal: JournalEntry[], step: string, resumed: boolean): boolean {
  return journal.some(entry => (
    entry.type === "step_done" || entry.type === "step_failed" || (!resumed && entry.type === "step_waiting")
  ) && entry.step === step);
}

const variants = [
  { mode: "throw", phase: "before" },
  { mode: "throw", phase: "after" },
  { mode: "kill", phase: "before" },
  { mode: "kill", phase: "after" },
] satisfies Array<{ mode: FaultMode; phase: AppendPhase }>;

describe.skipIf(!createCrashEngine)("recovery at every append", () => {
  test.each(variants)("$mode $phase each append", async ({ mode, phase }) => {
    const workspace = mkdtempSync(join(tmpdir(), "graph-crash-"));
    try {
      const baselineDir = join(workspace, "baseline");
      mkdirSync(baselineDir);
      const baseline = await driveCrashScenario(baselineDir);
      const expectedJournal = await baseline.store.read(run);
      const appendEnds = baseline.store.appendEnds;
      expect(appendEnds).toHaveLength(baseline.injection.attempts);
      const expectedIndex = await baseline.store.getIndex(run);
      const expectedKeys = expectedSteps.map(step => run + "/" + step);
      expect(expectedJournal.at(-1)).toMatchObject({ type: "run_ended", status: "done" });
      expect(expectedIndex).toMatchObject({ status: "done", workflow: startRequest.workflow });
      const baselineLedger = hostLedger(baselineDir);
      expect(Object.keys(baselineLedger).sort()).toEqual(expectedKeys);
      for (const step of expectedSteps) {
        expect(baselineLedger[run + "/" + step]).toMatchObject({
          startCalls: 1, resumeCalls: step === "await_answer" ? 1 : 0, effects: 1,
        });
      }

      const errors: Error[] = [];
      const repeated: string[] = [];
      for (let nth = 1; nth <= baseline.injection.attempts; nth++) {
        const directory = join(workspace, String(nth));
        mkdirSync(directory);
        try {
          await interrupt(directory, { nth, phase, mode });
          const interruptedStore = new CrashStore(directory, run);
          const interrupted = await interruptedStore.read(run);
          const committed = phase === "before" ? nth - 1 : nth;
          expect(interruptedStore.appendEnds).toEqual(appendEnds.slice(0, committed));
          expect(interrupted).toStrictEqual(expectedJournal.slice(0, appendEnds[committed - 1] ?? 0));
          const beforeWake = hostLedger(directory);
          const { store } = await driveCrashScenario(directory, undefined, true);
          const actual = await store.read(run);
          expect(actual).toStrictEqual(expectedJournal);
          const afterWake = hostLedger(directory);
          expect(Object.keys(afterWake).sort()).toEqual(expectedKeys);
          for (const step of expectedSteps) {
            const key = run + "/" + step;
            const entry = afterWake[key];
            expect(entry?.effects, key).toBe(1);
            const startCanRepeat = beforeWake[key]?.startCalls === 1 && !hasHostResult(interrupted, step, false);
            expect(entry?.startCalls, key).toBeGreaterThanOrEqual(1);
            expect(entry?.startCalls, key).toBeLessThanOrEqual(startCanRepeat ? 2 : 1);
            if (entry?.startCalls === 2) repeated.push(`${nth}:${step}:start`);
            if (step === "await_answer") {
              const resumeCanRepeat = beforeWake[key]?.resumeCalls === 1 && !hasHostResult(interrupted, step, true);
              expect(entry?.resumeCalls, key).toBeGreaterThanOrEqual(1);
              expect(entry?.resumeCalls, key).toBeLessThanOrEqual(resumeCanRepeat ? 2 : 1);
              if (entry?.resumeCalls === 2) repeated.push(`${nth}:${step}:resume`);
            } else {
              expect(entry?.resumeCalls, key).toBe(0);
            }
          }
          expect(await store.getIndex(run)).toEqual(expectedIndex);
          await expect(store.listRuns({ scope: startRequest.scope, workflow: startRequest.workflow }))
            .resolves.toEqual({ runs: [expectedIndex] });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          errors.push(new Error(`${mode} ${phase} append ${nth}: ${detail}`, { cause: error }));
        }
      }
      console.info(`${mode} ${phase}: ${baseline.injection.attempts} append boundaries, repeated host calls: ${repeated.join(", ") || "none"}`);
      if (errors.length) throw new AggregateError(errors, errors.map(error => error.message).join("\n"));
    } finally {
      rmSync(workspace, { force: true, recursive: true });
    }
  }, 45_000);
});
