// `--otel`: the engine's spans and metrics to an OpenTelemetry collector, OTLP over HTTP. The exporters read the
// standard variables: OTEL_EXPORTER_OTLP_ENDPOINT (default http://localhost:4318), OTEL_EXPORTER_OTLP_HEADERS, and the
// per-signal ones. OTEL_SERVICE_NAME names the service (default "graph-engine"). Loaded only when asked for.
import type { Telemetry } from "@graph-engine/core";
import { otelTelemetry } from "@graph-engine/otel";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { BatchSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from "@opentelemetry/semantic-conventions";

export interface Otel {
  telemetry: Telemetry;
  /** Sends what's left and stops. */
  shutdown(): Promise<void>;
}

export function startOtel(): Otel {
  const resource = resourceFromAttributes({
    [ATTR_SERVICE_NAME]: process.env.OTEL_SERVICE_NAME || "graph-engine",
    [ATTR_SERVICE_VERSION]: "0.0.0",
  });
  const tracerProvider = new TracerProvider({ resource, spanProcessors: [new BatchSpanProcessor({ exporter: new OTLPTraceExporter() })] });
  const meterProvider = new MeterProvider({
    resource,
    readers: [new PeriodicExportingMetricReader({ exporter: new OTLPMetricExporter(), exportIntervalMillis: Number(process.env.OTEL_METRIC_EXPORT_INTERVAL) || 10_000 })],
  });
  const telemetry = otelTelemetry({ tracer: tracerProvider.getTracer("@graph-engine/core"), meter: meterProvider.getMeter("@graph-engine/core") });
  return {
    telemetry,
    async shutdown() {
      // A collector that isn't there must not hold the command up or fail it.
      await Promise.allSettled([tracerProvider.shutdown(), meterProvider.shutdown()]);
    },
  };
}
