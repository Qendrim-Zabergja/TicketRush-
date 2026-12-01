'use strict';
// inventory-service — tickets and holds. Contract: contracts/inventory-service.openapi.yaml
// Invariant: available >= 0, never oversell (ADR-0002).
const crypto = require('node:crypto');
const { createApp, HttpError, log, withRetry } = require('./http');
const { pool, migrate, tx } = require('./db');

const SERVICE = 'inventory-service';
const PORT = Number(process.env.PORT) || 8082;
const EVENT_ID = process.env.EVENT_ID || 'concert-2026';
const TOTAL = Number(process.env.TOTAL_TICKETS) || 500;

const toHold = (r) => r && ({
  holdId: r.id, eventId: r.event_id, orderId: r.order_id, quantity: r.quantity,
  status: r.status, expiresAt: r.expires_at,
});

const app = createApp(SERVICE, { ready: () => pool.query('SELECT 1') });

app.route('GET', '/events/{eventId}/availability', async ({ params }) => {
  const { rows } = await pool.query(
    'SELECT event_id, total, available, sold FROM ticket_pools WHERE event_id = $1', [params.eventId]);
  if (!rows[0]) throw new HttpError(404, 'EVENT_NOT_FOUND', 'Unknown event');
  const r = rows[0];
  return {
    status: 200,
    headers: { 'Cache-Control': 'public, max-age=2' },
    body: { eventId: r.event_id, total: r.total, available: r.available, sold: r.sold },
  };
});

// POST /holds — synchronous call from order-service. Atomic: no read-then-write.
app.route('POST', '/holds', async ({ body }) => {
  const { eventId, orderId, quantity } = body;
  const ttlSeconds = Number(body.ttlSeconds) || 300;
  if (!eventId || !orderId || ![1, 2].includes(quantity)) {
    throw new HttpError(422, 'VALIDATION', 'eventId, orderId and quantity (1 or 2) are required');
  }
  return tx(async (c) => {
    // Retry of the same order → return the existing hold (idempotent).
    const existing = await c.query('SELECT * FROM holds WHERE order_id = $1', [orderId]);
    if (existing.rows[0]) return { status: 200, body: toHold(existing.rows[0]) };

    const upd = await c.query(
      `UPDATE ticket_pools SET available = available - $2
        WHERE event_id = $1 AND available >= $2 RETURNING available`,
      [eventId, quantity]);
    if (upd.rowCount === 0) throw new HttpError(409, 'SOLD_OUT', 'Not enough tickets left');

    const ins = await c.query(
      `INSERT INTO holds (id, event_id, order_id, quantity, status, expires_at)
       VALUES ($1, $2, $3, $4, 'HELD', now() + make_interval(secs => $5)) RETURNING *`,
      [crypto.randomUUID(), eventId, orderId, quantity, ttlSeconds]);
    return { status: 201, body: toHold(ins.rows[0]) };
  });
});

// Release (payment declined): give the tickets back. Only a HELD hold can be released.
app.route('POST', '/holds/{holdId}/release', async ({ params }) => tx(async (c) => {
  const r = await c.query(
    `UPDATE holds SET status = 'RELEASED' WHERE id = $1 AND status = 'HELD' RETURNING *`, [params.holdId]);
  if (!r.rows[0]) {
    const cur = await c.query('SELECT * FROM holds WHERE id = $1', [params.holdId]);
    if (!cur.rows[0]) throw new HttpError(404, 'HOLD_NOT_FOUND', 'Unknown hold');
    return { status: 200, body: toHold(cur.rows[0]) };
  }
  await c.query('UPDATE ticket_pools SET available = available + $2 WHERE event_id = $1',
    [r.rows[0].event_id, r.rows[0].quantity]);
  return { status: 200, body: toHold(r.rows[0]) };
}));

app.route('GET', '/holds/{holdId}', async ({ params }) => {
  const { rows } = await pool.query('SELECT * FROM holds WHERE id = $1', [params.holdId]);
  if (!rows[0]) throw new HttpError(404, 'HOLD_NOT_FOUND', 'Unknown hold');
  return { status: 200, body: toHold(rows[0]) };
});

(async () => {
  await withRetry('postgres migrate', () => migrate(EVENT_ID, TOTAL), { service: SERVICE });
  const server = app.listen(PORT);
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => app.shutdown(server, () => pool.end()));
  }
})().catch((e) => { log(SERVICE, { level: 'fatal', msg: e.message }); process.exit(1); });
