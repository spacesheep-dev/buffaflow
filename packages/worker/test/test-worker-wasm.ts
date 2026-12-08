// The Worker under test on the Rust core as wasm (ENGINE = "wasm"): the same suite as test-worker.ts, the same fake
// host and ledger, the same canned host for the goldens.
export * from "../src/index-wasm.ts";
export { default } from "../src/index-wasm.ts";
export { FakeSteps, Ledger } from "./fake-steps.ts";
import { cannedHost } from "@buffaflow/core";
import { useTestHosts } from "../src/run-object.ts";

useTestHosts(cannedHost);
