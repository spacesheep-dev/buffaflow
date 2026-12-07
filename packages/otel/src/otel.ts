// The engine's Telemetry hook on @opentelemetry/api. The app picks the SDK and the exporter; with none registered,
// the API's no-op tracer still carries a caller's trace context through to the host.
import {
  ROOT_CONTEXT, SpanKind, SpanStatusCode, context, createTraceState, isSpanContextValid, metrics, trace,
  type Attributes, type Context, type Counter, type Histogram, type Meter, type Span, type SpanContext, type SpanOptions, type Tracer,
} from "@opentelemetry/api";
import {
  METRICS, SPAN_APPEND, SPAN_STEP, type MetricName, type SpanHandle, type SpanParent, type Telemetry, type TelemetryAttrs, type TraceContext,
} from "@graph-engine/core";

export const SCOPE_NAME = "@graph-engine/core";

export interface OtelOptions {
  /** Default: trace.getTracer("@graph-engine/core") from the global provider. */
  tracer?: Tracer;
  /** Default: metrics.getMeter("@graph-engine/core") from the global provider. */
  meter?: Meter;
}

/**
 * Histogram buckets in seconds: semantic conventions' HTTP duration buckets, stretched to an hour, because a limiter
 * wait or a slow host call can take minutes.
 */
export const DURATION_BUCKETS_S = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10, 30, 60, 300, 900, 3600];

const KIND: Record<string, SpanKind> = { [SPAN_STEP]: SpanKind.CLIENT, [SPAN_APPEND]: SpanKind.CLIENT };

/**
 * Spans go to the tracer, counters and histograms to the meter. Durations come from the engine in ms and are
 * reported in seconds, as the semantic conventions ask (unit "s"). Errors in OpenTelemetry never reach the run.
 */
export function otelTelemetry(opts: OtelOptions = {}): Telemetry {
  const tracer = opts.tracer ?? trace.getTracer(SCOPE_NAME);
  const meter = opts.meter ?? metrics.getMeter(SCOPE_NAME);
  const counters = new Map<string, Counter>();
  const histograms = new Map<string, Histogram>();

  function counter(name: string): Counter {
    let c = counters.get(name);
    if (!c) {
      const m = METRICS[name as MetricName];
      c = meter.createCounter(name, m ? { unit: m.unit, description: m.description } : {});
      counters.set(name, c);
    }
    return c;
  }
  function histogram(name: string): Histogram {
    let h = histograms.get(name);
    if (!h) {
      const m = METRICS[name as MetricName];
      h = m?.unit === "ms"
        ? meter.createHistogram(name, { unit: "s", description: m.description, advice: { explicitBucketBoundaries: DURATION_BUCKETS_S } })
        : meter.createHistogram(name, m ? { unit: m.unit, description: m.description } : {});
      histograms.set(name, h);
    }
    return h;
  }

  return {
    span<T>(name: string, attrs: TelemetryAttrs, parent: SpanParent, fn: (ctx: TraceContext | undefined, span: SpanHandle) => Promise<T>): Promise<T> {
      const under = parent && "traceparent" in parent ? parent : undefined;
      let span: Span;
      let active: Context;
      try {
        const options: SpanOptions = { kind: KIND[name] ?? SpanKind.INTERNAL, attributes: attrs as Attributes };
        let base: Context;
        if (under) base = contextFrom(under);
        else if (parent && "link" in parent) {
          // A new root, linked to the span it follows from (a run's start, for a later activation).
          base = ROOT_CONTEXT;
          options.root = true;
          const sc = parseTraceContext(parent.link);
          if (sc) options.links = [{ context: sc }];
        } else base = context.active();
        span = tracer.startSpan(name, options, base);
        active = trace.setSpan(base, span);
      } catch {
        return fn(under, NO_SPAN);
      }
      const s = span;
      const ctx = toTraceContext(s.spanContext()) ?? under;
      const handle: SpanHandle = {
        set(a) {
          try {
            s.setAttributes(a as Attributes);
          } catch {
            // never let telemetry change the outcome
          }
        },
        fail(message) {
          try {
            s.setStatus({ code: SpanStatusCode.ERROR, message });
          } catch {
            // ignored
          }
        },
      };
      let p: Promise<T>;
      try {
        p = context.with(active, () => fn(ctx, handle));
      } catch (err) {
        p = Promise.reject(err);
      }
      return p.then(
        (r) => {
          end(s);
          return r;
        },
        (err: unknown) => {
          try {
            const e = err instanceof Error ? err : new Error(String(err));
            s.recordException(e);
            s.setAttribute("error.type", e.name || "Error");
            s.setStatus({ code: SpanStatusCode.ERROR, message: e.message });
          } catch {
            // never let telemetry change the outcome
          }
          end(s);
          throw err;
        },
      );
    },
    count(name, value, attrs) {
      try {
        counter(name).add(value, attrs);
      } catch {
        // ignored: telemetry must never fail a run
      }
    },
    record(name, value, attrs) {
      try {
        const m = METRICS[name as MetricName];
        histogram(name).record(m?.unit === "ms" ? value / 1000 : value, attrs);
      } catch {
        // ignored
      }
    },
  };
}

/** The handle fn gets when no span could be started. */
const NO_SPAN: SpanHandle = { set() {}, fail() {} };

function end(span: { end(): void }): void {
  try {
    span.end();
  } catch {
    // ignored
  }
}

// ---------- W3C trace context <-> OpenTelemetry's SpanContext ----------

const TRACEPARENT = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(?:-.*)?$/;

/** A traceparent (and tracestate) as a SpanContext, or undefined when it isn't valid W3C. */
export function parseTraceContext(tc: TraceContext): SpanContext | undefined {
  const m = TRACEPARENT.exec(tc.traceparent?.trim().toLowerCase() ?? "");
  if (!m || m[1] === "ff") return undefined;
  const sc: SpanContext = { traceId: m[2]!, spanId: m[3]!, traceFlags: parseInt(m[4]!, 16) & 0xff, isRemote: true };
  if (!isSpanContextValid(sc)) return undefined;
  if (tc.tracestate) sc.traceState = createTraceState(tc.tracestate);
  return sc;
}

/** A SpanContext as W3C trace context; undefined for the invalid (all-zero) context of a no-op span with no parent. */
export function toTraceContext(sc: SpanContext): TraceContext | undefined {
  if (!isSpanContextValid(sc)) return undefined;
  const tc: TraceContext = { traceparent: `00-${sc.traceId}-${sc.spanId}-${(sc.traceFlags & 0xff).toString(16).padStart(2, "0")}` };
  const state = sc.traceState?.serialize();
  if (state) tc.tracestate = state;
  return tc;
}

function contextFrom(tc: TraceContext): Context {
  const sc = parseTraceContext(tc);
  return sc ? trace.setSpanContext(ROOT_CONTEXT, sc) : ROOT_CONTEXT;
}
