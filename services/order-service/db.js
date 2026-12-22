'use strict';
// orders DB — owned only by order-service.
const { Pool } = require('pg');

// Timeouts on every DB call (F5): never wait forever for a connection or a query.
const pool = new Pool({
  connectionString: process.env.DATABASE_URL, max: 10,
  connectionTimeoutMillis: Number(process.env.PG_CONNECT_TIMEOUT_MS) || 2000, // waiting for a free/new connection
  query_timeout: Number(process.env.PG_QUERY_TIMEOUT_MS) || 3000,             // client side: give up on the answer
  statement_timeout: Number(process.env.PG_QUERY_TIMEOUT_MS) || 3000,         // server side: Postgres cancels the query
});
pool.on('error', () => {}); // an idle client lost its connection (DB restart): the pool replaces it, don't crash

async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id              uuid PRIMARY KEY,
      idempotency_key text NOT NULL UNIQUE,   -- client retry → same order, never two
      event_id        text NOT NULL,
      buyer_email     text NOT NULL,
      quantity        int  NOT NULL,
      status          text NOT NULL,          -- PAID | FAILED
      hold_id         uuid,
      amount_cents    int  NOT NULL,
      created_at      timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS payments (
      id           uuid PRIMARY KEY,
      order_id     uuid NOT NULL REFERENCES orders(id),
      status       text NOT NULL,             -- APPROVED | DECLINED
      amount_cents int  NOT NULL,
      created_at   timestamptz NOT NULL DEFAULT now()
    );
    -- Transactional outbox: written in the SAME transaction as the order, published later.
    CREATE TABLE IF NOT EXISTS outbox (
      id           bigserial PRIMARY KEY,
      message_id   uuid  NOT NULL UNIQUE,
      type         text  NOT NULL,
      payload      jsonb NOT NULL,
      created_at   timestamptz NOT NULL DEFAULT now(),
      published_at timestamptz
    );
    CREATE INDEX IF NOT EXISTS outbox_unpublished ON outbox (id) WHERE published_at IS NULL;
    -- F5 (add-only): W3C trace context + request id of the request that wrote the event → the trace continues in the worker.
    ALTER TABLE outbox ADD COLUMN IF NOT EXISTS trace_context jsonb;
  `);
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
