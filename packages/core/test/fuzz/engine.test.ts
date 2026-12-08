// Property tests of core's engine. Skipped until packages/core/src/index.ts exports createEngine.
// FUZZ_RUNS=500 for a longer search; a failure's shrunk case is saved in testdata/fuzz and replayed by regress.test.ts.

import { afterAll, describe, expect, it } from "vitest";
import { createEngine } from "./driver.ts";
import { raceStats } from "./engine.props.ts";
import { check, RACE_RUNS, RACE_SEED, RUNS } from "./props.ts";

const T = 600_000;

describe.skipIf(!createEngine)("engine properties", () => {
  it("valid router/for_each/join/wait graphs end as the oracle says, journal rules hold", () => check("runs-match-oracle"), T);
  it("signal and timer noise (dups, decoys, early, spurious and late wakes, restarts) changes nothing", () => check("noise-keeps-outcome"), T);
  it("a new engine before every call writes the same journal as one engine", () => check("restarts-are-invisible"), T);
  it("two engines racing on one store: only ConflictError, the journal stays valid, the run ends right", () => check("racing-engines", { numRuns: Math.max(20, Math.floor(RUNS / 2)) }), T);
  // The race property must actually race: the store has to have refused some appends. On a fixed seed, so the count
  // is the same every run: with the search's own seed it can be 0 by chance.
  it("the race property races: on a fixed seed the store refuses appends", async () => {
    const before = raceStats.storeConflicts;
    await check("racing-engines", { seed: RACE_SEED, numRuns: RACE_RUNS });
    expect(raceStats.storeConflicts - before, "no ConflictError in any racing run: the race property isn't racing").toBeGreaterThan(0);
  }, T);

  afterAll(() => {
    if (raceStats.runs > 0) console.log(`racing: ${raceStats.runs} runs, ${raceStats.storeConflicts} ConflictErrors from the store, ${raceStats.surfaced} reached a caller`);
  });
});
