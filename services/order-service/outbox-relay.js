'use strict';
// Outbox relay: reads unpublished rows and XADDs them to Redis Streams.
// If XADD succeeds but the UPDATE fails, the row is sent again → consumers must be idempotent (they are).
const { pool } = require('./db');
const { log } = require('./http');

const STREAM = 'events:orders';
const BATCH = 100;

function startRelay(redis, service, intervalMs = 500) {
  let running = false;

  async function tick() {
    if (running) return;
    running = true;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // SKIP LOCKED: several order-service replicas can relay without double-reading the same rows.
      const { rows } = await client.query(
        `SELECT id, message_id, type, payload FROM outbox
          WHERE published_at IS NULL ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED`, [BATCH]);
      for (const r of rows) {
        await redis.xAdd(STREAM, '*', {
          message_id: r.message_id,
          type: r.type,
          payload: JSON.stringify(r.payload),
        });
      }
      if (rows.length) {
        await client.query('UPDATE outbox SET published_at = now() WHERE id = ANY($1)', [rows.map((r) => r.id)]);
      }
      await client.query('COMMIT');
      if (rows.length) log(service, { msg: 'outbox published', count: rows.length });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      log(service, { level: 'error', msg: `outbox relay: ${e.message} (will retry)` });
    } finally {
      client.release();
      running = false;
    }
  }

  return setInterval(tick, intervalMs);
}

module.exports = { startRelay, STREAM };
