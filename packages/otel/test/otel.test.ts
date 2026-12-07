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
} from "@graph-engine/core";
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

function label(s: ReadableSpan): string {
  const a = s.attributes;
  let text = s.name;
  if (s.name === "graph.run.activation") text += ` ${a[ATTR.activation]}`;
  if (s.name === "graph.step") text += ` ${a[ATTR.step]} (${a[ATTR.nodeType]}) attempt ${a[ATTR.attempt]}${a[ATTR.resume] ? `, resumed by ${a[ATTR.resume]}` : ""}`;
  if (s.name === "graph.journal.append") text += ` ${a[ATTR.entries]} entries`;
  if (s.status.code === SpanStatusCode.ERROR) text += ` ERROR ${s.status.message}`;
  return text;
}

/** The spans as an indented tree, children in the order they started. */
function tree(spans: ReadableSpan[]): string {
  const ids = new Set(spans.map((s) => s.spanContext().spanId));
  const kids = new Map<string | undefined, ReadableSpan[]>();
  for (const s of spans) {
    const p = s.parentSpanContext?.spanId;
    const key = p && ids.has(p) ? p : undefined;
    kids.set(key, [...(kids.get(key) ?? []), s]);
  }
  const lines: string[] = [];
  const walk = (parent: string | undefined, depth: number) => {
    for (const s of kids.get(parent) ?? []) {
      lines.push("  ".repeat(depth) + label(s));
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

describe("@graph-engine/otel", () => {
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
        "  graph.step ask (test.approval) attempt 1",
        "  graph.run.activation answer",
        "    graph.journal.append 1 entries",
        "  graph.run.activation signal",
        "    graph.journal.append 2 entries",
        "    graph.step ask (test.approval) attempt 1, resumed by signal",
        "  graph.run.activation answer",
        "    graph.journal.append 2 entries",
        "    graph.step ship (test.action) attempt 1",
        "  graph.run.activation answer",
        "    graph.journal.append 2 entries",
      ].join("\n"),
    );

    // One trace; every span carries the run, none carries a step's input or outputs.
    const traceId = spans[0]!.spanContext().traceId;
    for (const s of spans) {
      expect(s.spanContext().traceId).toBe(traceId);
      expect(s.attributes[ATTR.run]).toBe(r.run);
      expect(JSON.stringify(s.attributes)).not.toContain("james");
    }
    const top = spans[0]!;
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

  it("a failed answer marks its step span as an error, and retries and timeouts are counted", async () => {
    const o = sdk();
    providers.push(o.tracerProvider);
    const r = await runFixture(load("retry_backoff"), { telemetry: o.telemetry });
    const steps = o.spans().filter((s) => s.name === "graph.step");
    const failed = steps.filter((s) => s.status.code === SpanStatusCode.ERROR);
    // retry_backoff's host: failed "503", throws "socket hang up", failed "503 again", then done.
    expect(failed.map((s) => [s.attributes["error.type"], s.status.message])).toEqual([
      ["StepFailed", "503"],
      ["Error", "socket hang up"],
      ["StepFailed", "503 again"],
    ]);
    expect(steps.map((s) => s.attributes[ATTR.step])).toEqual(["flaky", "flaky", "flaky", "flaky", "after"]);
    const m = await o.metrics();
    const retries = r.entries.filter((e) => e.type === "step_failed" && "retryAt" in e.then).length;
    expect(retries).toBeGreaterThan(0);
    expect(sum(m.get("graph.step.retries"))).toBe(retries);

    const t = sdk();
    providers.push(t.tracerProvider);
    await runFixture(load("attempt_timeout"), { telemetry: t.telemetry });
    expect(sum((await t.metrics()).get("graph.step.timeouts"), { [ATTR.timeout]: "attempt" })).toBeGreaterThan(0);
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
    expect(spans[0]!.parentSpanContext?.spanId).toBe(callerSc.spanId);
    for (const s of spans) expect(s.spanContext().traceId).toBe(callerSc.traceId);
    for (const c of host.calls) expect(parseTraceContext(c.trace!)?.traceId).toBe(callerSc.traceId);
  });

  it("a trace-context-only hook passes the caller's trace to the host", async () => {
    const caller = childContext(undefined);
    const fx = load("linear");
    const backend = createMemoryBackend();
    const host = cannedHost(fx.host);
    const engine = createEngine({ ...backend, host, telemetry: traceContextTelemetry() });
    const { run } = await engine.start({ scope: "space_test", graph: fx.graph, trace: caller });
    await engine.settled(run);
    const traceId = parseTraceContext(caller)!.traceId;
    expect(host.calls.length).toBeGreaterThan(0);
    const spanIds = new Set<string>();
    for (const c of host.calls) {
      const sc = parseTraceContext(c.trace!)!;
      expect(sc.traceId).toBe(traceId);
      spanIds.add(sc.spanId);
    }
    expect(spanIds.size).toBe(host.calls.length);
  });

  it("a tracer that throws never fails the run", async () => {
    const broken = { startSpan: () => { throw new Error("broken tracer"); } } as unknown as Tracer;
    const telemetry: Telemetry = otelTelemetry({ tracer: broken });
    const r = await runFixture(load("linear"), { telemetry });
    expect(r.entries.at(-1)).toMatchObject({ type: "run_ended", status: "done" });
  });
});
