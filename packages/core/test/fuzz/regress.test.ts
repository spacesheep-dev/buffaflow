// Every shrunk failure saved in testdata/fuzz, replayed by its seed and shrink path.
// Keep fixed cases so the same graph and event schedule remain covered.

import { describe, it } from "vitest";
import { createEngine } from "./driver.ts";
import "./engine.props.ts";
import "./harness.props.ts";
import "./model.props.ts";
import { replay, savedFailures } from "./props.ts";

const saved = savedFailures();

describe("saved fuzz failures", () => {
  it.skipIf(saved.length > 0)("none saved", () => {});
  for (const { file, saved: s } of saved) {
    const needsEngine = !s.property.startsWith("harness-") && !s.property.startsWith("model-");
    it.skipIf(needsEngine && !createEngine)(`${file}: ${s.error.split("\n")[0]?.slice(0, 100)}`, () => replay(s), 120_000);
  }
});
