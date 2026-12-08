// The Worker the bench runs on the Rust core as wasm (ENGINE = "wasm"): the real one, plus bench-host.ts.
export * from "../src/index-wasm.ts";
// RunObject: bench-host.ts's, which also says its deploy (it shadows the one export * gives).
export { BenchSteps, RunObject, default } from "./bench-host.ts";
