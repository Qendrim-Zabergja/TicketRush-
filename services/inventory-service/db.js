'use strict';
// inventory DB — owned only by inventory-service (API + worker).
const { Pool } = require('pg');

// Timeouts on every DB call (F5): never wait forever for a connection or a query.
const pool = new Pool({
  connectionString: process.env.DATABASE_URL, max: 10,
  connectionTimeoutMillis: Number(process.env.PG_CONNECT_TIMEOUT_MS) || 2000, // waiting for a free/new connection
  query_timeout: Number(process.env.PG_QUERY_TIMEOUT_MS) || 3000,             // client side: give up on the answer
  statement_timeout: Number(process.env.PG_QUERY_TIMEOUT_MS) || 3000,         // server side: Postgres cancels the query
});
pool.on('error', () => {}); // an idle client lost its connection (DB restart): the pool replaces it, don't crash

async function migrate(eventId, total) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ticket_pools (
      event_id  text PRIMARY KEY,
      total     int  NOT NULL,
      available int  NOT NULL CHECK (available >= 0),   -- overselling is impossible at DB level
      sold      int  NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS holds (
      id         uuid PRIMARY KEY,
      event_id   text NOT NULL REFERENCES ticket_pools(event_id),
      order_id   text NOT NULL UNIQUE,                   -- one hold per order (idempotent POST /holds)
      quantity   int  NOT NULL CHECK (quantity BETWEEN 1 AND 2),
      status     text NOT NULL,                          -- HELD | CONFIRMED | RELEASED
      expires_at timestamptz NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    -- Idempotent consumer: a message_id is applied at most once.
    CREATE TABLE IF NOT EXISTS processed_events (
      message_id   text PRIMARY KEY,
      type         text NOT NULL,
      processed_at timestamptz NOT NULL DEFAULT now()
    );
  `);
  if (eventId) {
    await pool.query(
      `INSERT INTO ticket_pools (event_id, total, available) VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
      [eventId, total],
    );
  }
}

async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

module.exports = { pool, migrate, tx };
