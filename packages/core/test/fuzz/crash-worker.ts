import { driveCrashScenario } from "./crash-drive.ts";

const [directory, nth, phase] = process.argv.slice(2);
if (!directory || !nth || (phase !== "before" && phase !== "after")) {
  throw new Error("Expected a state directory, append number and append phase");
}
await driveCrashScenario(directory, { nth: Number(nth), phase, mode: "kill" });
