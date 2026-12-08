// The engine properties on the fuzz model, so the generator, driver, oracle and checks are known to work and agree
// with docs/semantics.md as the model reads it. A failure here is a harness (or model) bug, not core's.

import { afterAll, describe, expect, it } from "vitest";
import { modelStats } from "./model.props.ts";
import { check, RACE_RUNS, RACE_SEED, RUNS } from "./props.ts";

const T = 600_000;

describe("engine properties on the fuzz model", () => {
  it("graphs end as the oracle says", () => check("model-runs-match-oracle"), T);
  it("signal and timer noise changes nothing", () => check("model-noise-keeps-outcome"), T);
  it("restarts are invisible", () => check("model-restarts-are-invisible"), T);
  it("racing engines", () => check("model-racing-engines", { numRuns: Math.max(20, Math.floor(RUNS / 2)) }), T);
  // On a fixed seed, so the count is the same every run: with the search's own seed it can be 0 by chance.
  it("the race property races: on a fixed seed the store refuses appends", async () => {
    const before = modelStats.storeConflicts;
    await check("model-racing-engines", { seed: RACE_SEED, numRuns: RACE_RUNS });
    expect(modelStats.storeConflicts - before, "the race property isn't racing").toBeGreaterThan(0);
  }, T);
  afterAll(() => {
    if (modelStats.runs > 0) console.log(`model racing: ${modelStats.runs} runs, ${modelStats.storeConflicts} ConflictErrors from the store, ${modelStats.surfaced} reached a caller`);
  });
});
