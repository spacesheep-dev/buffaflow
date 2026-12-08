// The Worker under test: the real one, plus the fake host and its ledger.
export * from "../src/index.ts";
export { default } from "../src/index.ts";
export { FakeSteps, Ledger } from "./fake-steps.ts";
import { cannedHost } from "@buffaflow/core";
import { useTestHosts } from "../src/run-object.ts";

// Golden runs are answered by core's canned host inside the run object (testUseHost): the test Worker hands it in.
useTestHosts(cannedHost);
