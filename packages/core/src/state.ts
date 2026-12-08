// A run's state, and the ONE way it changes: apply(state, entry). The live engine writes an entry and applies it;
// replay applies the same entries from the store. So what a replay rebuilds is, by construction, what the engine had.
// apply reads only the entry and the graph as pinned in run_started (never a node type): docs/semantics.md, 7.
import type { BlobRef, Graph, JournalEntry, Json, NodeTypeInfo, RunId, RunIndexRow, RunStatus, Signal, StepId, TraceContext, WaitSpec } from "./contract.ts";
import { JOURNAL_FORMAT } from "./contract.ts";
import { waitRank } from "./listing.ts";
import { compile, downstream, type NodePlan, type Plan } from "./plan.ts";
import { EngineError, isBlobRef, roughChars } from "./util.ts";

export type Phase = "ready" | "running" | "waiting" | "asking" | "retry" | "done" | "failed" | "timed_out";
/**
 * A step's input or outputs left in the journal: the state keeps only where it is, and the engine reads entry `seq`
 * when the value is needed (a data wire, a retry, a resume). So a run's memory doesn't grow with its payloads.
 */
export class InJournal {
  seq: number;
  field: "input" | "outputs";
  constructor(seq: number, field: "input" | "outputs") {
    this.seq = seq;
    this.field = field;
  }
}
/** A value of more JSON characters than this (about) stays in the journal; a smaller one is kept in the state. */
export const KEEP_IN_STATE_CHARS = 256;
export const staysInJournal = (v: Record<string, Json> | BlobRef): boolean => !isBlobRef(v) && roughChars(v, KEEP_IN_STATE_CHARS + 1) > KEEP_IN_STATE_CHARS;
export type Stored = Record<string, Json> | BlobRef | InJournal;

export interface Step {
  id: StepId;
  plan: NodePlan;
  /** The iteration it is in: "" or "send[3]" or "send[3].files[0]". */
  scope: string;
  /** An iteration step ("send[3]"). */
  iter: boolean;
  /** Started without being listed in a `next`: a value node pulled by a reader (or the event). */
  pulled: boolean;
  /** Set for a side step: the place where it left the main path. */
  side: string | undefined;
  phase: Phase;
  open: boolean;
  attempt: number;
  /** Attempts before the current retry budget began. */
  budgetBase: number;
  resets: number;
  input: Stored | undefined;
  outputs: Stored | undefined;
  port: string | undefined;
  /** seq of the entry that last set it running: tells a current host answer from a stale one. */
  runSeq: number;
  /** When the current call began (its deadline is this + the node's timeout). */
  startedAt: number;
  firstAt: number | undefined;
  endedAt: number | undefined;
  firstSeq: number | undefined;
  lastSeq: number | undefined;
  wait: WaitSpec | undefined;
  deadline: number | null | undefined;
  retryAt: number | undefined;
  resume: { signal: Signal } | { timedOut: true } | undefined;
  error: string | undefined;
  skipped: boolean;
  /** Join: the input ports that arrived. */
  arrived: string[] | undefined;
  /** For each: iterations started so far. */
  iterStarted: number;
  /** For each: its items, kept in memory only (read back from its input when missing). */
  items: Json[] | undefined;
  /** For each: how many items it has, for the run's view, once counted (-1: its items aren't a list). In memory only. */
  itemCount: number | undefined;
}

export interface RunState {
  run: RunId;
  scope: string;
  /** The start call's workflow ("" when none). */
  workflow: string;
  graph: Graph;
  input: Json | BlobRef;
  startKey: string | undefined;
  actor: Json | undefined;
  /** The run's trace (run_started.trace): every later activation joins it. */
  trace: TraceContext | undefined;
  nodeTypes: Record<string, string>;
  plan: Plan;
  seq: number;
  startedAt: number;
  updatedAt: number;
  ended: { status: "done" | "failed" | "cancelled"; reason: string | undefined; at: number; outputs: Record<string, Json> | undefined } | undefined;
  steps: Map<StepId, Step>;
  /** In the order they first started. */
  order: Step[];
  ready: Set<Step>;
  openSteps: Set<Step>;
  /** Waiting or asking, in the order they began to wait. */
  waiting: Set<Step>;
  /** Steps a clock can change: waiting, asking, waiting to retry, running at the host. */
  timed: Set<Step>;
  /** Non-side open steps per iteration ("send[3]") and per For each ("send"). */
  openMain: Map<string, number>;
  nForEachOpen: number;
  signals: Map<string, Signal>;
  seen: Set<string>;
  fields: Map<string, Json | BlobRef>;
  joins: Map<StepId, { ports: string[]; side: string | undefined }>;
  attempts: Map<StepId, number>;
  resetCounts: Map<StepId, number>;
  stepsDone: number;
  /** Every job the journal says it asked to cancel (asked again after a restart: the ask is best effort). */
  jobCancels: { step: StepId; job: string }[];
}

export type NodeTypes = (name: string) => NodeTypeInfo | undefined;

const PERMISSIVE: NodeTypes = (name) => ({ name, kind: "action", inputs: [], outputs: [{ name: "timeout", execution: true }] });

/** Rebuild a run's state from its journal alone. `nodeTypes` only matters to an engine that will carry the run on. */
export function replay(entries: Iterable<JournalEntry>, nodeTypes: NodeTypes = PERMISSIVE): RunState | undefined {
  let st: RunState | undefined;
  for (const e of entries) st = apply(st, e, nodeTypes);
  return st;
}

export function scopeOf(id: string): string {
  const dot = id.lastIndexOf(".");
  return dot < 0 ? "" : id.slice(0, dot);
}

/** "a[1].b[2].c", 1 -> "a[1]". */
export function scopeAt(scope: string, depth: number): string {
  if (depth === 0) return "";
  let at = -1;
  for (let i = 0; i < depth; i++) {
    at = scope.indexOf(".", at + 1);
    if (at < 0) return scope;
  }
  return scope.slice(0, at);
}

export function depthOf(scope: string): number {
  if (scope === "") return 0;
  let n = 1;
  for (let i = scope.indexOf("."); i >= 0; i = scope.indexOf(".", i + 1)) n++;
  return n;
}

/** Is a step with this scope and side-ness counted as open in `place` (an iteration scope, or "")? */
export function countsIn(step: Step, place: string): boolean {
  if (step.pulled) return false;
  if (step.side !== undefined && place.length <= step.side.length) return false;
  if (place === "") return true;
  const s = step.iter ? step.id : step.scope;
  return s === place || (s.length > place.length && s.startsWith(place) && s.charCodeAt(place.length) === 46);
}

function bump(st: RunState, step: Step, by: 1 | -1): void {
  if (step.pulled) return;
  // Its own iteration, that iteration's For each, the iteration around that, … up to (not including) the top.
  let a = step.iter ? step.id.slice(0, step.id.lastIndexOf("[")) : step.scope;
  const floor = step.side === undefined ? 0 : step.side.length;
  while (a.length > floor && a !== "") {
    const n = (st.openMain.get(a) ?? 0) + by;
    if (n === 0) st.openMain.delete(a);
    else st.openMain.set(a, n);
    a = a.charCodeAt(a.length - 1) === 93 ? a.slice(0, a.lastIndexOf("[")) : scopeOf(a);
  }
}

function setPhase(st: RunState, step: Step, phase: Phase): void {
  const open = phase !== "done" && phase !== "failed" && phase !== "timed_out";
  if (open !== step.open) {
    step.open = open;
    if (open) st.openSteps.add(step);
    else st.openSteps.delete(step);
    bump(st, step, open ? 1 : -1);
  }
  if (step.plan.flow === "for_each" && !step.iter) {
    const was = step.phase === "running";
    if (was !== (phase === "running")) st.nForEachOpen += was ? -1 : 1;
  }
  if (step.phase === "ready" && phase !== "ready") st.ready.delete(step);
  else if (phase === "ready" && step.phase !== "ready") st.ready.add(step);
  step.phase = phase;
  if (phase === "waiting" || phase === "asking") st.waiting.add(step);
  else st.waiting.delete(step);
  if (phase === "waiting" || phase === "asking" || phase === "retry" || (phase === "running" && step.plan.flow === undefined)) st.timed.add(step);
  else st.timed.delete(step);
}

function nodeOf(st: RunState, id: StepId): { plan: NodePlan; iter: boolean } {
  const seg = id.slice(id.lastIndexOf(".") + 1);
  const bracket = seg.indexOf("[");
  const plan = st.plan.nodes.get(bracket < 0 ? seg : seg.slice(0, bracket));
  if (!plan) throw new EngineError("invalid", `journal of ${st.run} names step ${id}, which isn't in its graph`);
  return { plan, iter: bracket >= 0 };
}

function mkStep(st: RunState, id: StepId, phase: "ready" | "running", side: string | undefined, pulled: boolean): Step {
  const { plan, iter } = nodeOf(st, id);
  const step: Step = {
    id,
    plan,
    scope: scopeOf(id),
    iter,
    pulled,
    side,
    phase: "done",
    open: false,
    attempt: st.attempts.get(id) ?? 0,
    budgetBase: st.attempts.get(id) ?? 0,
    resets: st.resetCounts.get(id) ?? 0,
    input: undefined,
    outputs: undefined,
    port: undefined,
    runSeq: 0,
    startedAt: 0,
    firstAt: undefined,
    endedAt: undefined,
    firstSeq: undefined,
    lastSeq: undefined,
    wait: undefined,
    deadline: undefined,
    retryAt: undefined,
    resume: undefined,
    error: undefined,
    skipped: false,
    arrived: undefined,
    iterStarted: 0,
    items: undefined,
    itemCount: undefined,
  };
  st.steps.set(id, step);
  setPhase(st, step, phase);
  return step;
}

/** Where a closing step's execution targets live: an iteration's are in the iteration, the rest beside the step. */
export function targetScope(step: Step): string {
  return step.iter ? step.id : step.scope;
}

function close(st: RunState, step: Step, phase: "done" | "failed" | "timed_out", port: string, next: StepId[], at: number): void {
  setPhase(st, step, phase);
  step.port = port;
  step.endedAt = at;
  step.wait = undefined;
  step.deadline = undefined;
  step.retryAt = undefined;
  step.resume = undefined;
  const raw = st.plan.raw.get(step.plan.id);
  if (!raw) return;
  // Arrivals at Joins: a wire from this port into a Join that hasn't run.
  const prefix = targetScope(step);
  for (const w of raw) {
    if (port !== "*" && w.port !== port) continue;
    if (w.side || st.plan.nodes.get(w.to)?.flow !== "join") continue;
    const jid = prefix === "" ? w.to : prefix + "." + w.to;
    if (st.steps.has(jid)) continue;
    let rec = st.joins.get(jid);
    if (!rec) st.joins.set(jid, (rec = { ports: [], side: step.side }));
    rec.ports.push(w.toPort);
  }
  for (const id of next) {
    if (st.steps.has(id)) continue;
    let side = step.side;
    if (side === undefined) {
      const seg = id.slice(id.lastIndexOf(".") + 1);
      let any = false;
      let all = true;
      for (const w of raw) {
        if (w.to !== seg || (port !== "*" && w.port !== port)) continue;
        any = true;
        if (!w.side) all = false;
      }
      if (any && all) side = scopeOf(id);
    }
    mkStep(st, id, "ready", side, false);
  }
}

export function stepKey(run: RunId, step: Step): string {
  return step.resets ? `${run}/${step.id}#${step.resets}` : `${run}/${step.id}`;
}

export function apply(st: RunState | undefined, e: JournalEntry, nodeTypes: NodeTypes = PERMISSIVE): RunState {
  if (e.type === "run_started") {
    if (e.format > JOURNAL_FORMAT) throw new EngineError("invalid", `journal of ${e.run} is format ${e.format}; this engine reads up to ${JOURNAL_FORMAT}`);
    return {
      run: e.run,
      scope: e.scope,
      workflow: e.workflow ?? "",
      graph: e.graph,
      input: e.input,
      startKey: e.startKey,
      actor: e.actor,
      trace: e.trace,
      nodeTypes: e.nodeTypes,
      plan: compile(e.graph, nodeTypes),
      seq: e.seq,
      startedAt: e.at,
      updatedAt: e.at,
      ended: undefined,
      steps: new Map(),
      order: [],
      ready: new Set(),
      openSteps: new Set(),
      waiting: new Set(),
      timed: new Set(),
      openMain: new Map(),
      nForEachOpen: 0,
      signals: new Map(),
      seen: new Set(),
      fields: new Map(),
      joins: new Map(),
      attempts: new Map(),
      resetCounts: new Map(),
      stepsDone: 0,
      jobCancels: [],
    };
  }
  if (!st) throw new EngineError("invalid", "a journal must begin with run_started");
  st.seq = e.seq;
  st.updatedAt = e.at;
  switch (e.type) {
    case "step_started": {
      let step = st.steps.get(e.step);
      if (!step) {
        const seg = e.step.slice(e.step.lastIndexOf(".") + 1);
        let side: string | undefined;
        let pulled = false;
        if (seg.charCodeAt(seg.length - 1) === 93) side = st.steps.get(e.step.slice(0, e.step.lastIndexOf("[")))?.side;
        else if (st.plan.nodes.get(seg)?.flow === "join") side = st.joins.get(e.step)?.side;
        else pulled = true;
        step = mkStep(st, e.step, "running", side, pulled);
      } else setPhase(st, step, "running");
      if (step.plan.flow === "join") {
        step.arrived = st.joins.get(e.step)?.ports ?? step.arrived ?? [];
        st.joins.delete(e.step);
      }
      if (step.iter && e.attempt === 1) {
        const fe = st.steps.get(e.step.slice(0, e.step.lastIndexOf("[")));
        if (fe) fe.iterStarted++;
      }
      step.attempt = e.attempt;
      step.input = staysInJournal(e.input) ? new InJournal(e.seq, "input") : e.input;
      step.runSeq = e.seq;
      step.startedAt = e.at;
      step.retryAt = undefined;
      step.wait = undefined;
      step.deadline = undefined;
      if (step.firstSeq === undefined) {
        step.firstSeq = e.seq;
        step.firstAt = e.at;
        st.order.push(step);
      }
      step.lastSeq = e.seq;
      break;
    }
    case "step_done": {
      const step = need(st, e.step);
      if (step.phase === "asking") step.skipped = true;
      step.outputs = staysInJournal(e.outputs) ? new InJournal(e.seq, "outputs") : e.outputs;
      step.lastSeq = e.seq;
      st.stepsDone++;
      close(st, step, "done", e.port, e.next, e.at);
      break;
    }
    case "step_waiting": {
      const step = need(st, e.step);
      setPhase(st, step, step.phase === "asking" ? "asking" : "waiting");
      step.wait = e.wait;
      step.deadline = e.deadline;
      step.resume = undefined;
      step.lastSeq = e.seq;
      break;
    }
    case "step_failed": {
      const step = need(st, e.step);
      step.error = e.message;
      step.lastSeq = e.seq;
      if (step.firstSeq === undefined) {
        step.firstSeq = e.seq;
        step.firstAt = e.at;
        st.order.push(step);
      }
      const then = e.then;
      if ("retryAt" in then) {
        setPhase(st, step, "retry");
        step.retryAt = then.retryAt;
      } else if ("ask" in then) {
        setPhase(st, step, "asking");
      } else if ("port" in then) {
        step.outputs = { error: e.message };
        close(st, step, "failed", "failed", then.next, e.at);
      } else {
        close(st, step, "failed", "", [], e.at);
      }
      break;
    }
    case "signal_received":
      st.seen.add(e.signal.id);
      st.signals.set(e.signal.id, e.signal);
      break;
    case "signal_taken": {
      const signal = st.signals.get(e.signalId);
      st.signals.delete(e.signalId);
      const step = st.steps.get(e.step);
      if (step) {
        step.lastSeq = e.seq;
        if (step.phase === "waiting" && step.plan.flow === undefined && signal) {
          setPhase(st, step, "running");
          step.resume = { signal };
          step.runSeq = e.seq;
          step.startedAt = e.at;
          step.wait = undefined;
          step.deadline = undefined;
        }
      }
      break;
    }
    case "step_timed_out": {
      const step = need(st, e.step);
      step.lastSeq = e.seq;
      if (e.port !== null) close(st, step, "timed_out", e.port, e.next, e.at);
      else if (step.phase === "waiting" && step.plan.flow === undefined) {
        setPhase(st, step, "running");
        step.resume = { timedOut: true };
        step.runSeq = e.seq;
        step.startedAt = e.at;
        step.wait = undefined;
        step.deadline = undefined;
      }
      break;
    }
    case "job_cancel_requested":
      st.jobCancels.push({ step: e.step, job: e.job });
      break;
    case "state_set":
      st.fields.set(e.field, e.value);
      break;
    case "step_reset": {
      st.ended = undefined;
      if (e.by === "retry") {
        const step = need(st, e.step);
        step.budgetBase = step.attempt;
        step.error = undefined;
        step.outputs = undefined;
        step.port = undefined;
        step.input = undefined;
        step.wait = undefined;
        step.deadline = undefined;
        step.retryAt = undefined;
        step.resume = undefined;
        step.endedAt = undefined;
        step.skipped = false;
        step.lastSeq = e.seq;
        setPhase(st, step, "ready");
      } else {
        reset(st, e.step, e.seq);
      }
      break;
    }
    case "run_ended":
      st.ended = { status: e.status, reason: e.reason, at: e.at, outputs: e.outputs };
      break;
  }
  return st;
}

function need(st: RunState, id: StepId): Step {
  const step = st.steps.get(id);
  if (!step) throw new EngineError("invalid", `journal of ${st.run}: step ${id} has an entry before it started`);
  return step;
}

/** Forget a node's step and every step of every node downstream of it, then make the node's step ready. */
function reset(st: RunState, id: StepId, seq: number): void {
  const gone = downstream(st.plan, nodeOf(st, id).plan.id);
  const old = st.steps.get(id);
  for (const step of [...st.steps.values()]) {
    if (!gone.has(step.plan.id)) continue;
    st.attempts.set(step.id, step.attempt);
    st.resetCounts.set(step.id, step.resets + 1);
    st.steps.delete(step.id);
  }
  for (const jid of [...st.joins.keys()]) if (gone.has(nodeOf(st, jid).plan.id)) st.joins.delete(jid);
  if (!st.resetCounts.has(id)) st.resetCounts.set(id, 1);
  // Rebuild what is counted from the steps that are left.
  st.order = st.order.filter((s) => st.steps.has(s.id));
  st.ready = new Set();
  st.openSteps = new Set();
  st.waiting = new Set();
  st.timed = new Set();
  st.openMain = new Map();
  st.nForEachOpen = 0;
  st.stepsDone = 0;
  for (const step of st.steps.values()) {
    if (step.phase === "done") st.stepsDone++;
    const phase = step.phase;
    step.open = false;
    step.phase = "done";
    setPhase(st, step, phase);
    if (step.plan.flow === "for_each" && !step.iter) {
      step.iterStarted = 0;
      const prefix = step.id + "[";
      for (const other of st.steps.keys()) if (other.startsWith(prefix) && other.indexOf(".", prefix.length) < 0) step.iterStarted++;
    }
  }
  const step = mkStep(st, id, "ready", old?.side, false);
  step.lastSeq = seq;
}

// ---------- reading the state ----------

export function runStatus(st: RunState): RunStatus {
  if (st.ended) return st.ended.status;
  if (st.openSteps.size > 0 && st.openSteps.size - st.waiting.size - st.nForEachOpen <= 0) return "waiting";
  return "running";
}

/** The earliest time a clock should wake this run, or undefined. */
export function nextWake(st: RunState): number | undefined {
  if (st.ended) return undefined;
  let at: number | undefined;
  for (const step of st.timed) {
    let t: number | undefined;
    if (step.phase === "retry") t = step.retryAt;
    else if (step.phase === "running") t = step.startedAt + step.plan.timeoutMs;
    else if (step.deadline != null) t = step.deadline;
    if (t !== undefined && (at === undefined || t < at)) at = t;
  }
  return at;
}

/** A run's row in the runs index, from its state alone: what a store rebuilds from the journal. */
export function indexRowOf(st: RunState): RunIndexRow {
  const status = runStatus(st);
  const row: RunIndexRow = {
    run: st.run,
    scope: st.scope,
    workflow: st.workflow,
    graphVersion: st.graph.version ?? "",
    status,
    startedAt: st.startedAt,
    updatedAt: st.updatedAt,
    steps: st.stepsDone,
  };
  if (st.ended) {
    row.endedAt = st.ended.at;
    if (st.ended.reason !== undefined) row.summary = st.ended.reason;
  } else if (status === "waiting") {
    for (const step of st.waiting) {
      row.summary ??= `${step.id}: waiting on ${step.wait?.on ?? "answer"}`;
      if (step.deadline != null && (row.deadline === undefined || step.deadline < row.deadline)) row.deadline = step.deadline;
      const on = step.wait?.on ?? "answer";
      if (waitRank(on) < waitRank(row.waitingOn)) row.waitingOn = on;
    }
  }
  return row;
}
