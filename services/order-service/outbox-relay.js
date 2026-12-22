'use strict';
// Outbox relay: reads unpublished rows and XADDs them to Redis Streams.
// If XADD succeeds but the UPDATE fails, the row is sent again → consumers must be idempotent (they are).
// F5: each event is published inside a PRODUCER span that continues the trace of the order request
//     (trace_context column), and the span's context is added to the stream message for the worker.
const { trace, context, propagation, SpanKind, SpanStatusCode } = require('@opentelemetry/api');
const { pool } = require('./db');
const { log, promClient, withLogContext } = require('./http');

const STREAM = 'events:orders';
const BATCH = 100;
const tracer = trace.getTracer('order-service.outbox');

const published = new promClient.Counter({ name: 'outbox_published_total', help: 'Events relayed from the outbox to Redis Streams' });
const relayErrors = new promClient.Counter({ name: 'outbox_relay_errors_total', help: 'Failed relay ticks (broker or DB down)' });
// Backlog: written but not yet on the broker. Grows while Redis is down, drains after (alert: OutboxBacklog).
new promClient.Gauge({
  name: 'outbox_unpublished_rows', help: 'Outbox rows not yet published',
  async collect() {
    try {
      const { rows } = await pool.query('SELECT count(*)::int AS n FROM outbox WHERE published_at IS NULL');
      this.set(rows[0].n);
    } catch { /* DB down: keep the last value, /metrics must still answer */ }
  },
});

async function publish(redis, r) {
  const tc = r.trace_context || {};
  const parent = propagation.extract(context.active(), tc);
  return context.with(parent, () => tracer.startActiveSpan(`publish ${r.type}`, {
    kind: SpanKind.PRODUCER,
    attributes: { 'messaging.system': 'redis', 'messaging.destination.name': STREAM, 'messaging.message.id': r.message_id },
  }, async (span) => {
    try {
      const carrier = {};
      propagation.inject(context.active(), carrier); // traceparent of THIS span → consumer span is its child
      await redis.xAdd(STREAM, '*', {
        message_id: r.message_id,
        type: r.type,
        payload: JSON.stringify(r.payload),
        ...(carrier.traceparent ? { traceparent: carrier.traceparent } : {}),
        ...(tc.request_id ? { request_id: tc.request_id } : {}),
      });
    } catch (e) {
      span.recordException(e);
      span.setStatus({ code: SpanStatusCode.ERROR, message: e.message });
      throw e;
    } finally {
      span.end();
    }
  }));
}

function startRelay(redis, service, intervalMs = 500) {
  let running = false;

  async function tick() {
    if (running) return;
    running = true;
    let client;
    try {
      client = await pool.connect();
      await client.query('BEGIN');
      // SKIP LOCKED: several order-service replicas can relay without double-reading the same rows.
      const { rows } = await client.query(
        `SELECT id, message_id, type, payload, trace_context FROM outbox
          WHERE published_at IS NULL ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED`, [BATCH]);
      for (const r of rows) await publish(redis, r);
      if (rows.length) {
        await client.query('UPDATE outbox SET published_at = now() WHERE id = ANY($1)', [rows.map((r) => r.id)]);
      }
      await client.query('COMMIT');
      if (rows.length) {
        published.inc(rows.length);
        log(service, { msg: 'outbox published', count: rows.length });
      }
    } catch (e) {
      relayErrors.inc();
      await client?.query('ROLLBACK').catch(() => {});
      withLogContext({ requestId: 'outbox-relay' }, () =>
        log(service, { level: 'error', msg: `outbox relay: ${e.message} (will retry)` }));
    } finally {
      client?.release();
      running = false;
    }
  }

  return setInterval(tick, intervalMs);
}

module.exports = { startRelay, STREAM };
