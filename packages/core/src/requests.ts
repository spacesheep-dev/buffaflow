// What comes in over HTTP (and the Worker's RPC), checked before it reaches the engine: body sizes, each body's
// shape, query numbers, and one way to turn an error into {error: {code, message}}. Used by the Worker's /v1 and by
// the dev server, so both refuse the same things with the same words. Every refusal names the field.
import { ConflictError } from "./contract.ts";
import type { Graph, Json, Signal, StartRequest, TraceContext } from "./contract.ts";
import { EngineError, fromUtf8, isObject } from "./util.ts";

/** The most a request body may be, in bytes, by what it carries. Past it the answer is 413 `too_large`. */
export const BODY_MAX = {
  /** POST /runs: a graph and its input. */
  start: 10 * 1024 * 1024,
  /** PUT /workflows/:id and POST /graphs/check: a graph. */
  graph: 10 * 1024 * 1024,
  /** POST /runs/:run/signal: a name and its payload. */
  signal: 1024 * 1024,
  /** cancel, retry, reset: a few words. */
  change: 64 * 1024,
} as const;

/** The deepest a JSON body may nest. Deeper is refused: recursion over it would overflow the stack. */
export const JSON_DEPTH_MAX = 100;
/** The longest a name may be: a scope, a workflow, a start key, a signal's id or name, a step, a node. */
export const NAME_MAX = 256;
/** The longest a cancel's reason may be. */
export const REASON_MAX = 2_000;
/** Open live views (watchRun over HTTP) one run takes at a time. One more is 429 `too_many_watchers`. */
export const WATCHERS_PER_RUN_MAX = 32;
/** Bytes a live view may have waiting for a slow reader before it is dropped (the reader reconnects from its last seq). */
export const WATCH_BUFFER_MAX = 1024 * 1024;

const invalid = (message: string): EngineError => new EngineError("invalid", message);

/** A body over its limit: 413. */
export class TooLargeError extends Error {
  code = "too_large";
  status = 413;
  constructor(limit: number) {
    super(`the body is over ${limit >= 1024 * 1024 ? `${limit / (1024 * 1024)} MB` : `${limit / 1024} KB`}`);
    this.name = "TooLargeError";
  }
}

/** One more live view than a run takes: 429. */
export class TooManyWatchersError extends Error {
  code = "too_many_watchers";
  status = 429;
  constructor(run: string) {
    super(`run ${run} has ${WATCHERS_PER_RUN_MAX} live views open already; close one and try again`);
    this.name = "TooManyWatchersError";
  }
}

// ---------- bodies ----------

/** A request body's bytes to its JSON object. Empty is {}. Not JSON, not an object, or nested too deep: `invalid`. */
export function parseBody(bytes: Uint8Array): Record<string, unknown> {
  const text = fromUtf8(bytes);
  if (!text.trim()) return {};
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw invalid("body: must be JSON");
  }
  if (!isObject(v)) throw invalid("body: must be a JSON object");
  if (deeperThan(v, JSON_DEPTH_MAX)) throw invalid(`body: nests deeper than ${JSON_DEPTH_MAX} levels`);
  return v;
}

/** Does this value nest deeper than `max` levels? Walked with a list, not recursion. */
export function deeperThan(v: unknown, max: number): boolean {
  const held = (x: unknown): x is object => typeof x === "object" && x !== null;
  // `level` is every list and object nested `depth` deep.
  let level: object[] = held(v) ? [v] : [];
  for (let depth = 1; level.length; depth++) {
    if (depth > max) return true;
    const next: object[] = [];
    for (const x of level) for (const y of Array.isArray(x) ? x : Object.values(x)) if (held(y)) next.push(y);
    level = next;
  }
  return false;
}

function name(v: unknown, field: string, max = NAME_MAX): string {
  if (typeof v !== "string" || !v) throw invalid(`${field}: must be a string, and not empty`);
  if (v.length > max) throw invalid(`${field}: must be at most ${max} characters`);
  return v;
}

const TRACEPARENT = /^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/i;

/** A W3C trace context. A header's that is malformed is ignored (the spec says so); a body's is refused. */
export function traceContext(traceparent: unknown, tracestate: unknown, field?: string): TraceContext | undefined {
  if (typeof traceparent !== "string" || !TRACEPARENT.test(traceparent.trim())) {
    if (field) throw invalid(`${field}.traceparent: must be a W3C traceparent (00-<32 hex>-<16 hex>-<2 hex>)`);
    return undefined;
  }
  const tc: TraceContext = { traceparent: traceparent.trim() };
  if (typeof tracestate === "string" && tracestate && tracestate.length <= 512) tc.tracestate = tracestate;
  else if (field && tracestate !== undefined) throw invalid(`${field}.tracestate: must be a string of at most 512 characters`);
  return tc;
}

/**
 * POST /runs, and the Worker's start over RPC. Gives back only the fields a start takes. `scope` falls back to
 * `defaultScope` when the host has one (the dev server).
 */
export function startRequest(body: unknown, defaultScope?: string): StartRequest {
  if (!isObject(body as Json)) throw invalid("body: must be a JSON object");
  const b = body as Record<string, unknown>;
  const scope = b.scope === undefined && defaultScope !== undefined ? defaultScope : b.scope;
  if (scope === undefined) throw invalid("scope: is required");
  const req: StartRequest = { scope: name(scope, "scope"), graph: graphShape(b.graph, "graph") };
  if (b.workflow !== undefined) req.workflow = name(b.workflow, "workflow");
  if (b.startKey !== undefined && b.startKey !== null) req.startKey = name(b.startKey, "startKey");
  if (b.input !== undefined) req.input = b.input as Json;
  if (b.actor !== undefined) req.actor = b.actor as Json;
  if (b.trace !== undefined) {
    if (!isObject(b.trace as Json)) throw invalid("trace: must be an object with a traceparent");
    const t = b.trace as Record<string, unknown>;
    req.trace = traceContext(t.traceparent, t.tracestate, "trace")!;
  }
  return req;
}

/** POST /runs/:run/signal. `id` may be left out where the host makes one up (the dev server). */
export function signalBody(body: Record<string, unknown>): { id?: string; name: string; payload?: Json } {
  const out: { id?: string; name: string; payload?: Json } = { name: name(body.name === undefined ? missing("name") : body.name, "name") };
  if (body.id !== undefined) out.id = name(body.id, "id");
  if (body.payload !== undefined) out.payload = body.payload as Json;
  return out;
}

/** A whole Signal: the Worker's signal over RPC and HTTP, where the sender's id is what makes a resend safe. */
export function signalRequest(body: unknown): Signal {
  if (!isObject(body as Json)) throw invalid("body: must be a JSON object");
  const s = signalBody(body as Record<string, unknown>);
  if (s.id === undefined) throw invalid("id: is required");
  return s as Signal;
}

/** POST /runs/:run/cancel. */
export function cancelBody(body: Record<string, unknown>): { reason?: string; actor?: Json } {
  const out: { reason?: string; actor?: Json } = {};
  if (body.reason !== undefined) {
    if (typeof body.reason !== "string") throw invalid("reason: must be a string");
    if (body.reason.length > REASON_MAX) throw invalid(`reason: must be at most ${REASON_MAX} characters`);
    out.reason = body.reason;
  }
  if (body.actor !== undefined) out.actor = body.actor as Json;
  return out;
}

/** POST /runs/:run/retry. */
export function retryBody(body: Record<string, unknown>): { step: string; actor?: Json } {
  const out: { step: string; actor?: Json } = { step: name(body.step === undefined ? missing("step") : body.step, "step") };
  if (body.actor !== undefined) out.actor = body.actor as Json;
  return out;
}

/** POST /runs/:run/reset. */
export function resetBody(body: Record<string, unknown>): { node: string; actor?: Json } {
  const out: { node: string; actor?: Json } = { node: name(body.node === undefined ? missing("node") : body.node, "node") };
  if (body.actor !== undefined) out.actor = body.actor as Json;
  return out;
}

function missing(field: string): never {
  throw invalid(`${field}: is required`);
}

// ---------- a graph's shape ----------

/**
 * Is this a graph the engine can read: the right kind of value in every place it looks? Not whether the graph makes
 * sense (a node type nobody knows, a wire to nowhere): compile and checkGraph say that. The first wrong place is
 * named, as "graph.nodes[2].retry.maxAttempts: must be a number".
 */
export function graphShape(v: unknown, at = "graph"): Graph {
  if (v === undefined) throw invalid(`${at}: is required`);
  const g = obj(v, at);
  if (g.version !== undefined) str(g.version, `${at}.version`);
  list(g.nodes, `${at}.nodes`).forEach((n, i) => {
    const p = `${at}.nodes[${i}]`;
    const node = obj(n, p);
    str(node.id, `${p}.id`);
    str(node.type, `${p}.type`);
    if (node.values !== undefined) obj(node.values, `${p}.values`);
    if (node.label !== undefined) str(node.label, `${p}.label`);
    if (node.timeout !== undefined) str(node.timeout, `${p}.timeout`);
    if (node.at !== undefined) {
      const xy = obj(node.at, `${p}.at`);
      num(xy.x, `${p}.at.x`);
      num(xy.y, `${p}.at.y`);
    }
    if (node.retry !== undefined) {
      const r = obj(node.retry, `${p}.retry`);
      num(r.maxAttempts, `${p}.retry.maxAttempts`);
      if (r.backoff !== undefined) num(r.backoff, `${p}.retry.backoff`);
      if (r.initialInterval !== undefined) str(r.initialInterval, `${p}.retry.initialInterval`);
      if (r.maxInterval !== undefined) str(r.maxInterval, `${p}.retry.maxInterval`);
    }
  });
  list(g.wires, `${at}.wires`).forEach((w, i) => {
    const p = `${at}.wires[${i}]`;
    const wire = obj(w, p);
    for (const end of ["from", "to"] as const) {
      const ref = obj(wire[end], `${p}.${end}`);
      str(ref.node, `${p}.${end}.node`);
      str(ref.port, `${p}.${end}.port`);
    }
    if (wire.side !== undefined && typeof wire.side !== "boolean") throw invalid(`${p}.side: must be true or false`);
  });
  if (g.state !== undefined) {
    list(g.state, `${at}.state`).forEach((f, i) => {
      const p = `${at}.state[${i}]`;
      const field = obj(f, p);
      str(field.name, `${p}.name`);
      str(field.type, `${p}.type`);
      if (field.scope !== undefined) str(field.scope, `${p}.scope`);
    });
  }
  return v as Graph;
}

function obj(v: unknown, at: string): Record<string, unknown> {
  if (!isObject(v as Json)) throw invalid(`${at}: must be an object`);
  return v as Record<string, unknown>;
}
function list(v: unknown, at: string): unknown[] {
  if (!Array.isArray(v)) throw invalid(`${at}: must be a list`);
  return v;
}
function str(v: unknown, at: string): void {
  if (typeof v !== "string") throw invalid(`${at}: must be a string`);
}
function num(v: unknown, at: string): void {
  if (typeof v !== "number" || !Number.isFinite(v)) throw invalid(`${at}: must be a number`);
}

// ---------- query and path ----------

/** A whole number from a query or a path, at least `min`. Missing or empty: undefined. */
export function wholeNumber(text: string | null | undefined, field: string, min = 0): number | undefined {
  if (text === null || text === undefined || text === "") return undefined;
  const n = Number(text);
  if (!Number.isSafeInteger(n) || !/^-?\d+$/.test(text.trim())) throw invalid(`${field}: must be a whole number`);
  if (n < min) throw invalid(`${field}: must be at least ${min}`);
  return n;
}

/** A path's parts, percent-decoded. A part that can't be decoded is `invalid`, not a crash. */
export function pathParts(path: string): string[] {
  try {
    return path.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    throw invalid("path: has a bad percent-escape");
  }
}

// ---------- errors ----------

export interface ErrorAnswer {
  status: number;
  code: string;
  message: string;
}

// The engine's codes, this file's, and the two a host's own errors may carry (gRPC's names).
const STATUS: Record<string, number> = {
  invalid: 400, invalid_argument: 400, not_found: 404, conflict: 409, failed_precondition: 409, too_large: 413, too_many_watchers: 429,
};

/**
 * Any error as an HTTP answer: {error: {code, message}} with its status. Never a stack trace. The engine's errors
 * carry a code (it crosses the Worker's RPC with the error's name); an error that carries a 4xx status keeps it;
 * anything else is a 500 `internal`.
 */
export function errorAnswer(err: unknown): ErrorAnswer {
  const e = (typeof err === "object" && err !== null ? err : {}) as { name?: unknown; code?: unknown; status?: unknown; message?: unknown };
  const message = typeof e.message === "string" ? e.message : String(err);
  if (err instanceof ConflictError || e.name === "ConflictError") return { status: 409, code: "conflict", message };
  if (typeof e.code === "string" && STATUS[e.code]) return { status: STATUS[e.code]!, code: e.code, message };
  if (typeof e.status === "number" && e.status >= 400 && e.status < 500 && Number.isInteger(e.status)) {
    return { status: e.status, code: typeof e.code === "string" ? e.code : "error", message };
  }
  return { status: 500, code: "internal", message };
}
