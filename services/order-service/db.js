'use strict';
// orders DB — owned only by order-service.
const { Pool } = require('pg');

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10 });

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
