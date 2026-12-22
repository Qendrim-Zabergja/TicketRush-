'use strict';
// OpenTelemetry tracing (same file in every service). Loaded BEFORE the app: `node --require ./tracing.js server.js`,
// so the http/undici(fetch)/pg/redis modules are patched before anyone requires them.
// Off unless OTEL_EXPORTER_OTLP_ENDPOINT is set (compose sets it to http://jaeger:4318) → tests and kind run without it.
// Spans go to Jaeger over OTLP/HTTP; W3C `traceparent` headers carry the trace from one service to the next.
if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT && process.env.OTEL_SDK_DISABLED !== 'true') {
  process.env.OTEL_METRICS_EXPORTER ||= 'none'; // metrics go to Prometheus via /metrics, not OTLP
  process.env.OTEL_LOGS_EXPORTER ||= 'none';    // logs stay JSON on stdout (with trace_id)
  process.env.OTEL_SERVICE_NAME ||= require('./package.json').name;

  const { NodeSDK } = require('@opentelemetry/sdk-node');
  const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
  const { HttpInstrumentation } = require('@opentelemetry/instrumentation-http');
  const { UndiciInstrumentation } = require('@opentelemetry/instrumentation-undici');
  const { PgInstrumentation } = require('@opentelemetry/instrumentation-pg');
  const { RedisInstrumentation } = require('@opentelemetry/instrumentation-redis');

  const NOISE = /^\/(health|ready|metrics)(\/|\?|$)/; // probes and scrapes every few seconds: not worth a trace
  const sdk = new NodeSDK({
    traceExporter: new OTLPTraceExporter(), // endpoint from OTEL_EXPORTER_OTLP_ENDPOINT (+ /v1/traces)
    instrumentations: [
      new HttpInstrumentation({ ignoreIncomingRequestHook: (req) => NOISE.test(req.url || '') }),
      new UndiciInstrumentation(),                          // global fetch() → outgoing spans + traceparent header
      new PgInstrumentation({ requireParentSpan: true }),    // SQL spans only inside a request/event trace
      new RedisInstrumentation({ requireParentSpan: true }), // no spans for background polling loops
    ],
  });
  sdk.start();
  for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => { sdk.shutdown().catch(() => {}); });
}
