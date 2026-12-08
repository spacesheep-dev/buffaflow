// Trace context with nothing recorded: every span gets a new span id in the run's trace (a new trace when there is
// no parent), so the host's own spans join it. For a runtime with no OpenTelemetry SDK, such as a Worker.
import type { SpanHandle, Telemetry, TraceContext } from "@buffaflow/core";

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
// Random bytes drawn from a pool refilled 4 KB at a time: one getRandomValues per 512 span ids, not one per span.
const pool = new Uint8Array(4096);
let used = pool.length;

function hex(bytes: number): string {
  for (;;) {
    if (used + bytes > pool.length) {
      crypto.getRandomValues(pool);
      used = 0;
    }
    let s = "";
    let zero = true;
    for (let i = 0; i < bytes; i++) {
      const b = pool[used++]!;
      if (b) zero = false;
      s += HEX[b];
    }
    if (!zero) return s; // an all-zero id is invalid in W3C trace context
  }
}

// Trace id and flags of the contexts made here (a step's parent is its activation's), and of the last other parent
// (a run's own trace): either way a parent's traceparent is parsed at most once. undefined: not a valid parent.
type Ids = [trace: string, flags: string];
const made = new WeakMap<TraceContext, { traceparent: string; ids: Ids }>(); // as made: a changed one is parsed
let lastParent: string | undefined;
let lastIds: Ids | undefined;

function idsOf(parent: TraceContext): Ids | undefined {
  const own = made.get(parent);
  if (own?.traceparent === parent.traceparent) return own.ids;
  if (parent.traceparent !== lastParent) {
    const m = TRACEPARENT.exec(parent.traceparent.trim().toLowerCase());
    lastIds = m && !/^0+$/.test(m[1]!) ? [m[1]!, m[3]!] : undefined;
    lastParent = parent.traceparent;
  }
  return lastIds;
}

/** A child of `parent` (or a new sampled root): its trace id and flags, a new span id, its tracestate. */
export function childContext(parent: TraceContext | undefined): TraceContext {
  const ids = parent ? idsOf(parent) : undefined;
  if (!ids) {
    const ids: Ids = [hex(16), "01"];
    const tc: TraceContext = { traceparent: `00-${ids[0]}-${hex(8)}-01` };
    made.set(tc, { traceparent: tc.traceparent, ids });
    return tc;
  }
  const tc: TraceContext = { traceparent: `00-${ids[0]}-${hex(8)}-${ids[1]}` };
  if (parent!.tracestate) tc.tracestate = parent!.tracestate;
  made.set(tc, { traceparent: tc.traceparent, ids });
  return tc;
}

const NOTHING: SpanHandle = { set() {}, fail() {} };

/**
 * Passes W3C trace context through the engine to the host; records no spans or metrics. A later activation (a linked
 * parent) stays in the run's trace: with no spans of the engine's to carry a link, the trace id is all that ties a
 * run's host calls together.
 */
export function traceContextTelemetry(): Telemetry {
  return {
    span: (_name, _attrs, parent, fn) => fn(childContext(parent && "link" in parent ? parent.link : parent), NOTHING),
    count() {},
    record() {},
    metrics: false,
  };
}
