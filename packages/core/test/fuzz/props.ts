// Runs a property, and when it fails keeps the shrunk counterexample under testdata/fuzz, so `regress.test.ts`
// replays it on every later run (and a person can read what broke without re-running the search).

import fc from "fast-check";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const FAILURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../../../testdata/fuzz");

/** FUZZ_RUNS=1000 pnpm test for a long search; FUZZ_SEED to repeat one. */
export const RUNS = Number(process.env.FUZZ_RUNS ?? 60);
const SEED = process.env.FUZZ_SEED === undefined ? undefined : Number(process.env.FUZZ_SEED);

/**
 * The seed for "is the race property racing". Every other search takes a new seed each run, and how often two engines
 * collide depends on it: over 25 seeds, 30 runs gave from 1 to 22 ConflictErrors, so with a random seed none at all
 * is possible, by chance. With this one the count is the same every time (10 on core, 11 on the model, when written).
 */
export const RACE_SEED = 1;
export const RACE_RUNS = 30;

export interface SavedFailure {
  property: string;
  seed: number;
  path: string;
  error: string;
  counterexample: unknown;
  at: string;
}

/** The properties by name, so a saved failure can be replayed by the same one. */
export const registry = new Map<string, () => fc.IAsyncPropertyWithHooks<any> | fc.IPropertyWithHooks<any>>();

export function define<P extends fc.IAsyncPropertyWithHooks<any> | fc.IPropertyWithHooks<any>>(name: string, make: () => P): () => P {
  registry.set(name, make);
  return make;
}

export async function check(name: string, params: fc.Parameters<any> = {}): Promise<void> {
  const make = registry.get(name);
  if (!make) throw new Error(`no property ${name}`);
  const details = await fc.check(make() as fc.IAsyncPropertyWithHooks<any>, { numRuns: RUNS, ...(SEED === undefined ? {} : { seed: SEED }), ...params });
  if (!details.failed) return;
  const message = (await fc.asyncDefaultReportMessage(details)) ?? "failed";
  if (details.counterexamplePath !== null && details.counterexample !== null) {
    const saved: SavedFailure = {
      property: name,
      seed: details.seed,
      path: details.counterexamplePath,
      error: String(details.errorInstance instanceof Error ? details.errorInstance.message : details.errorInstance).slice(0, 4000),
      counterexample: details.counterexample,
      at: new Date().toISOString(),
    };
    mkdirSync(FAILURES_DIR, { recursive: true });
    const file = join(FAILURES_DIR, `${name}-${details.seed}.json`);
    writeFileSync(file, JSON.stringify(saved, null, 2) + "\n");
    throw new Error(`${saved.error}\n\n${message}\n\nsaved: ${file}`);
  }
  throw new Error(message);
}

export function savedFailures(): { file: string; saved: SavedFailure }[] {
  let files: string[] = [];
  try {
    files = readdirSync(FAILURES_DIR).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  return files.sort().map((f) => ({ file: f, saved: JSON.parse(readFileSync(join(FAILURES_DIR, f), "utf8")) as SavedFailure }));
}

/** Replay one saved failure: the same seed and shrink path give the same counterexample. */
export async function replay(saved: SavedFailure): Promise<void> {
  const make = registry.get(saved.property);
  if (!make) throw new Error(`saved failure for unknown property ${saved.property}`);
  await fc.assert(make() as fc.IAsyncPropertyWithHooks<any>, { seed: saved.seed, path: saved.path, endOnFailure: true });
}
