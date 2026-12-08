// The Worker the bench runs on the TS core (ENGINE = "ts"): the real one, plus bench-host.ts.
export * from "../src/index.ts";
export { BenchSteps, default } from "./bench-host.ts";
