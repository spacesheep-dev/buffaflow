import type { EngineCore } from "./engine-core.ts";

/**
 * The Rust core as wasm: `ENGINE = "wasm"` (`wrangler deploy --env wasm`). Not wired yet: crates/buffaflow-wasm's
 * Worker-facing API comes first (its README). Until then this build exists to measure the Worker without the TS core.
 */
const notYet = (what: string) => (): never => {
  throw new Error(`the wasm engine has no ${what} yet (crates/buffaflow-wasm/README.md)`);
};

export const wasmCore: EngineCore = {
  name: "wasm",
  createEngine: notYet("engine"),
  checkGraph: notYet("checkGraph"),
  flowNodeTypes: notYet("flowNodeTypes"),
  indexRow: notYet("indexRow"),
  holds: notYet("holds"),
  withoutChoices: notYet("withoutChoices"),
};
