// The contract's types to and from their proto messages (proto/buffaflow/v1), both ways: the one home for this
// mapping. Stores keep journal format 1; the API speaks proto. A format-1 entry mapped to proto and back is the same
// JSON, byte for byte, when its keys are in the order written here (the engine's, and entryLine's).
//
// What proto can't carry, so a round trip changes it (the meaning stays):
// - a duration's spelling: "60s" comes back "1m", "1.5s" stays. The largest unit that divides it evenly is used.
// - an empty map or list, "" and false where the contract's field is optional: they come back unset.
// - key order inside a graph node, wire or wait that isn't the order here; a node's `at` is whole numbers.
import { create, fromJson, toJson } from "@bufbuild/protobuf";
import { type Duration, type Timestamp, type Value, ValueSchema, durationFromMs, durationMs, timestampFromMs, timestampMs } from "@bufbuild/protobuf/wkt";
import * as pb from "@buffaflow/proto";
import type {
  BlobRef, Graph, GraphNode, GraphStateField, GraphWire, JournalEntry, Json, ListRunsQuery, NodeKind, NodeTypeInfo, PortChoice, PortSpec, RetryPolicy, RunIndexRow,
  RunStatus, RunView, Signal, StartRequest, StepRequest, StepResult, StepView, TraceContext, WaitSpec,
} from "./contract.ts";
import { EngineError, isBlobRef, parseDuration } from "./util.ts";

const invalid = (message: string): EngineError => new EngineError("invalid", message);

// ---------- values, times, durations ----------

export const valueToProto = (v: Json): Value => fromJson(ValueSchema, v);
/** A Value with nothing set (it can arrive so in binary) reads as null. */
export const valueFromProto = (v: Value): Json => (v.kind.case === undefined ? null : (toJson(ValueSchema, v) as Json));

function valuesToProto(o: Record<string, Json> | undefined): { [key: string]: Value } {
  const out: { [key: string]: Value } = {};
  if (o) for (const k of Object.keys(o)) out[k] = valueToProto(o[k]!);
  return out;
}
function valuesFromProto(o: { [key: string]: Value }): Record<string, Json> {
  const out: Record<string, Json> = {};
  for (const k of Object.keys(o)) out[k] = valueFromProto(o[k]!);
  return out;
}
const some = (o: object): boolean => Object.keys(o).length > 0;

export const timeToProto = (ms: number): Timestamp => timestampFromMs(ms);
export const timeFromProto = (t: Timestamp): number => timestampMs(t);

export function durationToProto(text: string): Duration {
  const ms = parseDuration(text);
  if (ms === undefined) throw invalid(`not a duration: ${JSON.stringify(text)}`);
  return durationFromMs(ms);
}
const UNITS: [string, number][] = [["d", 86_400_000], ["h", 3_600_000], ["m", 60_000], ["s", 1000]];
/** The largest unit that divides it evenly ("3d", "90s"); below a second, seconds with a fraction ("1.5s"). */
export function durationFromProto(d: Duration): string {
  const ms = durationMs(d);
  if (ms !== 0) for (const [unit, size] of UNITS) if (ms % size === 0) return `${ms / size}${unit}`;
  return `${ms / 1000}s`;
}

function payloadToProto(v: Json | BlobRef): pb.Payload {
  return isBlobRef(v)
    ? create(pb.PayloadSchema, { kind: { case: "blob", value: create(pb.BlobRefSchema, { blob: v.blob, bytes: BigInt(v.bytes) }) } })
    : create(pb.PayloadSchema, { kind: { case: "value", value: valueToProto(v as Json) } });
}
function payloadFromProto(p: pb.Payload | undefined): Json | BlobRef {
  if (p?.kind.case === "blob") return { blob: p.kind.value.blob, bytes: Number(p.kind.value.bytes) };
  return p?.kind.case === "value" ? valueFromProto(p.kind.value) : null;
}

// ---------- enums ----------

function names<T extends string>(what: string, list: readonly ("" | T)[]): { to(v: T): number; from(n: number): T } {
  return {
    to(v) {
      const n = list.indexOf(v);
      if (n < 1) throw invalid(`unknown ${what}: ${JSON.stringify(v)}`);
      return n;
    },
    from(n) {
      const v = list[n];
      if (!v) throw invalid(`unknown ${what}: ${n}`);
      return v;
    },
  };
}
const RUN_STATUS = names<RunStatus>("run status", ["", "running", "waiting", "done", "failed", "cancelled"]);
const STEP_STATUS = names<StepView["status"]>("step status", ["", "not_run", "running", "waiting", "done", "failed", "timed_out", "cancelled", "skipped"]);
const WAIT_ON = names<WaitSpec["on"]>("wait", ["", "answer", "event", "job", "time"]);
const NODE_KIND = names<NodeKind>("node kind", ["", "event", "action", "value", "flow"]);
const NODE_EFFECT = names<NonNullable<NodeTypeInfo["effect"]>>("node effect", ["", "reads", "changes"]);
const RESET_BY = names<"retry" | "reset">("reset", ["", "retry", "reset"]);

export const runStatusToProto = (s: RunStatus): pb.RunStatus => RUN_STATUS.to(s);
export const runStatusFromProto = (s: pb.RunStatus): RunStatus => RUN_STATUS.from(s);
export const stepStatusToProto = (s: StepView["status"]): pb.StepStatus => STEP_STATUS.to(s);
export const stepStatusFromProto = (s: pb.StepStatus): StepView["status"] => STEP_STATUS.from(s);

// ---------- graph ----------

function portToProto(p: PortSpec): pb.GraphPort {
  return create(pb.GraphPortSchema, {
    name: p.name,
    execution: p.execution ?? false,
    type: p.type ?? "",
    required: p.required ?? false,
    description: p.description ?? "",
    choices: (p.choices ?? []).map((c) => create(pb.PortChoiceSchema, { value: c.value, label: c.label, detail: c.detail ?? "", ...(c.at !== undefined ? { at: timeToProto(c.at) } : {}), ...(c.for ? { for: create(pb.PortChoiceForSchema, c.for) } : {}) })),
    fields: (p.fields ?? []).map(portToProto),
    setting: p.setting ?? false,
    fieldsFor: (p.fieldsFor ?? []).map((f) => create(pb.PortFieldsForSchema, { for: create(pb.PortChoiceForSchema, f.for), fields: f.fields.map(portToProto) })),
    ...(p.default ? { default: create(pb.PortDefaultSchema, { label: p.default.label, ...(p.default.value !== undefined ? { value: valueToProto(p.default.value) } : {}) }) } : {}),
  });
}
function portFromProto(p: pb.GraphPort): PortSpec {
  const out: PortSpec = { name: p.name };
  if (p.execution) out.execution = true;
  if (p.type) out.type = p.type;
  if (p.required) out.required = true;
  if (p.description) out.description = p.description;
  if (p.choices.length)
    out.choices = p.choices.map((c) => {
      const o: PortChoice = { value: c.value, label: c.label };
      if (c.detail) o.detail = c.detail;
      if (c.at) o.at = timeFromProto(c.at);
      if (c.for) o.for = { port: c.for.port, value: c.for.value };
      return o;
    });
  if (p.fields.length) out.fields = p.fields.map(portFromProto);
  if (p.setting) out.setting = true;
  if (p.fieldsFor.length) out.fieldsFor = p.fieldsFor.map((f) => ({ for: { port: f.for?.port ?? "", value: f.for?.value ?? "" }, fields: f.fields.map(portFromProto) }));
  if (p.default) out.default = { label: p.default.label, ...(p.default.value !== undefined ? { value: valueFromProto(p.default.value) } : {}) };
  return out;
}

function retryToProto(r: RetryPolicy): pb.RetryPolicy {
  return create(pb.RetryPolicySchema, {
    maxAttempts: r.maxAttempts,
    ...(r.initialInterval !== undefined ? { initialInterval: durationToProto(r.initialInterval) } : {}),
    backoff: r.backoff ?? 0,
    ...(r.maxInterval !== undefined ? { maxInterval: durationToProto(r.maxInterval) } : {}),
  });
}
function retryFromProto(r: pb.RetryPolicy): RetryPolicy {
  const out: RetryPolicy = { maxAttempts: r.maxAttempts };
  if (r.initialInterval) out.initialInterval = durationFromProto(r.initialInterval);
  if (r.backoff) out.backoff = r.backoff;
  if (r.maxInterval) out.maxInterval = durationFromProto(r.maxInterval);
  return out;
}

function nodeToProto(n: GraphNode): pb.GraphNode {
  return create(pb.GraphNodeSchema, {
    id: n.id,
    type: n.type,
    values: valuesToProto(n.values),
    refInputs: (n.refInputs ?? []).map(portToProto),
    label: n.label ?? "",
    ...(n.at ? { at: create(pb.GraphPointSchema, { x: Math.round(n.at.x), y: Math.round(n.at.y) }) } : {}),
    ...(n.retry ? { retry: retryToProto(n.retry) } : {}),
    ...(n.timeout !== undefined ? { timeout: durationToProto(n.timeout) } : {}),
  });
}
function nodeFromProto(n: pb.GraphNode): GraphNode {
  const out: GraphNode = { id: n.id, type: n.type };
  if (some(n.values)) out.values = valuesFromProto(n.values);
  if (n.refInputs.length) out.refInputs = n.refInputs.map(portFromProto);
  if (n.label) out.label = n.label;
  if (n.at) out.at = { x: n.at.x, y: n.at.y };
  if (n.timeout) out.timeout = durationFromProto(n.timeout);
  if (n.retry) out.retry = retryFromProto(n.retry);
  return out;
}

function wireToProto(w: GraphWire): pb.GraphWire {
  return create(pb.GraphWireSchema, {
    from: create(pb.GraphPortRefSchema, w.from),
    to: create(pb.GraphPortRefSchema, w.to),
    side: w.side ?? false,
    ...(w.default !== undefined ? { default: valueToProto(w.default) } : {}),
  });
}
function wireFromProto(w: pb.GraphWire): GraphWire {
  const out: GraphWire = { from: { node: w.from?.node ?? "", port: w.from?.port ?? "" }, to: { node: w.to?.node ?? "", port: w.to?.port ?? "" } };
  if (w.side) out.side = true;
  if (w.default) out.default = valueFromProto(w.default);
  return out;
}

function stateFieldToProto(f: GraphStateField): pb.GraphStateField {
  return create(pb.GraphStateFieldSchema, {
    name: f.name,
    type: f.type,
    ...(f.default !== undefined ? { default: valueToProto(f.default) } : {}),
    scope: f.scope === "GRAPH_STATE_SCOPE_EVERY_RUN" ? pb.GraphStateScope.EVERY_RUN : pb.GraphStateScope.UNSPECIFIED,
  });
}
function stateFieldFromProto(f: pb.GraphStateField): GraphStateField {
  const out: GraphStateField = { name: f.name, type: f.type };
  if (f.default) out.default = valueFromProto(f.default);
  if (f.scope === pb.GraphStateScope.EVERY_RUN) out.scope = "GRAPH_STATE_SCOPE_EVERY_RUN";
  return out;
}

export function graphToProto(g: Graph): pb.Graph {
  return create(pb.GraphSchema, { nodes: g.nodes.map(nodeToProto), wires: g.wires.map(wireToProto), state: (g.state ?? []).map(stateFieldToProto), version: g.version ?? "" });
}
export function graphFromProto(g: pb.Graph | undefined): Graph {
  const out: Graph = { nodes: (g?.nodes ?? []).map(nodeFromProto), wires: (g?.wires ?? []).map(wireFromProto), version: g?.version ?? "" };
  if (g?.state.length) out.state = g.state.map(stateFieldFromProto);
  return out;
}

export function nodeTypeToProto(t: NodeTypeInfo): pb.NodeType {
  return create(pb.NodeTypeSchema, {
    name: t.name,
    kind: NODE_KIND.to(t.kind),
    inputs: t.inputs.map(portToProto),
    outputs: t.outputs.map(portToProto),
    mayWait: (t.mayWait ?? []).map((w) => create(pb.GraphWaitSpecSchema, { on: WAIT_ON.to(w.on), ...(w.timeout !== undefined ? { timeout: durationToProto(w.timeout) } : {}) })),
    title: t.title ?? "",
    description: t.description ?? "",
    ...(t.timeout !== undefined ? { timeout: durationToProto(t.timeout) } : {}),
    version: t.version ?? "",
    effect: t.effect ? NODE_EFFECT.to(t.effect) : 0,
    group: t.group ?? "",
    section: t.section ?? "",
    contained: t.contained ?? false,
    ...(t.resource ? { resource: create(pb.GraphResourceSchema, t.resource) } : {}),
  });
}
export function nodeTypeFromProto(t: pb.NodeType): NodeTypeInfo {
  const out: NodeTypeInfo = { name: t.name, kind: NODE_KIND.from(t.kind), inputs: t.inputs.map(portFromProto), outputs: t.outputs.map(portFromProto) };
  if (t.timeout) out.timeout = durationFromProto(t.timeout);
  if (t.version) out.version = t.version;
  if (t.title) out.title = t.title;
  if (t.description) out.description = t.description;
  if (t.mayWait.length) out.mayWait = t.mayWait.map((w) => (w.timeout ? { on: WAIT_ON.from(w.on), timeout: durationFromProto(w.timeout) } : { on: WAIT_ON.from(w.on) }));
  if (t.effect) out.effect = NODE_EFFECT.from(t.effect);
  if (t.group) out.group = t.group;
  if (t.section) out.section = t.section;
  if (t.contained) out.contained = true;
  if (t.resource) out.resource = { type: t.resource.type, pattern: t.resource.pattern };
  return out;
}

// ---------- signals, waits, trace ----------

export function signalToProto(s: Signal): pb.Signal {
  return create(pb.SignalSchema, { id: s.id, name: s.name, ...(s.payload !== undefined ? { payload: valueToProto(s.payload) } : {}) });
}
export function signalFromProto(s: pb.Signal | undefined): Signal {
  const out: Signal = { id: s?.id ?? "", name: s?.name ?? "" };
  if (s?.payload) out.payload = valueFromProto(s.payload);
  return out;
}

export function waitToProto(w: WaitSpec): pb.WaitSpec {
  return create(pb.WaitSpecSchema, {
    on: WAIT_ON.to(w.on),
    ...(w.match ? { match: create(pb.SignalMatchSchema, { name: w.match.name, where: valuesToProto(w.match.where) }) } : {}),
    ...(w.timeout !== undefined ? { timeout: durationToProto(w.timeout) } : {}),
    ...(w.until !== undefined ? { until: timeToProto(w.until) } : {}),
    job: w.job ?? "",
  });
}
export function waitFromProto(w: pb.WaitSpec): WaitSpec {
  const out: WaitSpec = { on: WAIT_ON.from(w.on) };
  if (w.match) {
    out.match = { name: w.match.name };
    if (some(w.match.where)) out.match.where = valuesFromProto(w.match.where);
  }
  if (w.timeout) out.timeout = durationFromProto(w.timeout);
  if (w.until) out.until = timeFromProto(w.until);
  if (w.job) out.job = w.job;
  return out;
}

export function traceToProto(t: TraceContext): pb.TraceContext {
  return create(pb.TraceContextSchema, { traceparent: t.traceparent, tracestate: t.tracestate ?? "" });
}
export function traceFromProto(t: pb.TraceContext): TraceContext {
  return t.tracestate ? { traceparent: t.traceparent, tracestate: t.tracestate } : { traceparent: t.traceparent };
}

// ---------- the journal ----------

type Of<T extends JournalEntry["type"]> = Extract<JournalEntry, { type: T }>;
type Body = pb.JournalEntry["entry"];

function bodyToProto(e: JournalEntry): Body {
  switch (e.type) {
    case "run_started":
      return {
        case: "runStarted",
        value: create(pb.RunStartedSchema, {
          format: e.format,
          run: e.run,
          scope: e.scope,
          workflow: e.workflow ?? "",
          ...(e.trace ? { trace: traceToProto(e.trace) } : {}),
          graph: graphToProto(e.graph),
          input: payloadToProto(e.input),
          startKey: e.startKey ?? "",
          ...(e.actor !== undefined ? { actor: valueToProto(e.actor) } : {}),
          nodeTypes: { ...e.nodeTypes },
        }),
      };
    case "step_started":
      return { case: "stepStarted", value: create(pb.StepStartedSchema, { step: e.step, node: e.node, input: payloadToProto(e.input), key: e.key, attempt: e.attempt }) };
    case "step_done":
      return { case: "stepDone", value: create(pb.StepDoneSchema, { step: e.step, outputs: payloadToProto(e.outputs), port: e.port, next: [...e.next] }) };
    case "step_waiting":
      return { case: "stepWaiting", value: create(pb.StepWaitingSchema, { step: e.step, wait: waitToProto(e.wait), ...(e.deadline != null ? { deadline: timeToProto(e.deadline) } : {}) }) };
    case "step_failed": {
      const t = e.then;
      const then: pb.StepFailed["then"] =
        "retryAt" in t ? { case: "retryAt", value: timeToProto(t.retryAt) }
        : "port" in t ? { case: "failedPort", value: create(pb.FailedPortSchema, { next: [...t.next] }) }
        : "ask" in t ? { case: "ask", value: {} as never }
        : { case: "runFails", value: {} as never };
      return { case: "stepFailed", value: create(pb.StepFailedSchema, { step: e.step, attempt: e.attempt, message: e.message, then }) };
    }
    case "signal_received":
      return { case: "signalReceived", value: create(pb.SignalReceivedSchema, { signal: signalToProto(e.signal) }) };
    case "signal_taken":
      return { case: "signalTaken", value: create(pb.SignalTakenSchema, { signalId: e.signalId, step: e.step }) };
    case "step_timed_out":
      return { case: "stepTimedOut", value: create(pb.StepTimedOutSchema, { step: e.step, port: e.port ?? "", next: [...e.next] }) };
    case "job_cancel_requested":
      return { case: "jobCancelRequested", value: create(pb.JobCancelRequestedSchema, { step: e.step, job: e.job }) };
    case "step_reset":
      return { case: "stepReset", value: create(pb.StepResetSchema, { step: e.step, by: RESET_BY.to(e.by), ...(e.actor !== undefined ? { actor: valueToProto(e.actor) } : {}) }) };
    case "state_set":
      return { case: "stateSet", value: create(pb.StateSetSchema, { field: e.field, value: payloadToProto(e.value) }) };
    case "run_ended":
      return { case: "runEnded", value: create(pb.RunEndedSchema, { status: RUN_STATUS.to(e.status), code: e.code ?? "", reason: e.reason ?? "", outputs: valuesToProto(e.outputs) }) };
    default:
      throw invalid(`unknown journal entry: ${JSON.stringify((e as { type?: unknown }).type)}`);
  }
}

export function journalEntryToProto(e: JournalEntry): pb.JournalEntry {
  return create(pb.JournalEntrySchema, { seq: e.seq, at: timeToProto(e.at), entry: bodyToProto(e) });
}

/** A format-1 entry, keys in the engine's order. */
export function journalEntryFromProto(m: pb.JournalEntry): JournalEntry {
  const base = { seq: m.seq, at: m.at ? timeFromProto(m.at) : 0 };
  const b = m.entry;
  switch (b.case) {
    case "runStarted": {
      const v = b.value;
      const e = { ...base, type: "run_started", format: v.format, run: v.run, scope: v.scope } as Of<"run_started">;
      if (v.workflow) e.workflow = v.workflow;
      if (v.trace) e.trace = traceFromProto(v.trace);
      e.graph = graphFromProto(v.graph);
      e.input = payloadFromProto(v.input);
      if (v.startKey) e.startKey = v.startKey;
      if (v.actor) e.actor = valueFromProto(v.actor);
      e.nodeTypes = { ...v.nodeTypes };
      return e;
    }
    case "stepStarted": {
      const v = b.value;
      return { ...base, type: "step_started", step: v.step, node: v.node, input: payloadFromProto(v.input) as Record<string, Json> | BlobRef, key: v.key, attempt: v.attempt };
    }
    case "stepDone": {
      const v = b.value;
      return { ...base, type: "step_done", step: v.step, outputs: payloadFromProto(v.outputs) as Record<string, Json> | BlobRef, port: v.port, next: [...v.next] };
    }
    case "stepWaiting": {
      const v = b.value;
      if (!v.wait) throw invalid("step_waiting without a wait");
      return { ...base, type: "step_waiting", step: v.step, wait: waitFromProto(v.wait), deadline: v.deadline ? timeFromProto(v.deadline) : null };
    }
    case "stepFailed": {
      const v = b.value;
      const t = v.then;
      const then: Of<"step_failed">["then"] =
        t.case === "retryAt" ? { retryAt: timeFromProto(t.value) }
        : t.case === "failedPort" ? { port: "failed", next: [...t.value.next] }
        : t.case === "ask" ? { ask: true }
        : { runFails: true };
      return { ...base, type: "step_failed", step: v.step, attempt: v.attempt, message: v.message, then };
    }
    case "signalReceived":
      return { ...base, type: "signal_received", signal: signalFromProto(b.value.signal) };
    case "signalTaken":
      return { ...base, type: "signal_taken", signalId: b.value.signalId, step: b.value.step };
    case "stepTimedOut":
      return { ...base, type: "step_timed_out", step: b.value.step, port: b.value.port ? "timeout" : null, next: [...b.value.next] };
    case "jobCancelRequested":
      return { ...base, type: "job_cancel_requested", step: b.value.step, job: b.value.job };
    case "stepReset": {
      const e: Of<"step_reset"> = { ...base, type: "step_reset", step: b.value.step, by: RESET_BY.from(b.value.by) };
      if (b.value.actor) e.actor = valueFromProto(b.value.actor);
      return e;
    }
    case "stateSet":
      return { ...base, type: "state_set", field: b.value.field, value: payloadFromProto(b.value.value) };
    case "runEnded": {
      const v = b.value;
      const e: Of<"run_ended"> = { ...base, type: "run_ended", status: RUN_STATUS.from(v.status) as Of<"run_ended">["status"] };
      if (v.reason) e.reason = v.reason;
      if (some(v.outputs)) e.outputs = valuesFromProto(v.outputs);
      if (v.code) e.code = v.code;
      return e;
    }
    default:
      throw invalid("a journal entry with nothing in it");
  }
}

// ---------- the engine's calls ----------

export function startToProto(r: StartRequest): pb.StartRunRequest {
  return create(pb.StartRunRequestSchema, {
    scope: r.scope,
    workflow: r.workflow ?? "",
    graph: graphToProto(r.graph),
    ...(r.input !== undefined ? { input: valueToProto(r.input) } : {}),
    startKey: r.startKey ?? "",
    ...(r.actor !== undefined ? { actor: valueToProto(r.actor) } : {}),
    ...(r.trace ? { trace: traceToProto(r.trace) } : {}),
  });
}
export function startFromProto(m: pb.StartRunRequest): StartRequest {
  const out: StartRequest = { scope: m.scope, graph: graphFromProto(m.graph) };
  if (m.workflow) out.workflow = m.workflow;
  if (m.input) out.input = valueFromProto(m.input);
  if (m.startKey) out.startKey = m.startKey;
  if (m.actor) out.actor = valueFromProto(m.actor);
  if (m.trace?.traceparent) out.trace = traceFromProto(m.trace);
  return out;
}

export function listRunsToProto(q: ListRunsQuery): pb.ListRunsRequest {
  return create(pb.ListRunsRequestSchema, {
    scope: q.scope ?? "",
    workflow: q.workflow ?? "",
    status: (q.status ?? []).map(runStatusToProto),
    ...(q.before !== undefined ? { startedBefore: timeToProto(q.before) } : {}),
    limit: q.limit ?? 0,
    cursor: q.cursor ?? "",
    failedFirst: q.failedFirst ?? false,
    ...(q.order === "waiting" ? { order: pb.RunOrder.WAITING } : {}),
    waitingOn: (q.waitingOn ?? []).map((on) => WAIT_ON.to(on)),
  });
}
export function listRunsFromProto(m: pb.ListRunsRequest): ListRunsQuery {
  const q: ListRunsQuery = {};
  if (m.scope) q.scope = m.scope;
  if (m.workflow) q.workflow = m.workflow;
  if (m.status.length) q.status = m.status.map(runStatusFromProto);
  const before = m.startedBefore ?? m.before;   // started_before, else its old name
  if (before) q.before = timeFromProto(before);
  if (m.limit) q.limit = m.limit;
  if (m.cursor) q.cursor = m.cursor;
  if (m.failedFirst) q.failedFirst = true;
  if (m.order === pb.RunOrder.WAITING) q.order = "waiting";
  if (m.waitingOn.length) q.waitingOn = m.waitingOn.map((on) => WAIT_ON.from(on));
  return q;
}

export function runIndexRowToProto(r: RunIndexRow): pb.RunIndexRow {
  return create(pb.RunIndexRowSchema, {
    run: r.run,
    scope: r.scope,
    workflow: r.workflow,
    graphVersion: r.graphVersion,
    status: runStatusToProto(r.status),
    startedAt: timeToProto(r.startedAt),
    updatedAt: timeToProto(r.updatedAt),
    ...(r.endedAt !== undefined ? { endedAt: timeToProto(r.endedAt) } : {}),
    summary: r.summary ?? "",
    steps: r.steps,
    ...(r.deadline !== undefined ? { deadline: timeToProto(r.deadline) } : {}),
    ...(r.waitingOn !== undefined ? { waitingOn: WAIT_ON.to(r.waitingOn) } : {}),
  });
}
export function runIndexRowFromProto(m: pb.RunIndexRow | undefined): RunIndexRow {
  if (!m) throw invalid("a run without its index row");
  const r: RunIndexRow = {
    run: m.run,
    scope: m.scope,
    workflow: m.workflow,
    graphVersion: m.graphVersion,
    status: runStatusFromProto(m.status),
    startedAt: m.startedAt ? timeFromProto(m.startedAt) : 0,
    updatedAt: m.updatedAt ? timeFromProto(m.updatedAt) : 0,
    steps: m.steps,
  };
  if (m.endedAt) r.endedAt = timeFromProto(m.endedAt);
  if (m.summary) r.summary = m.summary;
  if (m.deadline) r.deadline = timeFromProto(m.deadline);
  if (m.waitingOn) r.waitingOn = WAIT_ON.from(m.waitingOn);
  return r;
}

export function stepViewToProto(s: StepView): pb.StepView {
  return create(pb.StepViewSchema, {
    step: s.step,
    node: s.node,
    status: stepStatusToProto(s.status),
    attempts: s.attempts,
    ...(s.startedAt !== undefined ? { startedAt: timeToProto(s.startedAt) } : {}),
    ...(s.endedAt !== undefined ? { endedAt: timeToProto(s.endedAt) } : {}),
    firstSeq: s.firstSeq ?? 0,
    lastSeq: s.lastSeq ?? 0,
    ...(s.waitingOn ? { waitingOn: waitToProto(s.waitingOn) } : {}),
    ...(s.deadline != null ? { deadline: timeToProto(s.deadline) } : {}),
    error: s.error ?? "",
    ...(s.items !== undefined ? { items: s.items } : {}),
  });
}
/** As the engine builds it: a step with a wait has a deadline, null when it has none. */
export function stepViewFromProto(m: pb.StepView): StepView {
  const s: StepView = { step: m.step, node: m.node, status: stepStatusFromProto(m.status), attempts: m.attempts };
  if (m.startedAt) s.startedAt = timeFromProto(m.startedAt);
  if (m.endedAt) s.endedAt = timeFromProto(m.endedAt);
  if (m.firstSeq) s.firstSeq = m.firstSeq;
  if (m.lastSeq) s.lastSeq = m.lastSeq;
  if (m.waitingOn) {
    s.waitingOn = waitFromProto(m.waitingOn);
    s.deadline = m.deadline ? timeFromProto(m.deadline) : null;
  } else if (m.deadline) s.deadline = timeFromProto(m.deadline);
  if (m.error) s.error = m.error;
  if (m.items !== undefined) s.items = m.items;
  return s;
}

export function runViewToProto(v: RunView): pb.RunView {
  return create(pb.RunViewSchema, {
    index: runIndexRowToProto(v.index),
    graph: graphToProto(v.graph),
    input: valueToProto(v.input ?? null),
    steps: v.steps.map(stepViewToProto),
    outputs: valuesToProto(v.outputs),
    lastSeq: v.lastSeq,
  });
}
export function runViewFromProto(m: pb.RunView): RunView {
  const v: RunView = { index: runIndexRowFromProto(m.index), graph: graphFromProto(m.graph), input: m.input ? valueFromProto(m.input) : null, steps: m.steps.map(stepViewFromProto), lastSeq: m.lastSeq };
  if (some(m.outputs)) v.outputs = valuesFromProto(m.outputs);
  return v;
}

// ---------- the host's calls ----------

export function stepRequestToProto(r: StepRequest): pb.RunStepRequest {
  const resume: pb.RunStepRequest["resume"] = !r.resume ? { case: undefined } : "signal" in r.resume ? { case: "signal", value: signalToProto(r.resume.signal) } : { case: "timedOut", value: {} as never };
  return create(pb.RunStepRequestSchema, {
    run: r.run,
    step: r.step,
    node: nodeToProto(r.node),
    input: valuesToProto(r.input),
    key: r.key,
    attempt: r.attempt,
    deadline: timeToProto(r.deadline),
    scope: r.scope,
    ...(r.actor !== undefined ? { actor: valueToProto(r.actor) } : {}),
    resume,
    ...(r.trace ? { trace: traceToProto(r.trace) } : {}),
  });
}
export function stepRequestFromProto(m: pb.RunStepRequest): StepRequest {
  if (!m.node) throw invalid("a step request without its node");
  const r: StepRequest = { run: m.run, step: m.step, node: nodeFromProto(m.node), input: valuesFromProto(m.input), key: m.key, attempt: m.attempt, deadline: m.deadline ? timeFromProto(m.deadline) : 0, scope: m.scope };
  if (m.actor) r.actor = valueFromProto(m.actor);
  if (m.resume.case === "signal") r.resume = { signal: signalFromProto(m.resume.value) };
  else if (m.resume.case === "timedOut") r.resume = { timedOut: true };
  if (m.trace?.traceparent) r.trace = traceFromProto(m.trace);
  return r;
}

export function stepResultToProto(r: StepResult): pb.RunStepResponse {
  if ("done" in r) return create(pb.RunStepResponseSchema, { result: { case: "done", value: create(pb.StepDoneResultSchema, { outputs: valuesToProto(r.done.outputs), port: r.done.port ?? "" }) } });
  if ("wait" in r) return create(pb.RunStepResponseSchema, { result: { case: "wait", value: waitToProto(r.wait) } });
  if ("failed" in r) {
    const f = r.failed;
    return create(pb.RunStepResponseSchema, {
      result: { case: "failed", value: create(pb.StepFailedResultSchema, { message: f.message, ...(f.retryable !== undefined ? { retryable: f.retryable } : {}), unknownOutcome: f.unknownOutcome ?? false }) },
    });
  }
  throw invalid("a step result is done, wait or failed");
}
export function stepResultFromProto(m: pb.RunStepResponse): StepResult {
  const r = m.result;
  switch (r.case) {
    case "done": {
      const done: { outputs?: Record<string, Json>; port?: string } = {};
      if (some(r.value.outputs)) done.outputs = valuesFromProto(r.value.outputs);
      if (r.value.port) done.port = r.value.port;
      return { done };
    }
    case "wait":
      return { wait: waitFromProto(r.value) };
    case "failed": {
      const failed: { message: string; retryable?: boolean; unknownOutcome?: boolean } = { message: r.value.message };
      if (r.value.retryable !== undefined) failed.retryable = r.value.retryable;
      if (r.value.unknownOutcome) failed.unknownOutcome = true;
      return { failed };
    }
    default:
      throw invalid("a step result is done, wait or failed");
  }
}
