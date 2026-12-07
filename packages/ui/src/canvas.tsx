// What a run's steps say about each node, for the graph canvas (./graph) in run mode.
import type { StepView } from "@graph-engine/core";

/** One state per node for a run: the worst of its steps (a For each's body runs once per item). */
export function nodeStates(
  steps: StepView[],
): Record<string, StepView["status"]> {
  const order: StepView["status"][] = [
    "failed",
    "timed_out",
    "waiting",
    "running",
    "done",
    "cancelled",
    "skipped",
    "not_run",
  ];
  const out: Record<string, StepView["status"]> = {};
  for (const s of steps) {
    const cur = out[s.node];
    if (!cur || order.indexOf(s.status) < order.indexOf(cur))
      out[s.node] = s.status;
  }
  return out;
}
