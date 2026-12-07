// Trace context with nothing recorded: every span gets a new span id in the run's trace (a new trace when there is
// no parent), so the host's own spans join it. For a runtime with no OpenTelemetry SDK, such as a Worker.
import type { Telemetry, TraceContext } from "@graph-engine/core";

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

function hex(bytes: number): string {
  const b = new Uint8Array(bytes);
  crypto.getRandomValues(b);
  let s = "";
  for (const x of b) s += x.toString(16).padStart(2, "0");
  return /^0+$/.test(s) ? hex(bytes) : s;
}

/** A child of `parent` (or a new sampled root): its trace id and flags, a new span id, its tracestate. */
export function childContext(parent: TraceContext | undefined): TraceContext {
  const m = parent ? TRACEPARENT.exec(parent.traceparent.trim().toLowerCase()) : null;
  if (!m || /^0+$/.test(m[1]!)) return { traceparent: `00-${hex(16)}-${hex(8)}-01` };
  const tc: TraceContext = { traceparent: `00-${m[1]}-${hex(8)}-${m[3]}` };
  if (parent!.tracestate) tc.tracestate = parent!.tracestate;
  return tc;
}

/** Passes W3C trace context through the engine to the host; records no spans or metrics. */
export function traceContextTelemetry(): Telemetry {
  return {
    span: (_name, _attrs, parent, fn) => fn(childContext(parent)),
    count() {},
    record() {},
  };
}
