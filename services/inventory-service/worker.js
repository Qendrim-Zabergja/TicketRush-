'use strict';
// inventory-worker — consumes order.paid from Redis Streams and confirms the hold.
// Guarantees: at-least-once delivery (consumer group + XACK after commit)
//           + idempotent effect (processed_events in the SAME transaction) = effectively once.
// F5: each message is handled in a CONSUMER span that continues the order's trace (traceparent in the message),
//     logs carry the purchase's request_id, metrics for processed events and lag, and the loop survives a broker outage.
const os = require('node:os');
const { createClient } = require('redis');
const { trace, context, propagation, SpanKind, SpanStatusCode } = require('@opentelemetry/api');
const { createApp, log, withRetry, promClient, withLogContext } = require('./http');
const { redisOptions, backoffDelay, sleep } = require('./resilience');
const { pool, migrate, tx } = require('./db');
const { parseOrderPaid, ContractError } = require('./order-paid');

const SERVICE = 'inventory-worker';
const PORT = Number(process.env.PORT) || 8084;
const STREAM = 'events:orders';
const GROUP = 'inventory';
const CONSUMER = process.env.CONSUMER_NAME || os.hostname();
const DLQ = `${STREAM}:dlq`;
const MAX_ATTEMPTS = 3;

const redis = createClient(redisOptions(process.env.REDIS_URL || 'redis://localhost:6379'));
redis.on('error', (e) => log(SERVICE, { level: 'error', msg: `redis: ${e.message}` }));

const tracer = trace.getTracer('inventory-worker');
const processed = new promClient.Counter({ name: 'events_processed_total', help: 'order.paid messages handled by result',
  labelNames: ['result'] }); // applied | duplicate | error | dlq
// Time from "order paid" (occurred_at) to "hold confirmed here". Grows while the broker/worker is down.
const eventLag = new promClient.Histogram({ name: 'event_lag_seconds', help: 'occurred_at → processed delay of order.paid',
  buckets: [0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 120] });
const loopErrors = new promClient.Counter({ name: 'consumer_loop_errors_total', help: 'Consumer loop failures (broker or DB down)' });

// Applies one order.paid event exactly once. Returns 'applied' | 'duplicate'.
async function applyOrderPaid(evt) {
  return tx(async (c) => {
    const first = await c.query(
      `INSERT INTO processed_events (message_id, type) VALUES ($1, 'order.paid')
       ON CONFLICT (message_id) DO NOTHING`, [evt.messageId]);
    if (first.rowCount === 0) return 'duplicate';

    const hold = await c.query(
      `UPDATE holds SET status = 'CONFIRMED'
        WHERE id = $1 AND order_id = $2 AND status = 'HELD' RETURNING event_id, quantity`,
      [evt.holdId, evt.orderId]);
    if (hold.rows[0]) {
      await c.query('UPDATE ticket_pools SET sold = sold + $2 WHERE event_id = $1',
        [hold.rows[0].event_id, hold.rows[0].quantity]);
    }
    return 'applied';
  });
}

// Every message runs in its own trace/log context: span = child of the producer span (traceparent field).
function handle(id, fields) {
  const parent = propagation.extract(context.active(), { traceparent: fields.traceparent });
  return withLogContext({ requestId: fields.request_id || `msg:${fields.message_id || id}` }, () =>
    context.with(parent, () => tracer.startActiveSpan('process order.paid', {
      kind: SpanKind.CONSUMER,
      attributes: { 'messaging.system': 'redis', 'messaging.destination.name': STREAM, 'messaging.message.id': fields.message_id || id },
    }, async (span) => {
      try { await handleMessage(id, fields, span); } finally { span.end(); }
    })));
}

async function handleMessage(id, fields, span) {
  try {
    const evt = parseOrderPaid(fields);
    const result = await applyOrderPaid(evt);
    await redis.xAck(STREAM, GROUP, id);
    processed.inc({ result });
    const occurredAt = Date.parse(JSON.parse(fields.payload).occurred_at);
    if (result === 'applied' && occurredAt) eventLag.observe((Date.now() - occurredAt) / 1000);
    span.setAttribute('result', result);
    log(SERVICE, { msg: result === 'applied' ? 'order.paid applied' : 'order.paid duplicate skipped',
      streamId: id, messageId: evt.messageId, orderId: evt.orderId });
  } catch (e) {
    span.recordException(e);
    span.setStatus({ code: SpanStatusCode.ERROR, message: e.message });
    processed.inc({ result: 'error' });
    const attempts = await redis.incr(`retries:${STREAM}:${id}`);
    await redis.expire(`retries:${STREAM}:${id}`, 86400);
    const poison = e instanceof ContractError;
    log(SERVICE, { level: 'error', msg: e.message, streamId: id, attempts, poison });
    if (poison || attempts >= MAX_ATTEMPTS) {
      // Never lost: parked in the dead-letter stream for a human to inspect.
      await redis.xAdd(DLQ, '*', { ...fields, original_id: id, error: e.message });
      await redis.xAck(STREAM, GROUP, id);
      processed.inc({ result: 'dlq' });
      log(SERVICE, { level: 'warn', msg: 'moved to DLQ', streamId: id });
    }
    // Otherwise: not acked → stays pending → retried by the reclaim loop.
  }
}

async function ensureGroup() {
  try {
    await redis.xGroupCreate(STREAM, GROUP, '0', { MKSTREAM: true });
  } catch (e) {
    if (!String(e.message).includes('BUSYGROUP')) throw e;
  }
}

async function loop() {
  // 1) Messages this consumer received before a crash/restart and never acked.
  const pending = await redis.xReadGroup(GROUP, CONSUMER, { key: STREAM, id: '0' }, { COUNT: 1000 });
  if (pending) for (const m of pending[0].messages) await handle(m.id, m.message);

  for (let failures = 0; ;) {
    try {
      // 2) Messages stuck >10 s at a dead/other consumer, or failed here: claim and retry.
      const claimed = await redis.xAutoClaim(STREAM, GROUP, CONSUMER, 10000, '0-0', { COUNT: 20 });
      for (const m of claimed.messages) if (m) await handle(m.id, m.message);

      // 3) New messages (block up to 2 s).
      const res = await redis.xReadGroup(GROUP, CONSUMER, { key: STREAM, id: '>' }, { COUNT: 20, BLOCK: 2000 });
      if (res) for (const m of res[0].messages) await handle(m.id, m.message);
      failures = 0;
    } catch (e) {
      // Broker (or DB) down: don't crash — wait with exponential backoff + jitter and try again.
      loopErrors.inc();
      const delay = backoffDelay(failures++, { baseMs: 200, maxMs: 5000 });
      withLogContext({ requestId: 'consumer-loop' }, () =>
        log(SERVICE, { level: 'error', msg: `consumer loop: ${e.message}; retry in ${delay} ms` }));
      await sleep(delay);
    }
  }
}

(async () => {
  await withRetry('postgres migrate', () => migrate(), { service: SERVICE });
  await withRetry('redis connect', () => redis.connect(), { service: SERVICE });
  await ensureGroup();
  createApp(SERVICE, { ready: async () => { await pool.query('SELECT 1'); await redis.ping(); } }).listen(PORT);
  log(SERVICE, { msg: `consuming ${STREAM} as ${GROUP}/${CONSUMER}` });
  await loop();
})().catch((e) => { log(SERVICE, { level: 'fatal', msg: e.message }); process.exit(1); });

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
