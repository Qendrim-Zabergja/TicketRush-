'use strict';
// inventory-worker — consumes order.paid from Redis Streams and confirms the hold.
// Guarantees: at-least-once delivery (consumer group + XACK after commit)
//           + idempotent effect (processed_events in the SAME transaction) = effectively once.
const os = require('node:os');
const { createClient } = require('redis');
const { createApp, log, withRetry } = require('./http');
const { pool, migrate, tx } = require('./db');
const { parseOrderPaid, ContractError } = require('./order-paid');

const SERVICE = 'inventory-worker';
const PORT = Number(process.env.PORT) || 8084;
const STREAM = 'events:orders';
const GROUP = 'inventory';
const CONSUMER = process.env.CONSUMER_NAME || os.hostname();
const DLQ = `${STREAM}:dlq`;
const MAX_ATTEMPTS = 3;

const redis = createClient({ url: process.env.REDIS_URL || 'redis://localhost:6379' });
redis.on('error', (e) => log(SERVICE, { level: 'error', msg: `redis: ${e.message}` }));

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

async function handle(id, fields) {
  try {
    const evt = parseOrderPaid(fields);
    const result = await applyOrderPaid(evt);
    await redis.xAck(STREAM, GROUP, id);
    log(SERVICE, { msg: result === 'applied' ? 'order.paid applied' : 'order.paid duplicate skipped',
      streamId: id, messageId: evt.messageId, orderId: evt.orderId });
  } catch (e) {
    const attempts = await redis.incr(`retries:${STREAM}:${id}`);
    await redis.expire(`retries:${STREAM}:${id}`, 86400);
    const poison = e instanceof ContractError;
    log(SERVICE, { level: 'error', msg: e.message, streamId: id, attempts, poison });
    if (poison || attempts >= MAX_ATTEMPTS) {
      // Never lost: parked in the dead-letter stream for a human to inspect.
      await redis.xAdd(DLQ, '*', { ...fields, original_id: id, error: e.message });
      await redis.xAck(STREAM, GROUP, id);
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

  for (;;) {
    // 2) Messages stuck >10 s at a dead/other consumer, or failed here: claim and retry.
    const claimed = await redis.xAutoClaim(STREAM, GROUP, CONSUMER, 10000, '0-0', { COUNT: 20 });
    for (const m of claimed.messages) if (m) await handle(m.id, m.message);

    // 3) New messages (block up to 2 s).
    const res = await redis.xReadGroup(GROUP, CONSUMER, { key: STREAM, id: '>' }, { COUNT: 20, BLOCK: 2000 });
    if (res) for (const m of res[0].messages) await handle(m.id, m.message);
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
