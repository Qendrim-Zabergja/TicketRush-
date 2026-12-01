'use strict';
// order-service — orders + simulated payment. Contract: contracts/order-service.openapi.yaml
// Sync:  → queue-service  POST /admissions/verify  (timeout QUEUE_TIMEOUT_MS, no retry)
//        → inventory-service POST /holds           (timeout INVENTORY_TIMEOUT_MS, 1 retry, idempotent by orderId)
// Async: order.paid → outbox (same transaction) → Redis Streams → inventory-worker
const crypto = require('node:crypto');
const { createClient } = require('redis');
const { createApp, HttpError, log, withRetry } = require('./http');
const { pool, migrate, tx } = require('./db');
const { buildOrderPaid } = require('./events');
const { startRelay } = require('./outbox-relay');

const SERVICE = 'order-service';
const PORT = Number(process.env.PORT) || 8083;
const QUEUE_URL = process.env.QUEUE_URL || 'http://localhost:8081';
const INVENTORY_URL = process.env.INVENTORY_URL || 'http://localhost:8082';
const QUEUE_TIMEOUT_MS = Number(process.env.QUEUE_TIMEOUT_MS) || 300;
const INVENTORY_TIMEOUT_MS = Number(process.env.INVENTORY_TIMEOUT_MS) || 500;
const PRICE_CENTS = 3500;

const redis = createClient({ url: process.env.REDIS_URL || 'redis://localhost:6379' });
redis.on('error', (e) => log(SERVICE, { level: 'error', msg: `redis: ${e.message}` }));

// Synchronous HTTP call with a hard timeout. Network error / timeout → { ok:false, unavailable:true }.
async function callJson(url, body, { timeoutMs, headers = {} }) {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const json = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, body: json, unavailable: res.status >= 500 };
  } catch (e) {
    return { ok: false, status: 0, body: {}, unavailable: true, reason: e.name === 'TimeoutError' ? 'timeout' : e.message };
  }
}

// Simulated payment provider (module, not a service — ADR-0001).
function simulatePayment(outcome = 'approve') {
  return outcome === 'approve' ? 'APPROVED' : 'DECLINED';
}

const toOrder = (r, payment) => ({
  orderId: r.id, eventId: r.event_id, quantity: r.quantity, status: r.status,
  holdId: r.hold_id, createdAt: r.created_at,
  ...(payment ? { payment } : {}),
});

const app = createApp(SERVICE, { ready: async () => { await pool.query('SELECT 1'); await redis.ping(); } });

app.route('POST', '/orders', async ({ body, headers }) => {
  const idemKey = headers['idempotency-key'];
  const queueToken = headers['x-queue-token'];
  const { eventId, quantity, buyer = {}, payment = {} } = body;
  if (!idemKey || !queueToken) throw new HttpError(400, 'MISSING_HEADER', 'Idempotency-Key and X-Queue-Token are required');
  if (!eventId || ![1, 2].includes(quantity) || !buyer.email) {
    throw new HttpError(422, 'VALIDATION', 'eventId, quantity (1 or 2) and buyer.email are required');
  }

  // 0) Same Idempotency-Key → same order, no second purchase.
  const prev = await pool.query('SELECT * FROM orders WHERE idempotency_key = $1', [idemKey]);
  if (prev.rows[0]) return { status: 200, body: toOrder(prev.rows[0]) };

  // 1) SYNC → queue-service: is this buyer admitted? (no retry: verify consumes the token)
  const v = await callJson(`${QUEUE_URL}/admissions/verify`, { token: queueToken, eventId }, { timeoutMs: QUEUE_TIMEOUT_MS });
  if (v.unavailable) throw new HttpError(503, 'QUEUE_UNAVAILABLE', `Queue did not answer (${v.reason || v.status}); try again`, { 'Retry-After': '2' });
  if (!v.ok) throw new HttpError(403, v.body.error?.code || 'NOT_ADMITTED', v.body.error?.message || 'Not admitted');

  // 2) SYNC → inventory-service: atomic hold. 1 retry is safe: POST /holds is idempotent by orderId.
  const orderId = crypto.randomUUID();
  const holdReq = { eventId, orderId, quantity, ttlSeconds: 300 };
  let h = await callJson(`${INVENTORY_URL}/holds`, holdReq, { timeoutMs: INVENTORY_TIMEOUT_MS, headers: { 'Idempotency-Key': orderId } });
  if (h.unavailable) h = await callJson(`${INVENTORY_URL}/holds`, holdReq, { timeoutMs: INVENTORY_TIMEOUT_MS, headers: { 'Idempotency-Key': orderId } });
  if (h.unavailable) throw new HttpError(503, 'INVENTORY_UNAVAILABLE', `Inventory did not answer (${h.reason || h.status}); try again`, { 'Retry-After': '2' });
  if (h.status === 409) throw new HttpError(409, 'SOLD_OUT', 'Sold out');
  if (!h.ok) throw new HttpError(502, 'INVENTORY_ERROR', h.body.error?.message || 'Inventory error');
  const holdId = h.body.holdId;

  // 3) Simulated payment.
  const paymentStatus = simulatePayment(payment.outcome);
  const amountCents = PRICE_CENTS * quantity;

  if (paymentStatus === 'DECLINED') {
    await callJson(`${INVENTORY_URL}/holds/${holdId}/release`, {}, { timeoutMs: INVENTORY_TIMEOUT_MS });
    await tx(async (c) => {
      await c.query(`INSERT INTO orders (id, idempotency_key, event_id, buyer_email, quantity, status, hold_id, amount_cents)
                     VALUES ($1,$2,$3,$4,$5,'FAILED',$6,$7)`, [orderId, idemKey, eventId, buyer.email, quantity, holdId, amountCents]);
      await c.query(`INSERT INTO payments (id, order_id, status, amount_cents) VALUES ($1,$2,'DECLINED',$3)`,
        [crypto.randomUUID(), orderId, amountCents]);
    });
    throw new HttpError(402, 'PAYMENT_DECLINED', 'Payment was declined; tickets were released');
  }

  // 4) ONE transaction: order + payment + outbox event. Either all three exist or none.
  const order = await tx(async (c) => {
    const o = await c.query(
      `INSERT INTO orders (id, idempotency_key, event_id, buyer_email, quantity, status, hold_id, amount_cents)
       VALUES ($1,$2,$3,$4,$5,'PAID',$6,$7) RETURNING *`,
      [orderId, idemKey, eventId, buyer.email, quantity, holdId, amountCents]);
    const paymentId = crypto.randomUUID();
    await c.query(`INSERT INTO payments (id, order_id, status, amount_cents) VALUES ($1,$2,'APPROVED',$3)`,
      [paymentId, orderId, amountCents]);
    const evt = buildOrderPaid({ id: orderId, eventId, holdId, quantity, amountCents, buyerEmail: buyer.email });
    await c.query('INSERT INTO outbox (message_id, type, payload) VALUES ($1, $2, $3)', [evt.message_id, evt.type, evt]);
    return toOrder(o.rows[0], { paymentId, status: 'APPROVED', amountCents });
  });

  return { status: 201, body: order };
});

app.route('GET', '/orders/{orderId}', async ({ params }) => {
  if (!/^[0-9a-f-]{36}$/i.test(params.orderId)) throw new HttpError(404, 'ORDER_NOT_FOUND', 'Unknown order');
  const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [params.orderId]);
  if (!rows[0]) throw new HttpError(404, 'ORDER_NOT_FOUND', 'Unknown order');
  return { status: 200, body: toOrder(rows[0]) };
});

(async () => {
  await withRetry('postgres migrate', () => migrate(), { service: SERVICE });
  await withRetry('redis connect', () => redis.connect(), { service: SERVICE });
  startRelay(redis, SERVICE);
  const server = app.listen(PORT);
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => app.shutdown(server, async () => { await redis.quit().catch(() => {}); await pool.end(); }));
  }
})().catch((e) => { log(SERVICE, { level: 'fatal', msg: e.message }); process.exit(1); });
