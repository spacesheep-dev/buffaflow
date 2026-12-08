// The Worker the bench runs on the TS core (ENGINE = "ts"): the real one, plus bench-host.ts.
export * from "../src/index.ts";
// RunObject: bench-host.ts's, which also says its deploy (it shadows the one export * gives).
export { BenchSteps, RunObject, default } from "./bench-host.ts";
