// The Worker built on the Rust core as wasm (ENGINE = "wasm", the default: `wrangler deploy`). The TS core isn't imported
// here or anywhere below, so it isn't in this build: bench/bundle.ts checks that.
import { useCore } from "./engine-core.ts";
import { wasmCore } from "./engine-wasm.ts";

useCore(wasmCore);

export * from "./worker.ts";
export { default } from "./worker.ts";
