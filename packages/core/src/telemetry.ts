// What the engine reports through the Telemetry hook (contract.ts): the span and metric names, their attributes,
// and the metrics read off each append. Attributes carry ids, types and counts only: never a step's input or outputs.
import type { JournalEntry, Telemetry, TelemetryAttrs } from "./contract.ts";
import type { RunState } from "./state.ts";

/** Spans. An activation is one transaction on a run: its start, a wake, a signal, a batch of host answers… */
export const SPAN_ACTIVATION = "graph.run.activation";
/** Around one host call (runStep). Its context goes to the host in StepRequest.trace. */
export const SPAN_STEP = "graph.step";
/** Around one RunStore.append. */
export const SPAN_APPEND = "graph.journal.append";

export const ATTR = {
  run: "graph.run.id",
  step: "graph.step.id",
  nodeType: "graph.node.type",
  attempt: "graph.step.attempt",
  scope: "graph.scope",
  workflow: "graph.workflow",
  /** Why the activation ran: start, wake, signal, answer, cancel, retry, reset. */
  activation: "graph.activation",
  /** A resumed host call: "signal" or "timeout". */
  resume: "graph.step.resume",
  entries: "graph.journal.entries",
  outcome: "graph.step.outcome",
  waitOn: "graph.wait.on",
  timeout: "graph.timeout.kind",
  status: "graph.run.status",
} as const;

export type MetricKind = "counter" | "histogram";

/** Every metric the engine reports: its kind, unit (UCUM) and description. Durations are recorded in ms. */
export const METRICS = {
  "graph.runs.started": { kind: "counter", unit: "{run}", description: "Runs started" },
  "graph.runs.ended": { kind: "counter", unit: "{run}", description: "Runs ended, by graph.run.status" },
  "graph.steps": { kind: "counter", unit: "{step}", description: "Steps closed, by graph.step.outcome: done, failed or asked" },
  "graph.step.duration": { kind: "histogram", unit: "ms", description: "Host call time, by graph.step.outcome: done, wait, failed, error, timeout or invalid" },
  "graph.step.waits": { kind: "counter", unit: "{wait}", description: "Steps that began to wait, by graph.wait.on" },
  "graph.step.retries": { kind: "counter", unit: "{retry}", description: "Failed attempts that will be tried again" },
  "graph.step.timeouts": { kind: "counter", unit: "{timeout}", description: "Deadlines passed, by graph.timeout.kind: attempt or wait" },
  "graph.limiter.wait": { kind: "histogram", unit: "ms", description: "Time a step waited for a limiter slot (engine clock)" },
  "graph.limiter.refused": { kind: "counter", unit: "{refusal}", description: "Limiter refusals" },
  "graph.journal.append.duration": { kind: "histogram", unit: "ms", description: "RunStore.append time" },
  "graph.journal.entries": { kind: "counter", unit: "{entry}", description: "Journal entries written" },
} as const satisfies Record<string, { kind: MetricKind; unit: string; description: string }>;

export type MetricName = keyof typeof METRICS;

const perf = (globalThis as { performance?: { now(): number } }).performance;
/** A monotonic ms clock for durations (not the engine's Clock, which may be a test's). */
export const hrNow: () => number = perf ? () => perf.now() : Date.now;

/** The run's attributes: on every span and on run metrics. */
export function runAttrs(st: RunState, into: TelemetryAttrs): TelemetryAttrs {
  into[ATTR.run] = st.run;
  into[ATTR.scope] = st.scope;
  if (st.workflow) into[ATTR.workflow] = st.workflow;
  return into;
}

function typeOf(st: RunState, step: string): string {
  return st.steps.get(step)?.plan.type.name ?? "unknown";
}

/** Metrics read off one durable append. `st` is the state after it. */
export function countEntries(tel: Telemetry, st: RunState, out: JournalEntry[]): void {
  tel.count("graph.journal.entries", out.length);
  for (const e of out) {
    switch (e.type) {
      case "run_started":
        tel.count("graph.runs.started", 1, st.workflow ? { [ATTR.workflow]: st.workflow } : {});
        break;
      case "run_ended": {
        const a: TelemetryAttrs = { [ATTR.status]: e.status };
        if (st.workflow) a[ATTR.workflow] = st.workflow;
        tel.count("graph.runs.ended", 1, a);
        break;
      }
      case "step_done":
        tel.count("graph.steps", 1, { [ATTR.nodeType]: typeOf(st, e.step), [ATTR.outcome]: "done" });
        break;
      case "step_failed": {
        const type = typeOf(st, e.step);
        if ("retryAt" in e.then) tel.count("graph.step.retries", 1, { [ATTR.nodeType]: type });
        else tel.count("graph.steps", 1, { [ATTR.nodeType]: type, [ATTR.outcome]: "ask" in e.then ? "asked" : "failed" });
        break;
      }
      case "step_waiting":
        tel.count("graph.step.waits", 1, { [ATTR.nodeType]: typeOf(st, e.step), [ATTR.waitOn]: e.wait.on });
        break;
      case "step_timed_out":
        tel.count("graph.step.timeouts", 1, { [ATTR.nodeType]: typeOf(st, e.step), [ATTR.timeout]: "wait" });
        break;
    }
  }
}
