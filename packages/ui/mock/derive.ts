// The mock's stand-in for the engine's read calls: a run's index row and RunView, worked out from its journal.
// Only for the mock server: the real ones come from @buffaflow/core.
import { WAIT_ORDER } from "../../core/src/listing.ts";
import type { BlobRef, Graph, JournalEntry, Json, RunIndexRow, RunView, StepView, WaitSpec } from "../../core/src/contract.ts";

export interface MockRun {
  workflow: string;
  entries: JournalEntry[];
}

const isBlob = (v: unknown): v is BlobRef => typeof v === "object" && v !== null && "blob" in v;

/** The node a step belongs to: "send[3].fmt[0]" -> "fmt". */
/** An iteration of a For each (`each[3]`), not the For each itself. */
const isIteration = (step: string) => /\]$/.test(step);

export function nodeOf(step: string): string {
  const last = step.split(".").pop() ?? step;
  return last.replace(/\[\d+\]$/, "");
}

export function deriveView(run: MockRun): RunView {
  const first = run.entries[0];
  if (!first || first.type !== "run_started") throw new Error("journal must start with run_started");
  const graph: Graph = first.graph;
  const steps = new Map<string, StepView>();
  let ended: { status: "done" | "failed" | "cancelled"; at: number; reason?: string; outputs?: Record<string, Json> } | undefined;
  let lastAt = first.at;
  let doneCount = 0;

  const touch = (step: string, seq: number): StepView => {
    let s = steps.get(step);
    if (!s) {
      s = { step, node: nodeOf(step), status: "not_run", attempts: 0 };
      steps.set(step, s);
    }
    s.lastSeq = seq;
    return s;
  };

  for (const e of run.entries) {
    lastAt = e.at;
    switch (e.type) {
      case "step_started": {
        const s = touch(e.step, e.seq);
        s.status = "running";
        s.attempts = e.attempt;
        s.startedAt ??= e.at;
        s.firstSeq ??= e.seq;
        // A For each's item count, as the engine's view gives it (the fixtures write `items: 12` for a list of 12).
        const items = isBlob(e.input) ? undefined : e.input.items;
        if (!isIteration(e.step) && graph.nodes.find((n) => n.id === e.node)?.type === "flow.for_each") {
          if (Array.isArray(items)) s.items = items.length;
          else if (typeof items === "number") s.items = items;
        }
        delete s.endedAt;
        delete s.waitingOn;
        delete s.deadline;
        break;
      }
      case "step_done": {
        const s = touch(e.step, e.seq);
        s.status = "done";
        s.endedAt = e.at;
        delete s.waitingOn;
        delete s.deadline;
        doneCount++;
        break;
      }
      case "step_waiting": {
        const s = touch(e.step, e.seq);
        s.status = "waiting";
        s.waitingOn = e.wait;
        s.deadline = e.deadline;
        break;
      }
      case "step_failed": {
        const s = touch(e.step, e.seq);
        s.error = e.message;
        if ("retryAt" in e.then) s.status = "running";
        else if ("ask" in e.then) {
          s.status = "waiting";
          s.waitingOn = { on: "answer", match: { name: "unknown_outcome" } } satisfies WaitSpec;
        } else {
          s.status = "failed";
          s.endedAt = e.at;
        }
        break;
      }
      case "signal_taken": {
        const s = touch(e.step, e.seq);
        s.status = "running";
        delete s.waitingOn;
        delete s.deadline;
        break;
      }
      case "step_timed_out": {
        const s = touch(e.step, e.seq);
        s.status = "timed_out";
        s.endedAt = e.at;
        break;
      }
      case "step_reset": {
        const s = touch(e.step, e.seq);
        if (s.status === "done") doneCount--;
        s.status = "not_run";
        delete s.error;
        delete s.endedAt;
        ended = undefined; // a retry or reset reopens a finished run
        break;
      }
      case "run_ended":
        ended = { status: e.status, at: e.at, reason: e.reason, outputs: e.outputs };
        for (const s of steps.values()) {
          if (s.status === "running" || s.status === "waiting") {
            s.status = "cancelled";
            s.endedAt = e.at;
          }
        }
        break;
      default:
        break;
    }
  }

  const ordered = [...steps.values()];
  for (const n of graph.nodes) {
    if (!ordered.some((s) => s.node === n.id)) ordered.push({ step: n.id, node: n.id, status: "not_run", attempts: 0 });
  }

  const running = ordered.some((s) => s.status === "running");
  const waiting = ordered.some((s) => s.status === "waiting");
  const status = ended ? ended.status : !running && waiting ? "waiting" : "running";
  // as the engine writes it (docs/semantics.md, section 8): "<step>: <message>", "<step>: waiting on <on>"
  const failedStep = ordered.find((s) => s.status === "failed" || s.status === "timed_out");
  const waitStep = ordered.find((s) => s.status === "waiting");
  const summary =
    status === "failed"
      ? (ended?.reason ?? (failedStep ? `${failedStep.step}: ${failedStep.error ?? "failed"}` : undefined))
      : status === "waiting" && waitStep?.waitingOn
        ? `${waitStep.step}: waiting on ${waitStep.waitingOn.on}`
        : status === "cancelled"
          ? ended?.reason
          : undefined;

  // of several waiting steps, the first of answer, event, job, time: as the engine's row says it
  const waitingOn = WAIT_ORDER.find((on) => ordered.some((s) => s.status === "waiting" && s.waitingOn?.on === on));
  const deadlines = ordered.flatMap((s) => (s.status === "waiting" && s.deadline != null ? [s.deadline] : []));
  const index: RunIndexRow = {
    run: first.run,
    scope: first.scope,
    workflow: run.workflow,
    graphVersion: graph.version,
    status,
    startedAt: first.at,
    updatedAt: lastAt,
    steps: doneCount,
    ...(ended ? { endedAt: ended.at } : {}),
    ...(summary ? { summary } : {}),
    ...(status === "waiting" && deadlines.length ? { deadline: Math.min(...deadlines) } : {}),
    ...(status === "waiting" && waitingOn ? { waitingOn } : {}),
  };
  return {
    index,
    graph,
    input: isBlob(first.input) ? { blob: first.input.blob, bytes: first.input.bytes } : first.input,
    steps: ordered,
    ...(ended?.outputs ? { outputs: ended.outputs } : {}),
    lastSeq: run.entries.at(-1)?.seq ?? 0,
  };
}

/** GetPayload: the entry's input (step_started, run_started) or outputs (step_done, run_ended). */
export function payloadOf(run: MockRun, seq: number): Json | undefined {
  const e = run.entries.find((x) => x.seq === seq);
  if (!e) return undefined;
  switch (e.type) {
    case "run_started":
      return e.input as Json;
    case "step_started":
      return e.input as Json;
    case "step_done":
      return e.outputs as Json;
    case "run_ended":
      return (e.outputs ?? null) as Json;
    case "step_failed":
      return { message: e.message };
    case "signal_received":
      return (e.signal.payload ?? null) as Json;
    default:
      return null;
  }
}
