// The engine's contract: every package builds against these types, and only the lead changes them.
// A change here is a post in the build thread first (who it breaks, why), then one commit that fixes every user.
//
// Formats on the wire and on disk are proto3 JSON of proto/buffaflow/v1/*.proto. These types mirror them.
// The core imports nothing from Cloudflare, Node or Spacesheep: a store, a timer, a lock and a host are handed in.

// ---------- values ----------

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** A run's id: "run_" + 26 chars (ULID-like, sortable by start time). */
export type RunId = string;

/**
 * A step's id inside its run: the node id, plus the For-each path when inside one.
 * "notify", "send[3]", "send[3].fmt[0]". Stable across replays: the same graph and journal give the same ids.
 */
export type StepId = string;

/** A big value kept outside the journal (over STORE_INLINE_LIMIT bytes of JSON). */
export interface BlobRef {
  blob: string; // the store's id for it: "sha256:<hex>"
  bytes: number;
}

/** Values over this many bytes of JSON go to putBlob and the journal keeps a BlobRef. */
export const STORE_INLINE_LIMIT = 16 * 1024;

/** Journal format version. Every journal's first entry names it; a reader refuses a newer one. */
export const JOURNAL_FORMAT = 1;

// ---------- graph (graph.proto) ----------

export interface Graph {
  nodes: GraphNode[];
  wires: GraphWire[];
  state?: GraphStateField[];
  /** Set by whoever saves the graph; a run keeps the version it started on. */
  version: string;
}

export interface GraphNode {
  id: string; // ^[a-z][a-z0-9_]{0,31}$
  type: string; // "flow.router", "spacesheep.record.set"
  values?: Record<string, Json>;
  label?: string;
  at?: { x: number; y: number };
  retry?: RetryPolicy;
  /** proto Duration as JSON: "30s", "1.5s". */
  timeout?: string;
  /** Inputs a {{ node.port }} ref in a text value added to this node; the save checks each comes from upstream. */
  refInputs?: PortSpec[];
}

export interface RetryPolicy {
  maxAttempts: number;
  initialInterval?: string; // default "1s"
  backoff?: number; // default 2
  maxInterval?: string; // default "5m"
}

export interface PortRef {
  node: string;
  port: string;
}

export interface GraphWire {
  from: PortRef;
  to: PortRef;
  side?: boolean;
  default?: Json;
}

export interface GraphStateField {
  name: string;
  type: string;
  default?: Json;
  scope?: "GRAPH_STATE_SCOPE_UNSPECIFIED" | "GRAPH_STATE_SCOPE_EVERY_RUN";
}

export type NodeKind = "event" | "action" | "value" | "flow";

export interface PortSpec {
  name: string;
  execution?: boolean;
  type?: string;
  required?: boolean;
  description?: string;
  /**
   * Values the editor offers in a picker for this input (a host's sessions, say); the field still takes typed text, a {{ ref }} or a wire.
   * On a port of type "choice" they are all it takes: a save refuses a typed value that isn't one of them (a {{ ref }} or a wire still goes).
   */
  choices?: PortChoice[];
  /** A message-typed port's fields, from its proto: what the editor opens it into. */
  fields?: PortSpec[];
  /**
   * The node's own setting, not a port: it takes a typed or picked value (the same `choices`) but never a wire, so the
   * editor draws no dot for it and lists it first in the panel. A value node's own value is one (a Collection's collection).
   */
  setting?: boolean;
  /**
   * What the step does with this input when it's left empty: the value it uses instead, declared so nothing a node
   * does is hidden. The editor shows `label` in the empty field, greyed, as the value it will use ("you", "primary",
   * "US1"). A required input has none: it can't be left empty.
   */
  default?: PortDefault;
  /**
   * A record port's fields while the node's input `for.port` holds `for.value` (a record under a picked collection),
   * as PortChoice.for: the editor offers them as {{ }} paths into the port. The first that fits is used; the port's
   * type is unchanged, so its wires and the check are too.
   */
  fieldsFor?: PortFieldsFor[];
}

/** A port's fields while an input of the node holds a value (PortSpec.fieldsFor). */
export interface PortFieldsFor {
  for: { port: string; value: string };
  fields: PortSpec[];
}

/** An input's declared default (PortSpec.default). */
export interface PortDefault {
  /** What the panel shows, in a person's words: "you", "primary", "first connected (Tavily)". */
  label: string;
  /** The value the step uses, when it's a fixed one ("datadoghq.com", 25). Unset: worked out at run time (the maker, the account's live one). */
  value?: Json;
}

/** One value a port's picker offers. `at`: when it was last active, in ms; shown as "5 min ago". */
export interface PortChoice {
  value: string;
  label: string;
  detail?: string;
  at?: number;
  /** Offered only while the node's input `port` holds `value` (a space's collections, under that space). Unset: always. */
  for?: { port: string; value: string };
}

/** What the engine must know about a node type to walk a graph. Flow types are built into the core. */
export interface NodeTypeInfo {
  name: string;
  kind: NodeKind;
  inputs: PortSpec[];
  outputs: PortSpec[]; // every action has execution outputs "then" and "failed"
  /** Default per-attempt timeout, as a Duration string. Unset: "60s". */
  timeout?: string;
  /** Node type version: a run resumed after a type's code changed sees a different version in its journal. */
  version?: string;
  /** "When a pull request is merged", for the add-node menu. */
  title?: string;
  /** One line on what it does, for the add-node list. Unset: not said. */
  description?: string;
  /** What its run may wait on, each with its default timeout. Empty: its run never waits. */
  mayWait?: { on: WaitSpec["on"]; timeout?: string }[];
  /** "changes": running it changes something outside the run (writes, sends, merges); "reads": it only reads. Unset: not said. */
  effect?: "reads" | "changes";
  /** Display group, the integration it belongs to ("GitHub", "Linear"). Unset: grouped by kind. */
  group?: string;
  /** Display section, the level above `group` ("Core", "Integrations", "Flow"). The host decides sections, groups and
   * their order: the add-node list keeps the order the host lists its types in. Unset: the groups alone. */
  section?: string;
  /** An event type: a run it starts runs contained. */
  contained?: boolean;
  /** A resource's value node (node.proto's `(buffaflow.v1.value)`): the engine makes its output, the resource's full
   * name ("boards/b1/columns/todo"), from its inputs, and asks no host. */
  resource?: { type: string; pattern: string };
}

// ---------- the host: Spacesheep (or a test, or the CLI's stand-ins) ----------

export interface StepRequest {
  run: RunId;
  step: StepId;
  node: GraphNode;
  /** Every data input, resolved: wired values, typed values, defaults. */
  input: Record<string, Json>;
  /** Idempotency key: "<run>/<step>". The same on every attempt and every replay of this step. */
  key: string;
  attempt: number; // from 1
  /** ms since epoch: the host should give up by then. */
  deadline: number;
  /** The scope the run was started in (a space id): limits and access are per scope. */
  scope: string;
  /** Opaque: who the run acts as, as Spacesheep gave it at start (Spacesheep seals it). The engine only carries it. */
  actor?: Json;
  /**
   * Set when a step that answered `wait` is run again: the signal that woke it, or its deadline passing.
   * The host turns it into outputs and a port (an answer "approve" -> port "yes"). Same key as the first call.
   * A wait on: "time" never comes back here: the engine finishes it itself on port "then".
   */
  resume?: { signal: Signal } | { timedOut: true };
  /** W3C trace context of this step's span, so the host's own spans join the run's trace. */
  trace?: TraceContext;
}

export type StepResult =
  /** Finished. `outputs` by data port; `port` is the execution output to follow (default "then"). */
  | { done: { outputs?: Record<string, Json>; port?: string } }
  /** Park the step until a signal matches or the deadline passes (then its "timeout" port, else it fails). */
  | { wait: WaitSpec }
  /**
   * Failed this attempt. retryable: false skips the remaining retries.
   * unknownOutcome: the side effect may have happened (a send timed out): the engine never retries it, it parks the
   * step waiting on an answer {kind: "unknown_outcome"} so a person decides: retry, skip or fail. That answer is a
   * Signal named "answer" with payload {decision: "retry" | "skip" | "fail"}; the engine acts on it itself.
   */
  | { failed: { message: string; retryable?: boolean; unknownOutcome?: boolean } };

export interface WaitSpec {
  on: "answer" | "event" | "job" | "time";
  /** Signals whose `name` equals this, and whose payload contains every key/value here, wake the step. */
  match?: { name: string; where?: Record<string, Json> };
  /** Duration string. Required for every wait except on: "time" (which uses `until`). Max "366d". */
  timeout?: string;
  /** on: "time" only: ms since epoch. */
  until?: number;
  /** on: "job" only: the job id the host started (a box or machine hand-off), so cancel can reach it. */
  job?: string;
}

export interface Host {
  /** Run one non-flow node. Must be safe to call again with the same key (it is, after a crash or deploy). */
  runStep(req: StepRequest): Promise<StepResult>;
  /** Called on cancel for every step parked on a job. Best effort; the engine records that it asked. */
  cancelJob?(req: { run: RunId; step: StepId; job: string; key: string }): Promise<void>;
  /** The registry. undefined: an unknown type, and the run fails at start with its name. */
  nodeType(name: string): NodeTypeInfo | undefined;
}

// ---------- signals ----------

export interface Signal {
  /** The sender's id for it: a second signal with the same id is dropped (recorded once). */
  id: string;
  name: string; // "answer", "github.pr.merged", "job.done"
  payload?: Json;
}

// ---------- the journal (journal.proto) ----------

interface EntryBase {
  /** 1, 2, 3… per run, no gaps. */
  seq: number;
  /** ms since epoch, from the clock handed in. */
  at: number;
}

export type JournalEntry = EntryBase &
  (
    | {
        type: "run_started";
        format: number; // JOURNAL_FORMAT
        run: RunId;
        scope: string;
        workflow?: string; // the start call's workflow, so the index row is rebuilt from the journal alone
        trace?: TraceContext; // the run's trace, kept so every later wake and step joins it
        graph: Graph; // pinned: the whole graph, not a reference
        input: Json | BlobRef;
        startKey?: string;
        actor?: Json;
        nodeTypes: Record<string, string>; // type name -> version, as seen at start
      }
    | { type: "step_started"; step: StepId; node: string; input: Record<string, Json> | BlobRef; key: string; attempt: number }
    | {
        type: "step_done";
        step: StepId;
        outputs: Record<string, Json> | BlobRef;
        port: string; // the execution output taken
        /** The steps this makes ready, written in the same append as the result. */
        next: StepId[];
      }
    | { type: "step_waiting"; step: StepId; wait: WaitSpec; deadline: number | null }
    | {
        type: "step_failed";
        step: StepId;
        attempt: number;
        message: string;
        /** What happens next: a retry at a time, the node's "failed" port, a person's answer, or the run fails. */
        then: { retryAt: number } | { port: "failed"; next: StepId[] } | { ask: true } | { runFails: true };
      }
    | { type: "signal_received"; signal: Signal }
    | { type: "signal_taken"; signalId: string; step: StepId }
    | { type: "step_timed_out"; step: StepId; port: "timeout" | null; next: StepId[] }
    | { type: "job_cancel_requested"; step: StepId; job: string }
    | { type: "step_reset"; step: StepId; by: "retry" | "reset"; actor?: Json }
    | { type: "state_set"; field: string; value: Json | BlobRef }
    | {
        type: "run_ended";
        status: "done" | "failed" | "cancelled";
        /** Why it failed, for code: "journal_full", "items_too_big", "step_failed", "timed_out"... Unset on older journals. */
        code?: string;
        reason?: string;
        outputs?: Record<string, Json>;
      }
  );

export type JournalEntryType = JournalEntry["type"];
/** An entry before the store numbers it. */
export type NewEntry = DistributiveOmit<JournalEntry, "seq">;
type DistributiveOmit<T, K extends keyof any> = T extends unknown ? Omit<T, K> : never;

// ---------- storage, time, locks ----------

export class ConflictError extends Error {
  run: RunId;
  expected: number;
  actual: number;
  constructor(run: RunId, expected: number, actual: number) {
    super(`journal of ${run} is at ${actual}, not ${expected}`);
    this.run = run;
    this.expected = expected;
    this.actual = actual;
  }
}

export type RunStatus = "running" | "waiting" | "done" | "failed" | "cancelled";

/** One row per run, kept up to date by the engine after each append. The runs list reads only these. */
export interface RunIndexRow {
  run: RunId;
  scope: string;
  workflow: string; // the graph's id from the host's start call ("" when none)
  graphVersion: string;
  status: RunStatus;
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
  /** For the list: the step that failed, or what it waits on. */
  summary?: string;
  /**
   * While it waits: the soonest deadline (ms) among the steps it waits on. Unset: it isn't waiting, or none of
   * those steps has a deadline. The list of waiting runs orders by it without reading each run.
   */
  deadline?: number;
  /**
   * While it waits: what it waits on. Of several waiting steps, the first of answer, event, job, time, so a run
   * with a question open lists among the questions. Unset: it isn't waiting.
   */
  waitingOn?: WaitOn;
  steps: number; // step_done count
}

export type WaitOn = WaitSpec["on"];

export interface ListRunsQuery {
  scope?: string;
  workflow?: string;
  status?: RunStatus[];
  /** Runs started before this (ms), newest first. */
  before?: number;
  limit?: number; // default 50, max 500
  /** Opaque cursor from the last page. */
  cursor?: string;
  /** Failed runs first, then the rest newest first (the UI's default). */
  failedFirst?: boolean;
  /**
   * "waiting": only waiting runs, in the order a person works through them: questions, then events, jobs and
   * timers (a row that doesn't say what it waits on comes last); in each the soonest deadline, then the ones with
   * none by longest wait (oldest updatedAt). Paged with `cursor` as usual. `status`, `before` and `failedFirst` are
   * refused with it.
   */
  order?: "waiting";
  /** With order "waiting": only runs waiting on one of these. */
  waitingOn?: WaitOn[];
}

export interface RunStore {
  /**
   * Append entries atomically, numbering them from expectSeq + 1. All or none are written.
   * Throws ConflictError when the journal's last seq isn't expectSeq (another writer got there first).
   * Returns the last seq written.
   */
  append(run: RunId, entries: NewEntry[], expectSeq: number): Promise<number>;
  /** Entries with seq > afterSeq, in order. */
  read(run: RunId, afterSeq?: number, limit?: number): Promise<JournalEntry[]>;
  lastSeq(run: RunId): Promise<number>; // 0 for no journal

  putIndex(row: RunIndexRow): Promise<void>;
  getIndex(run: RunId): Promise<RunIndexRow | undefined>;
  listRuns(q: ListRunsQuery): Promise<{ runs: RunIndexRow[]; cursor?: string }>;

  /** One run per start key per scope: returns the run that holds the key (this one if it was free). */
  claimStartKey(scope: string, startKey: string, run: RunId): Promise<RunId>;

  putBlob(data: Uint8Array): Promise<BlobRef>; // content-addressed: same bytes, same ref
  getBlob(ref: BlobRef): Promise<Uint8Array>;

  /** "Every run" state fields, kept across a workflow's runs. */
  getSharedState(scope: string, workflow: string): Promise<Record<string, Json>>;
  setSharedState(scope: string, workflow: string, field: string, value: Json): Promise<void>;
}

export interface Clock {
  now(): number;
}

/** One wake-up per run: scheduling again replaces it. At-least-once: a wake may come twice, or late. */
export interface Timer {
  wakeAt(run: RunId, at: number): Promise<void>;
  clear(run: RunId): Promise<void>;
}

/** One writer per run at a time, across processes for the SQLite and Postgres stores. */
export interface Lock {
  withRun<T>(run: RunId, fn: () => Promise<T>): Promise<T>;
}

/** Per scope: at most `concurrent` steps of a node type at once, `perMinute` starts a minute. */
export interface Limiter {
  acquire(scope: string, nodeType: string): Promise<{ ok: true; release: () => Promise<void> } | { ok: false; retryAt: number }>;
}

export interface Ids {
  run(): RunId;
}

export interface EngineOptions {
  store: RunStore;
  timer: Timer;
  lock: Lock;
  clock: Clock;
  host: Host;
  ids: Ids;
  limiter?: Limiter;
  /** Called after every append, for live views (WatchRun) and the index. */
  onAppend?: (run: RunId, entries: JournalEntry[]) => void;
  /** A run whose journal would pass this many entries fails with code "journal_full" (default MAX_JOURNAL_ENTRIES). */
  maxJournalEntries?: number;
  /** Spans and metrics. Off when unset: a no-op, no cost. */
  telemetry?: Telemetry;
}

// ---------- telemetry ----------

/** W3C trace context (https://www.w3.org/TR/trace-context/). */
export interface TraceContext {
  traceparent: string;
  tracestate?: string;
}

export type TelemetryAttrs = Record<string, string | number | boolean>;

/** Where a span goes: under a parent, or a new root with a span link to another span (`link`), or a new root. */
export type SpanParent = TraceContext | { link: TraceContext } | undefined;

/** The open span, for fn: more attributes, and `fail` to mark it an error without throwing. */
export interface SpanHandle {
  set(attrs: TelemetryAttrs): void;
  fail(message: string): void;
}

/**
 * What the engine reports, to map onto OpenTelemetry; the host app picks the SDK and exporter. Telemetry must never fail or slow a run: an
 * implementation catches its own errors, and the engine never awaits anything but `span`'s fn.
 */
export interface Telemetry {
  /**
   * Runs fn inside a span and gives fn the span's context and a handle on it. The span is a child of `parent`, or a
   * new root linked to `parent.link`, or (undefined) a new root.
   */
  span<T>(name: string, attrs: TelemetryAttrs, parent: SpanParent, fn: (ctx: TraceContext | undefined, span: SpanHandle) => Promise<T>): Promise<T>;
  /** A counter (monotonic sum). */
  count(name: string, value: number, attrs?: TelemetryAttrs): void;
  /** A histogram value (durations in ms, sizes in bytes). */
  record(name: string, value: number, attrs?: TelemetryAttrs): void;
  /** false: count and record do nothing, so the engine doesn't work out their values (spans still run). */
  metrics?: boolean;
}

// ---------- the engine's calls (runs.proto) ----------

export interface StartRequest {
  scope: string;
  workflow?: string;
  graph: Graph;
  input?: Json;
  startKey?: string;
  actor?: Json;
  /** The caller's trace context: the run's trace becomes a child of it. */
  trace?: TraceContext;
}

export interface StepView {
  step: StepId;
  node: string;
  status: "not_run" | "running" | "waiting" | "done" | "failed" | "timed_out" | "cancelled" | "skipped";
  attempts: number;
  startedAt?: number;
  endedAt?: number;
  /** seq of its step_started and its last entry, for GetPayload. */
  firstSeq?: number;
  lastSeq?: number;
  waitingOn?: WaitSpec;
  deadline?: number | null;
  error?: string;
  /** A For each step: how many items it has, started or not. */
  items?: number;
}

export interface RunView {
  index: RunIndexRow;
  graph: Graph;
  input: Json;
  steps: StepView[]; // in start order; nodes that never ran appear once with status "not_run"
  outputs?: Record<string, Json>;
  lastSeq: number;
}

export interface EngineApi {
  start(req: StartRequest): Promise<{ run: RunId; existing: boolean }>;
  signal(run: RunId, signal: Signal): Promise<void>;
  cancel(run: RunId, reason: string, actor?: Json): Promise<void>;
  /** The timer fired, or a process restarted: replay the journal and carry on. Safe to call any time. */
  wake(run: RunId): Promise<void>;

  // read calls
  listRuns(q: ListRunsQuery): Promise<{ runs: RunIndexRow[]; cursor?: string }>;
  getRun(run: RunId): Promise<RunView | undefined>;
  /** One page, in seq order: at most `limit` entries (default and most: EVENTS_PAGE_MAX). Page on with the last seq. */
  listRunEvents(run: RunId, afterSeq?: number, limit?: number): Promise<JournalEntry[]>;
  getPayload(run: RunId, seq: number): Promise<Json>; // the entry's input/outputs, blobs resolved, secrets removed
  watchRun(run: RunId, afterSeq?: number): AsyncIterable<JournalEntry>;
  exportJournal(run: RunId): Promise<string>; // JSONL, first line {"format":1,"run":...}; small runs: whole string in memory
  /** The same JSONL as exportJournal, a page of lines at a time: for big runs and for HTTP. */
  exportJournalPages(run: RunId): AsyncIterable<string>;

  // change calls
  retryStep(run: RunId, step: StepId, actor?: Json): Promise<void>;
  resetToNode(run: RunId, node: string, actor?: Json): Promise<void>;
}

/**
 * HTTP for the runs UI, served the same by the Worker and by the local dev server (`buffaflow dev`).
 * JSON bodies; errors are {error: {code, message}}: 400 invalid, 403 forbidden (dev: not a local origin), 404 not_found,
 * 409 conflict, 413 too_large, 429 too_many_watchers, 500 internal. Limits: docs/semantics.md section 10.
 *
 *   GET  /v1/runs?scope&workflow&status=failed,waiting&before&limit&cursor&failedFirst=1 -> {runs, cursor?}
 *   POST /v1/runs                         {scope, workflow?, graph, input?, startKey?}  -> {run, existing}
 *   GET  /v1/runs/:run                                                                  -> RunView
 *   GET  /v1/runs/:run/events?after&limit                                               -> {events: JournalEntry[]}
 *   GET  /v1/runs/:run/payload/:seq                                                     -> Json
 *   GET  /v1/runs/:run/watch?after         text/event-stream, one JournalEntry per `data:` line
 *   GET  /v1/runs/:run/journal             application/x-ndjson (ExportJournal)
 *   POST /v1/runs/:run/signal              Signal
 *   POST /v1/runs/:run/cancel              {reason}
 *   POST /v1/runs/:run/retry               {step}
 *   POST /v1/runs/:run/reset               {node}
 *
 * Workflows and node types, for the library's full UI. Served by the dev server (graphs kept as JSON
 * files in a folder) and by any host that keeps graphs; the Worker answers 404, as Spacesheep owns graphs there.
 *   GET  /v1/node-types                    -> {types: NodeTypeInfo[]}
 *   GET  /v1/workflows?scope&includeArchived=1 -> {workflows: WorkflowSummary[]}  (archived ones only when asked)
 *   GET  /v1/workflows/:id                 -> {id, graph, updatedAt, archivedAt?}
 *   PUT  /v1/workflows/:id                 {graph}   -> {id, updatedAt, problems: GraphProblem[]}  (saved even with problems)
 *   POST /v1/workflows/:id/archive         {archived: boolean}  -> {id, archivedAt?}  (true archives, false restores;
 *                                          nothing is deleted; the host pauses its trigger rule, and a restore
 *                                          doesn't turn the rule back on)
 *   POST /v1/graphs/check                  {graph}   -> {problems: GraphProblem[]}
 *   GET  /v1/settings                      -> SettingsView (404: the host does not say)
 */
export const HTTP_PREFIX = "/v1";

/** Most entries listRunEvents gives in one answer. */
export const EVENTS_PAGE_MAX = 5_000;
/** A run's journal cap: keeps a run's state and getRun well inside a Durable Object's 128 MB. */
export const MAX_JOURNAL_ENTRIES = 200_000;

export interface WorkflowSummary {
  id: string;
  name?: string;
  nodes: number;
  updatedAt: number;
  /** Its newest run's status, when the host knows it. */
  lastRun?: { run: RunId; status: RunStatus; startedAt: number };
  /** Who its runs run as: a display name, never an email address. Unset: not said (the engine and the dev library). */
  runsAs?: string;
  /** When it was archived. Unset: it isn't. Archived ones are listed only when asked for (includeArchived). */
  archivedAt?: number;
}

/** Limits by node type ("*" for every type), per scope. The same shape the stores and the Worker's LIMITS use. */
export type LimitConfig = Record<string, { concurrent?: number; perMinute?: number }>;

/** What the settings page shows: read-only, from the host's config and env. Never a secret (no OTLP headers). */
export interface SettingsView {
  limits: LimitConfig;
  telemetry: { endpoint?: string; service?: string };
}

/** One thing wrong with a graph, from a check that reports every problem, not only the first. */
export interface GraphProblem {
  /** The node, and the port when it is about one, or the wire as "from.port->to.port". */
  node?: string;
  port?: string;
  wire?: string;
  message: string;
  severity: "error" | "warning";
}
