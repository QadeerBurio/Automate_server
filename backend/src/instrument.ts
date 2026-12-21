/**
 * Observability bootstrap (spec §9 Monitoring). Imported first by server.ts so
 * instrumentation patches modules before they load. Everything is opt-in:
 *
 *   OTEL_EXPORTER_OTLP_ENDPOINT  → OpenTelemetry traces (HTTP, Express, MongoDB, Redis…) via OTLP/HTTP
 *   SENTRY_DSN                   → Sentry error tracking
 */
import 'dotenv/config';
import * as Sentry from '@sentry/node';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';

const otelEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
const sentryDsn = process.env.SENTRY_DSN;

export let otelSdk: NodeSDK | undefined;

if (otelEndpoint) {
  otelSdk = new NodeSDK({
    serviceName: process.env.OTEL_SERVICE_NAME ?? 'devos-backend',
    traceExporter: new OTLPTraceExporter(),
    instrumentations: [getNodeAutoInstrumentations({ '@opentelemetry/instrumentation-fs': { enabled: false } })],
  });
  otelSdk.start();
}

if (sentryDsn) {
  Sentry.init({
    dsn: sentryDsn,
    environment: process.env.NODE_ENV,
    tracesSampleRate: Number(process.env.SENTRY_TRACES_SAMPLE_RATE ?? 0),
    // Sentry 11 registers no OpenTelemetry provider of its own by default
    // (enableOpenTelemetrySetup=false), so it never competes with the NodeSDK above.
  });
}

export const sentryEnabled = Boolean(sentryDsn);
export { Sentry };
