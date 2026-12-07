// The harness's own tests: these run today, without an engine.

import { describe, it } from "vitest";
import "./harness.props.ts";
import { check } from "./props.ts";

describe("fuzz harness", () => {
  it("the generator makes only valid graphs, and the oracle counts only their nodes", () => check("harness-graphs-valid", { numRuns: 500 }));
  it("the journal checker catches each broken rule", () => check("harness-journal-checker-bites", { numRuns: 100 }));
  it("the store double lets exactly one of racing appends win, the rest get ConflictError", () => check("harness-store-refuses-races", { numRuns: 200 }));
});
