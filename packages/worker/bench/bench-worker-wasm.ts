// The Worker the bench runs on the Rust core as wasm (ENGINE = "wasm"): the real one, plus bench-host.ts.
export * from "../src/index-wasm.ts";
export { BenchSteps, default } from "./bench-host.ts";
