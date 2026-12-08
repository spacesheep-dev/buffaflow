// The engine's telemetry on OpenTelemetry's SDK, with in-memory exporters: a golden run gives the expected span
// tree and metrics, the host gets each step's span as its trace context, and the journal is the golden one.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { SpanStatusCode, type Tracer } from "@opentelemetry/api";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider, type ReadableSpan, type SpanProcessor } from "@opentelemetry/sdk-trace";
import { AggregationTemporality, MeterProvider, MetricReader, type DataPoint, type Histogram, type MetricData } from "@opentelemetry/sdk-metrics";
import {
  ATTR, cannedHost, createEngine, createMemoryBackend, runFixture, type Graph, type HostFile, type JournalEntry, type Telemetry,
} from "@buffaflow/core";
import { childContext, otelTelemetry, parseTraceContext, traceContextTelemetry } from "../src/index.ts";

const root = fileURLToPath(new URL("../../../testdata/", import.meta.url));
const load = (name: string) => ({
  name,
  graph: JSON.parse(readFileSync(`${root}graphs/${name}.json`, "utf8")) as Graph,
  host: JSON.parse(readFileSync(`${root}graphs/${name}.host.json`, "utf8")) as HostFile,
});
const parse = (jsonl: string) => jsonl.trimEnd().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);

class TestReader extends MetricReader {
  constructor() {
    super({ aggregationTemporalitySelector: () => AggregationTemporality.CUMULATIVE });
  }
  protected override async onForceFlush(): Promise<void> {}
  protected override async onShutdown(): Promise<void> {}
}

/** An SDK with in-memory exporters, and the order spans started in (the exporter gets them as they end). */
function sdk() {
  const exporter = new InMemorySpanExporter();
  const started: string[] = [];
  const order: SpanProcessor = {
    onStart: (s) => void started.push(s.spanContext().spanId),
    onEnd() {},
    forceFlush: async () => {},
    shutdown: async () => {},
  };
  const tracerProvider = new TracerProvider({ spanProcessors: [order, new SimpleSpanProcessor({ exporter })] });
  const reader = new TestReader();
  const meterProvider = new MeterProvider({ readers: [reader] });
  const telemetry = otelTelemetry({ tracer: tracerProvider.getTracer("test"), meter: meterProvider.getMeter("test") });
  const spans = (): ReadableSpan[] => {
    const all = exporter.getFinishedSpans();
    const at = new Map(started.map((id, i) => [id, i]));
    return [...all].sort((a, b) => at.get(a.spanContext().spanId)! - at.get(b.spanContext().spanId)!);
  };
  const metrics = async (): Promise<Map<string, MetricData>> => {
    const { resourceMetrics } = await reader.collect();
    const out = new Map<string, MetricData>();
    for (const sm of resourceMetrics.scopeMetrics) for (const m of sm.metrics) out.set(m.descriptor.name, m);
    return out;
  };
  return { telemetry, spans, metrics, tracerProvider };
}

function label(s: ReadableSpan, byId: Map<string, ReadableSpan>): string {
  const a = s.attributes;
  let text = s.name;
  if (s.name === "graph.run.activation") text += ` ${a[ATTR.activation]}`;
  if (s.name === "graph.step") text += ` ${a[ATTR.step]} (${a[ATTR.nodeType]}) attempt ${a[ATTR.attempt]}${a[ATTR.resume] ? `, resumed by ${a[ATTR.resume]}` : ""}: ${a[ATTR.outcome]}`;
  for (const l of s.links) {
    const to = byId.get(l.context.spanId);
    text += ` [link → ${to ? `${to.name} ${to.attributes[ATTR.activation] ?? ""}`.trim() : "?"}]`;
  }
  if (s.name === "graph.journal.append") text += ` ${a[ATTR.entries]} entries`;
  if (s.status.code === SpanStatusCode.ERROR) text += ` ERROR ${s.status.message}`;
  return text;
}

/** The spans as an indented tree, children in the order they started. */
function tree(spans: ReadableSpan[]): string {
  const byId = new Map(spans.map((s) => [s.spanContext().spanId, s]));
  const ids = new Set(byId.keys());
  const kids = new Map<string | undefined, ReadableSpan[]>();
  for (const s of spans) {
    const p = s.parentSpanContext?.spanId;
    const key = p && ids.has(p) ? p : undefined;
    kids.set(key, [...(kids.get(key) ?? []), s]);
  }
  const lines: string[] = [];
  const walk = (parent: string | undefined, depth: number) => {
    for (const s of kids.get(parent) ?? []) {
      lines.push("  ".repeat(depth) + label(s, byId));
      walk(s.spanContext().spanId, depth + 1);
    }
  };
  walk(undefined, 0);
  return lines.join("\n");
}

const sum = (m: MetricData | undefined, attrs: Record<string, unknown> = {}): number =>
  ((m?.dataPoints ?? []) as DataPoint<number>[])
    .filter((p) => Object.entries(attrs).every(([k, v]) => p.attributes[k] === v))
    .reduce((n, p) => n + p.value, 0);

describe("@buffaflow/otel", () => {
  let providers: TracerProvider[] = [];
  afterEach(async () => {
    for (const p of providers) await p.shutdown();
    providers = [];
  });

  it("a golden run gives the expected span tree, metrics and journal", async () => {
    const o = sdk();
    providers.push(o.tracerProvider);
    const fx = load("approval_resume");
    const r = await runFixture(fx, { telemetry: o.telemetry });
    const spans = o.spans();

    expect(tree(spans)).toBe(
      [
        "graph.run.activation start",
        "  graph.journal.append 4 entries",
        "  graph.step ask (test.approval) attempt 1: wait",
        "graph.run.activation answer [link → graph.run.activation start]",
        "  graph.journal.append 1 entries",
        "graph.run.activation signal [link → graph.run.activation start]",
        "  graph.journal.append 2 entries",
        "  graph.step ask (test.approval) attempt 1, resumed by signal: done",
        "graph.run.activation answer [link → graph.run.activation start]",
        "  graph.journal.append 2 entries",
        "  graph.step ship (test.action) attempt 1: done",
        "graph.run.activation answer [link → graph.run.activation start]",
        "  graph.journal.append 2 entries",
      ].join("\n"),
    );

    // Every span carries the run, none carries a step's input or outputs. Each later activation is the root of a
    // trace of its own, linked to the start; its append and host calls are in its trace.
    const top = spans[0]!;
    const traceId = top.spanContext().traceId;
    for (const s of spans) {
      expect(s.attributes[ATTR.run]).toBe(r.run);
      expect(JSON.stringify(s.attributes)).not.toContain("james");
    }
    const later = spans.filter((s) => s.name === "graph.run.activation" && s !== top);
    expect(later).toHaveLength(4);
    const traces = new Set([traceId]);
    for (const a of later) {
      expect(a.parentSpanContext).toBeUndefined();
      expect(a.links.map((l) => l.context)).toMatchObject([{ traceId, spanId: top.spanContext().spanId }]);
      traces.add(a.spanContext().traceId);
    }
    expect(traces.size).toBe(5);
    for (const s of spans) if (s.parentSpanContext) expect(traces.has(s.spanContext().traceId)).toBe(true);
    expect(top.attributes).toMatchObject({ [ATTR.scope]: "space_test", [ATTR.workflow]: "approval_resume" });

    // run_started keeps the start activation's context; otherwise the journal is the golden one.
    const started = r.entries[0] as Extract<JournalEntry, { type: "run_started" }>;
    expect(parseTraceContext(started.trace!)).toMatchObject({ traceId, spanId: top.spanContext().spanId });
    const journal = parse(r.journal);
    delete journal[1]!.trace;
    expect(journal).toEqual(parse(readFileSync(`${root}golden/approval_resume.jsonl`, "utf8")));

    // The host got each call's own span as its trace context.
    const stepSpans = spans.filter((s) => s.name === "graph.step");
    expect(r.host.calls.map((c) => parseTraceContext(c.trace!)?.spanId)).toEqual(stepSpans.map((s) => s.spanContext().spanId));

    const m = await o.metrics();
    expect(sum(m.get("graph.runs.started"), { [ATTR.workflow]: "approval_resume" })).toBe(1);
    expect(sum(m.get("graph.runs.ended"), { [ATTR.status]: "done" })).toBe(1);
    expect(sum(m.get("graph.steps"), { [ATTR.outcome]: "done" })).toBe(3); // ev, ask, ship
    expect(sum(m.get("graph.step.waits"), { [ATTR.waitOn]: "answer" })).toBe(1);
    expect(sum(m.get("graph.journal.entries"))).toBe(r.entries.length);
    const duration = m.get("graph.step.duration")!;
    expect(duration.descriptor.unit).toBe("s");
    const points = duration.dataPoints as DataPoint<Histogram>[];
    expect(points.reduce((n, p) => n + p.value.count, 0)).toBe(3);
    expect(points.find((p) => p.attributes[ATTR.outcome] === "wait")?.value.count).toBe(1);
    expect((m.get("graph.journal.append.duration")!.dataPoints as DataPoint<Histogram>[])[0]!.value.count).toBe(5); // one per append
  });

  it("a failed answer, a thrown call and a timeout mark their step spans as errors; retries and timeouts are counted", async () => {
    const o = sdk();
    providers.push(o.tracerProvider);
    const r = await runFixture(load("retry_backoff"), { telemetry: o.telemetry });
    const steps = o.spans().filter((s) => s.name === "graph.step");
    // retry_backoff's host: failed "503", throws "socket hang up", failed "503 again", then done.
    expect(steps.map((s) => [s.attributes[ATTR.step], s.attributes[ATTR.outcome], s.status.code === SpanStatusCode.ERROR, s.status.message])).toEqual([
      ["flaky", "failed", true, "503"],
      ["flaky", "error", true, "socket hang up"],
      ["flaky", "failed", true, "503 again"],
      ["flaky", "done", false, undefined],
      ["after", "done", false, undefined],
    ]);
    // A failed answer is no exception: only the thrown call has an exception event and an error.type.
    expect(steps.map((s) => [s.attributes["error.type"], s.events.map((e) => e.name)])).toEqual([
      [undefined, []],
      ["Error", ["exception"]],
      [undefined, []],
      [undefined, []],
      [undefined, []],
    ]);
    const m = await o.metrics();
    const retries = r.entries.filter((e) => e.type === "step_failed" && "retryAt" in e.then).length;
    expect(retries).toBeGreaterThan(0);
    expect(sum(m.get("graph.step.retries"))).toBe(retries);

    // attempt_timeout's host hangs on the first call: its span ends at the deadline, as a timeout.
    const t = sdk();
    providers.push(t.tracerProvider);
    await runFixture(load("attempt_timeout"), { telemetry: t.telemetry });
    const slow = t.spans().filter((s) => s.name === "graph.step" && s.attributes[ATTR.step] === "slow");
    expect(slow.map((s) => [s.attributes[ATTR.attempt], s.attributes[ATTR.outcome], s.status.code === SpanStatusCode.ERROR, s.status.message])).toEqual([
      [1, "timeout", true, "timed out after 30s"],
      [2, "done", false, undefined],
    ]);
    const tm = await t.metrics();
    expect(sum(tm.get("graph.step.timeouts"), { [ATTR.timeout]: "attempt" })).toBe(1);
    const byOutcome = (tm.get("graph.step.duration")!.dataPoints as DataPoint<Histogram>[]).map((p) => p.attributes[ATTR.outcome]);
    expect(byOutcome).toContain("timeout");
  });

  it("a run started with the caller's trace joins it", async () => {
    const o = sdk();
    providers.push(o.tracerProvider);
    const caller = childContext(undefined);
    const fx = load("linear");
    const backend = createMemoryBackend();
    const host = cannedHost(fx.host);
    const engine = createEngine({ ...backend, host, telemetry: o.telemetry });
    const { run } = await engine.start({ scope: "space_test", graph: fx.graph, trace: caller });
    await engine.settled(run);
    const spans = o.spans();
    const callerSc = parseTraceContext(caller)!;
    // The start joins the caller's trace, with its append and first host call; later activations link to the start.
    const start = spans[0]!;
    expect(start.parentSpanContext?.spanId).toBe(callerSc.spanId);
    expect(start.spanContext().traceId).toBe(callerSc.traceId);
    expect(parseTraceContext(host.calls[0]!.trace!)?.traceId).toBe(callerSc.traceId);
    const later = spans.filter((s) => s.name === "graph.run.activation" && s !== start);
    expect(later.length).toBeGreaterThan(0);
    for (const a of later) {
      expect(a.spanContext().traceId).not.toBe(callerSc.traceId);
      expect(a.links[0]?.context).toMatchObject({ traceId: callerSc.traceId, spanId: start.spanContext().spanId });
    }
  });

  it("a trace-context-only hook passes the caller's trace to the host", async () => {
    const caller = childContext(undefined);
    const fx = load("linear");
    const backend = createMemoryBackend();
    const host = cannedHost(fx.host);
    const engine = createEngine({ ...backend, host, telemetry: traceContextTelemetry() });
    const { run } = await engine.start({ scope: "space_test", graph: fx.graph, trace: caller });
    await engine.settled(run);
    // No spans, so no links: every call, later activations' too, stays in the caller's trace with its own span id.
    const traceId = parseTraceContext(caller)!.traceId;
    expect(host.calls.length).toBeGreaterThan(1);
    const calls = host.calls.map((c) => parseTraceContext(c.trace!)!);
    for (const sc of calls) expect(sc.traceId).toBe(traceId);
    expect(new Set(calls.map((sc) => sc.spanId)).size).toBe(host.calls.length);
  });

  it("childContext keeps each parent's trace id and flags when parents alternate, and a bad parent starts a new trace", () => {
    const a = { traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01", tracestate: "k=v" };
    const b = { traceparent: "00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-00" };
    const bad = { traceparent: "00-00000000000000000000000000000000-b7ad6b7169203331-01" };
    const spans = new Set<string>();
    for (const [parent, trace, flags, state] of [
      [a, "0af7651916cd43dd8448eb211c80319c", "01", "k=v"],
      [b, "4bf92f3577b34da6a3ce929d0e0e4736", "00", undefined],
      [a, "0af7651916cd43dd8448eb211c80319c", "01", "k=v"],
      [a, "0af7651916cd43dd8448eb211c80319c", "01", "k=v"],
    ] as const) {
      const tc = childContext(parent);
      const sc = parseTraceContext(tc)!;
      expect([sc.traceId, tc.traceparent.slice(-2), tc.tracestate]).toEqual([trace, flags, state]);
      spans.add(sc.spanId);
    }
    expect(spans.size).toBe(4);
    for (const parent of [bad, { traceparent: "nonsense" }, bad]) {
      const sc = parseTraceContext(childContext(parent))!;
      expect(sc.traceId).not.toBe("00000000000000000000000000000000");
      expect(childContext(parent).traceparent).toMatch(/-01$/);
    }
    expect(parseTraceContext(childContext(a))!.traceId).toBe("0af7651916cd43dd8448eb211c80319c");
    // A context made here and then changed is read as it is now.
    const mine = childContext(a);
    mine.traceparent = b.traceparent;
    expect(parseTraceContext(childContext(mine))!.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(childContext(mine).traceparent).toMatch(/-00$/);
  });

  it("a hook with metrics: false is never asked to count or record, and still passes the trace to the host", async () => {
    const asked = { count: 0, record: 0, spans: 0 };
    const hook = (metrics: boolean | undefined): Telemetry => {
      const base = traceContextTelemetry();
      return {
        span: (name, attrs, parent, fn) => (asked.spans++, base.span(name, attrs, parent, fn)),
        count: () => void asked.count++,
        record: () => void asked.record++,
        ...(metrics === undefined ? {} : { metrics }),
      };
    };
    const fx = load("linear");
    const r = await runFixture(fx, { telemetry: hook(false) });
    expect(r.entries.at(-1)).toMatchObject({ type: "run_ended", status: "done" });
    expect(asked).toMatchObject({ count: 0, record: 0 });
    expect(asked.spans).toBeGreaterThan(1);
    // The same run with metrics left unset still counts and records.
    await runFixture(fx, { telemetry: hook(undefined) });
    expect(asked.count).toBeGreaterThan(0);
    expect(asked.record).toBeGreaterThan(0);
  });

  it("a tracer that throws never fails the run", async () => {
    const broken = { startSpan: () => { throw new Error("broken tracer"); } } as unknown as Tracer;
    const telemetry: Telemetry = otelTelemetry({ tracer: broken });
    const r = await runFixture(load("linear"), { telemetry });
    expect(r.entries.at(-1)).toMatchObject({ type: "run_ended", status: "done" });
  });
});
