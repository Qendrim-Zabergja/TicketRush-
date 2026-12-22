'use strict';
// order-service — orders + simulated payment. Contract: contracts/order-service.openapi.yaml
// Sync (F5: timeout + retry with backoff/jitter + circuit breaker, see resilience.js and ADR-0008):
//   → queue-service     POST /admissions/verify  timeout QUEUE_TIMEOUT_MS, retry: safe (idempotent by Idempotency-Key)
//   → inventory-service POST /holds              timeout INVENTORY_TIMEOUT_MS, retry: safe (idempotent by orderId)
// Async: order.paid → outbox (same transaction) → Redis Streams → inventory-worker
const crypto = require('node:crypto');
const { createClient } = require('redis');
const { propagation, context } = require('@opentelemetry/api');
const { createApp, HttpError, log, withRetry, promClient, currentRequestId } = require('./http');
const { retry, CircuitBreaker, CircuitOpenError, DeadlineExceededError, STATE_VALUE, redisOptions } = require('./resilience');
const { pool, migrate, tx } = require('./db');
const { buildOrderPaid } = require('./events');
const { startRelay } = require('./outbox-relay');

const SERVICE = 'order-service';
const PORT = Number(process.env.PORT) || 8083;
const QUEUE_URL = process.env.QUEUE_URL || 'http://localhost:8081';
const INVENTORY_URL = process.env.INVENTORY_URL || 'http://localhost:8082';
const QUEUE_TIMEOUT_MS = Number(process.env.QUEUE_TIMEOUT_MS) || 300;
const INVENTORY_TIMEOUT_MS = Number(process.env.INVENTORY_TIMEOUT_MS) || 500;
const RETRIES = Number(process.env.DEP_RETRIES ?? 2);            // 1 try + 2 retries
const DEADLINE_MS = Number(process.env.DEP_DEADLINE_MS) || 1500;  // total budget per dependency call
const CB_ENABLED = process.env.CB_ENABLED !== 'false';          // switch for the chaos experiment (before/after)
const CB_FAILURES = Number(process.env.CB_FAILURES) || 5;
const CB_OPEN_MS = Number(process.env.CB_OPEN_MS) || 5000;
const PRICE_CENTS = 3500;

const redis = createClient(redisOptions(process.env.REDIS_URL || 'redis://localhost:6379'));
redis.on('error', (e) => log(SERVICE, { level: 'error', msg: `redis: ${e.message}` }));

// ---- metrics specific to this service ----
const depCalls = new promClient.Counter({ name: 'dependency_requests_total', help: 'Calls to other services by outcome',
  labelNames: ['target', 'outcome'] }); // outcome: ok | client_error | server_error | timeout | network_error | short_circuit
const depDuration = new promClient.Histogram({ name: 'dependency_request_duration_seconds', help: 'Duration of one call attempt to another service',
  labelNames: ['target'], buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.2, 0.3, 0.5, 1] });
const depRetries = new promClient.Counter({ name: 'dependency_retries_total', help: 'Retries of calls to other services', labelNames: ['target'] });
const breakerState = new promClient.Gauge({ name: 'circuit_breaker_state', help: '0 = closed, 1 = half-open, 2 = open', labelNames: ['target'] });
const ordersTotal = new promClient.Counter({ name: 'orders_total', help: 'Order attempts by result', labelNames: ['result'] });

function makeBreaker(target) {
  breakerState.set({ target }, 0);
  return new CircuitBreaker(target, {
    enabled: CB_ENABLED, failureThreshold: CB_FAILURES, openMs: CB_OPEN_MS,
    onStateChange: (from, to) => {
      breakerState.set({ target }, STATE_VALUE[to]);
      log(SERVICE, { level: to === 'OPEN' ? 'warn' : 'info', msg: `circuit ${target}: ${from} -> ${to}`, target });
    },
  });
}
const breakers = { 'queue-service': makeBreaker('queue-service'), 'inventory-service': makeBreaker('inventory-service') };

class DependencyError extends Error {
  constructor(target, reason, status = 0) { super(`${target}: ${reason}`); Object.assign(this, { target, reason, status, retryable: true }); }
}

// ONE HTTP attempt with a hard timeout. 2xx/4xx → returned (an answer). 5xx/timeout/network → DependencyError (retryable).
async function attempt(target, url, body, { timeoutMs, headers = {} }) {
  const end = depDuration.startTimer({ target });
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Request-Id': currentRequestId() || crypto.randomUUID(), ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    end();
    const timeout = e.name === 'TimeoutError';
    depCalls.inc({ target, outcome: timeout ? 'timeout' : 'network_error' });
    throw new DependencyError(target, timeout ? `timeout after ${timeoutMs} ms` : (e.cause?.code || e.message));
  }
  const json = await res.json().catch(() => ({}));
  end();
  if (res.status >= 500) {
    depCalls.inc({ target, outcome: 'server_error' });
    throw new DependencyError(target, `HTTP ${res.status}`, res.status);
  }
  depCalls.inc({ target, outcome: res.ok ? 'ok' : 'client_error' });
  return { ok: res.ok, status: res.status, body: json };
}

// Resilient call = retry( breaker( attempt with timeout ) ).
// The breaker sees every attempt, so a dead dependency opens it quickly; once open, retry stops at once
// (CircuitOpenError is not retryable) → the caller gets a fast 503 instead of waiting for timeouts.
// Only used for idempotent calls: a retry can never create a second hold or consume a second token.
async function callDependency(target, url, body, opts) {
  const breaker = breakers[target];
  try {
    return await retry(() => breaker.exec(() => attempt(target, url, body, opts)), {
      retries: opts.retries ?? RETRIES, baseMs: 50, maxMs: 400, deadlineMs: DEADLINE_MS,
      onRetry: (e, n, delay) => {
        depRetries.inc({ target });
        log(SERVICE, { level: 'warn', msg: `retry ${n} to ${target} in ${delay} ms (${e.message})`, target });
      },
    });
  } catch (e) {
    if (e instanceof CircuitOpenError) depCalls.inc({ target, outcome: 'short_circuit' });
    throw e;
  }
}

// Dependency failure → 503 + Retry-After. The client retries with the SAME Idempotency-Key (safe).
function unavailable(code, target, e) {
  const retryAfterS = e instanceof CircuitOpenError ? Math.max(1, Math.ceil(e.retryAfterMs / 1000)) : 2;
  const why = e instanceof CircuitOpenError ? 'circuit open'
    : e instanceof DeadlineExceededError ? `deadline exceeded (${e.cause?.message})` : e.message;
  ordersTotal.inc({ result: 'unavailable' });
  return new HttpError(503, code, `${target} unavailable (${why}); try again with the same Idempotency-Key`, { 'Retry-After': String(retryAfterS) });
}

// Simulated payment provider (module, not a service — ADR-0001).
function simulatePayment(outcome = 'approve') {
  return outcome === 'approve' ? 'APPROVED' : 'DECLINED';
}

// Deterministic order id from the Idempotency-Key: a retried purchase always maps to the same order/hold.
function uuidFromKey(key) {
  const h = crypto.createHash('sha256').update(`order:${key}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50; h[8] = (h[8] & 0x3f) | 0x80; // UUID v5-style version/variant bits
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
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

  // Fail fast: if inventory is known to be down, don't even touch the queue token.
  if (!breakers['inventory-service'].canRequest()) {
    depCalls.inc({ target: 'inventory-service', outcome: 'short_circuit' });
    throw unavailable('INVENTORY_UNAVAILABLE', 'inventory-service', new CircuitOpenError('inventory-service', breakers['inventory-service'].retryAfterMs()));
  }

  // 1) SYNC → queue-service: is this buyer admitted? Idempotent by Idempotency-Key: the same purchase may verify
  //    the same token again (retry, or client retry after a 503) — a DIFFERENT purchase gets TOKEN_USED.
  let v;
  try {
    v = await callDependency('queue-service', `${QUEUE_URL}/admissions/verify`, { token: queueToken, eventId, idempotencyKey: idemKey },
      { timeoutMs: QUEUE_TIMEOUT_MS });
  } catch (e) { throw unavailable('QUEUE_UNAVAILABLE', 'queue-service', e); }
  if (!v.ok) {
    ordersTotal.inc({ result: 'rejected' });
    throw new HttpError(403, v.body.error?.code || 'NOT_ADMITTED', v.body.error?.message || 'Not admitted');
  }

  // 2) SYNC → inventory-service: atomic hold. orderId is derived from the Idempotency-Key, so every retry
  //    (ours or the client's) asks for the SAME hold → POST /holds returns the existing one, never a second one.
  const orderId = uuidFromKey(idemKey);
  const holdReq = { eventId, orderId, quantity, ttlSeconds: 300 };
  let h;
  try {
    h = await callDependency('inventory-service', `${INVENTORY_URL}/holds`, holdReq,
      { timeoutMs: INVENTORY_TIMEOUT_MS, headers: { 'Idempotency-Key': orderId } });
  } catch (e) { throw unavailable('INVENTORY_UNAVAILABLE', 'inventory-service', e); }
  if (h.status === 409) { ordersTotal.inc({ result: 'sold_out' }); throw new HttpError(409, 'SOLD_OUT', 'Sold out'); }
  if (!h.ok) throw new HttpError(502, 'INVENTORY_ERROR', h.body.error?.message || 'Inventory error');
  const holdId = h.body.holdId;

  // 3) Simulated payment.
  const paymentStatus = simulatePayment(payment.outcome);
  const amountCents = PRICE_CENTS * quantity;

  if (paymentStatus === 'DECLINED') {
    // Release is idempotent (only a HELD hold changes) → safe to retry. If it still fails the tickets stay HELD
    // (known limit: no job frees expired holds yet) → logged as an error with the holdId.
    await callDependency('inventory-service', `${INVENTORY_URL}/holds/${holdId}/release`, {}, { timeoutMs: INVENTORY_TIMEOUT_MS })
      .catch((e) => log(SERVICE, { level: 'error', msg: `release failed, hold stays HELD: ${e.message}`, holdId }));
    await tx(async (c) => {
      await c.query(`INSERT INTO orders (id, idempotency_key, event_id, buyer_email, quantity, status, hold_id, amount_cents)
                     VALUES ($1,$2,$3,$4,$5,'FAILED',$6,$7)`, [orderId, idemKey, eventId, buyer.email, quantity, holdId, amountCents]);
      await c.query(`INSERT INTO payments (id, order_id, status, amount_cents) VALUES ($1,$2,'DECLINED',$3)`,
        [crypto.randomUUID(), orderId, amountCents]);
    });
    ordersTotal.inc({ result: 'declined' });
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
    // Trace context travels with the event (outside the contract payload) → the worker continues the same trace.
    const traceCtx = { request_id: currentRequestId() };
    propagation.inject(context.active(), traceCtx);
    await c.query('INSERT INTO outbox (message_id, type, payload, trace_context) VALUES ($1, $2, $3, $4)',
      [evt.message_id, evt.type, evt, traceCtx]);
    return toOrder(o.rows[0], { paymentId, status: 'APPROVED', amountCents });
  });

  ordersTotal.inc({ result: 'paid' });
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
