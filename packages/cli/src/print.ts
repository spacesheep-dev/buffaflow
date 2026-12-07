// One line per journal entry, with its time: what `run`, `resume` and `history` print.
import type { Json, JournalEntry, RunIndexRow, RunView, WaitSpec } from "@graph-engine/core";
import { clockTime, formatDuration } from "./util.ts";

export interface Style {
  color: boolean;
}

const paint = (on: boolean, code: string, text: string) => (on ? `\x1b[${code}m${text}\x1b[0m` : text);

/** Short JSON for a line: cut to `max` characters. */
export function brief(value: Json | unknown, max = 60): string {
  if (value === undefined) return "";
  const text = JSON.stringify(value);
  if (text === undefined) return "";
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

export function describeWait(wait: WaitSpec, deadline: number | null | undefined, now = Date.now()): string {
  const what =
    wait.on === "time"
      ? `until ${wait.until ? clockTime(wait.until, now) : "?"}`
      : wait.match
        ? `${wait.on} "${wait.match.name}"${wait.match.where ? " " + brief(wait.match.where, 40) : ""}`
        : wait.on;
  const until = wait.on !== "time" && deadline ? `, gives up ${clockTime(deadline, now)}` : "";
  return `${what}${until}`;
}

/**
 * Prints entries as they arrive. Keeps when each step started, so a step's done line has its duration.
 */
export class JournalPrinter {
  private started = new Map<string, number>();
  private width = 14;
  style: Style;
  out: (line: string) => void;
  now: () => number;

  constructor(out: (line: string) => void, style: Style = { color: false }, now: () => number = Date.now) {
    this.out = out;
    this.style = style;
    this.now = now;
  }

  print(e: JournalEntry): void {
    const line = this.line(e);
    if (line !== undefined) this.out(line);
  }

  line(e: JournalEntry): string | undefined {
    const c = this.style.color;
    const time = paint(c, "2", clockTime(e.at, this.now()));
    const step = (s: string) => s.padEnd(this.width);
    switch (e.type) {
      case "run_started": {
        this.width = Math.max(14, ...e.graph.nodes.map((n) => n.id.length + 2));
        const nodes = e.graph.nodes.length;
        return `${time}  ${paint(c, "1", "run")} ${e.run} started: ${nodes} node${nodes === 1 ? "" : "s"}, graph ${e.graph.version || "(no version)"}`;
      }
      case "step_started":
        this.started.set(e.step, e.at);
        return `${time}  ${paint(c, "36", "▶")} ${step(e.step)} started${e.attempt > 1 ? ` (attempt ${e.attempt})` : ""}`;
      case "step_done": {
        const began = this.started.get(e.step);
        const took = began === undefined ? "" : `  ${formatDuration(e.at - began)}`;
        const outputs = "blob" in e.outputs ? `blob ${e.outputs.bytes} bytes` : brief(e.outputs, 50);
        const port = e.port === "then" ? "" : ` → ${e.port}`;
        return `${time}  ${paint(c, "32", "✓")} ${step(e.step)} done${port}${took}${outputs && outputs !== "{}" ? "  " + outputs : ""}`;
      }
      case "step_waiting":
        return `${time}  ${paint(c, "33", "⏸")} ${step(e.step)} waits on ${describeWait(e.wait, e.deadline, this.now())}`;
      case "step_failed": {
        const then = e.then;
        const next =
          "retryAt" in then
            ? `retry at ${clockTime(then.retryAt, this.now())}`
            : "port" in then
              ? "→ failed port"
              : "ask" in then
                ? "asks a person (retry, skip or fail)"
                : "run fails";
        return `${time}  ${paint(c, "31", "✗")} ${step(e.step)} failed (attempt ${e.attempt}): ${e.message}; ${next}`;
      }
      case "signal_received":
        return `${time}  ${paint(c, "35", "↘")} ${"signal".padEnd(this.width)} ${e.signal.name}${e.signal.payload !== undefined ? " " + brief(e.signal.payload, 50) : ""}`;
      case "signal_taken":
        return `${time}  ${paint(c, "35", "↪")} ${step(e.step)} takes the signal`;
      case "step_timed_out":
        return `${time}  ${paint(c, "33", "⌛")} ${step(e.step)} timed out${e.port ? " → timeout" : "; it fails"}`;
      case "job_cancel_requested":
        return `${time}  ${paint(c, "33", "⊘")} ${step(e.step)} asked to cancel job ${e.job}`;
      case "step_reset":
        return `${time}  ${paint(c, "36", "↺")} ${step(e.step)} ${e.by === "retry" ? "retried" : "reset"} by hand`;
      case "state_set":
        return `${time}  ${paint(c, "2", "=")} ${"state".padEnd(this.width)} ${e.field} = ${"blob" in (e.value as object ?? {}) ? "blob" : brief(e.value, 50)}`;
      case "run_ended": {
        const color = e.status === "done" ? "32" : e.status === "failed" ? "31" : "33";
        const why = e.reason ? `: ${e.reason}` : "";
        const outputs = e.outputs && Object.keys(e.outputs).length ? "  " + brief(e.outputs, 80) : "";
        return `${time}  ${paint(c, "1;" + color, "■ run " + e.status)}${why}${outputs}`;
      }
    }
  }
}

/** `ls`: one row per run. */
export function runTable(rows: RunIndexRow[], now = Date.now()): string {
  if (rows.length === 0) return "no runs yet: graph-engine run <graph.json>";
  const head = ["RUN", "STATUS", "WORKFLOW", "STEPS", "STARTED", "TOOK", "SUMMARY"];
  const body = rows.map((r) => [
    r.run,
    r.status,
    r.workflow || "-",
    String(r.steps),
    clockTime(r.startedAt, now),
    formatDuration((r.endedAt ?? now) - r.startedAt),
    r.summary ?? "",
  ]);
  return table([head, ...body]);
}

/** `show`: the run, then one row per step. */
export function runSummary(view: RunView, now = Date.now()): string {
  const r = view.index;
  const lines = [
    `${r.run}  ${r.status}${r.summary ? `: ${r.summary}` : ""}`,
    `workflow ${r.workflow || "-"}, graph ${r.graphVersion || "-"}, scope ${r.scope}`,
    `started ${clockTime(r.startedAt, now)}${r.endedAt ? `, ended ${clockTime(r.endedAt, now)} (${formatDuration(r.endedAt - r.startedAt)})` : ""}, ${view.lastSeq} journal entries`,
    `input ${brief(view.input, 100)}`,
  ];
  if (view.outputs) lines.push(`outputs ${brief(view.outputs, 100)}`);
  lines.push("");
  const head = ["STEP", "NODE", "STATUS", "ATTEMPTS", "TOOK", "DETAIL"];
  const body = view.steps.map((s) => [
    s.step,
    s.node,
    s.status,
    s.attempts ? String(s.attempts) : "",
    s.startedAt !== undefined && s.endedAt !== undefined ? formatDuration(s.endedAt - s.startedAt) : "",
    s.error ?? (s.waitingOn ? `waits on ${describeWait(s.waitingOn, s.deadline, now)}` : ""),
  ]);
  lines.push(table([head, ...body]));
  return lines.join("\n");
}

export function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  return rows.map((r) => r.map((cell, i) => (i === r.length - 1 ? cell : cell.padEnd(widths[i]!))).join("  ").trimEnd()).join("\n");
}
