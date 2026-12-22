'use strict';
// queue-service — FIFO waiting room. Contract: contracts/queue-service.openapi.yaml
// Data owner of: Redis keys q:* (see docs/architecture.md and ADR-0003).
const crypto = require('node:crypto');
const { createClient } = require('redis');
const { createApp, HttpError, log, withRetry, promClient } = require('./http');
const { redisOptions } = require('./resilience');

const SERVICE = 'queue-service';
const PORT = Number(process.env.PORT) || 8081;
const EVENT_ID = process.env.EVENT_ID || 'concert-2026';
const ADMIT_PER_SECOND = Number(process.env.ADMIT_PER_SECOND) || 50;
const TOKEN_TTL_S = 3600;

// Fails fast while Redis is down (→ 503) and reconnects with backoff + jitter (resilience.js).
const redis = createClient(redisOptions(process.env.REDIS_URL || 'redis://localhost:6379'));
redis.on('error', (e) => log(SERVICE, { level: 'error', msg: `redis: ${e.message}` }));

const k = {
  open: (e) => `q:${e}:open`,
  seq: (e) => `q:${e}:seq`,
  admitted: (e) => `q:${e}:admitted_upto`,
  lock: (e) => `q:${e}:admit_lock`,
  token: (t) => `q:tok:${t}`,
  used: (t) => `q:used:${t}`,
};

const joined = new promClient.Counter({ name: 'queue_joined_total', help: 'Buyers who joined the queue' });
// Queue length = joined − admitted, read from Redis at scrape time.
new promClient.Gauge({
  name: 'queue_waiting', help: 'Buyers waiting (seq − admitted_upto)',
  async collect() {
    try {
      const [seq, upto] = await Promise.all([redis.get(k.seq(EVENT_ID)), redis.get(k.admitted(EVENT_ID))]);
      this.set(Math.max(0, (Number(seq) || 0) - (Number(upto) || 0)));
    } catch { /* Redis down: keep the last value */ }
  },
});

async function admittedUpTo(eventId) {
  return Number(await redis.get(k.admitted(eventId))) || 0;
}

const app = createApp(SERVICE, { ready: () => redis.ping() });

// POST /queue/join — hot path, SLO p95 <= 200 ms: one INCR + one HSET.
app.route('POST', '/queue/join', async ({ body }) => {
  const eventId = body.eventId;
  if (!eventId) throw new HttpError(422, 'VALIDATION', 'eventId is required');
  if ((await redis.get(k.open(eventId))) !== '1') throw new HttpError(409, 'SALE_NOT_OPEN', 'Sale is not open');

  const seq = await redis.incr(k.seq(eventId));
  const token = 'q_' + crypto.randomUUID();
  const joinedAt = new Date().toISOString();
  await redis.multi()
    .hSet(k.token(token), { eventId, seq: String(seq), joinedAt })
    .expire(k.token(token), TOKEN_TTL_S)
    .exec();

  joined.inc();
  const position = Math.max(0, seq - (await admittedUpTo(eventId)));
  return { status: 202, body: { token, seq, position, joinedAt } };
});

app.route('GET', '/queue/status/{token}', async ({ params }) => {
  const t = await redis.hGetAll(k.token(params.token));
  if (!t.seq) throw new HttpError(404, 'TOKEN_NOT_FOUND', 'Unknown or expired token');
  const seq = Number(t.seq);
  const upto = await admittedUpTo(t.eventId);
  const admitted = seq <= upto;
  return {
    status: 200,
    headers: { 'Retry-After': '2' },
    body: { status: admitted ? 'ADMITTED' : 'WAITING', position: admitted ? 0 : seq - upto },
  };
});

// POST /admissions/verify — called synchronously by order-service. One order per token.
// Idempotent (F5): the token is bound to the purchase's idempotencyKey. The SAME purchase may verify again
// (order-service retry after a timeout, or the buyer retrying after a 503) → 200; a DIFFERENT purchase → TOKEN_USED.
app.route('POST', '/admissions/verify', async ({ body }) => {
  const { token, eventId, idempotencyKey } = body;
  if (!token || !eventId) throw new HttpError(422, 'VALIDATION', 'token and eventId are required');
  const t = await redis.hGetAll(k.token(token));
  if (!t.seq || t.eventId !== eventId) throw new HttpError(403, 'TOKEN_INVALID', 'Token does not exist for this event');
  const seq = Number(t.seq);
  if (seq > (await admittedUpTo(eventId))) throw new HttpError(403, 'NOT_ADMITTED', 'Token is still waiting in the queue');
  const owner = idempotencyKey ? `key:${idempotencyKey}` : '1';
  const firstUse = await redis.set(k.used(token), owner, { NX: true, EX: TOKEN_TTL_S });
  if (!firstUse && (!idempotencyKey || (await redis.get(k.used(token))) !== owner)) {
    throw new HttpError(403, 'TOKEN_USED', 'Token was already used for an order');
  }
  return { status: 200, body: { valid: true, seq } };
});

// Admitter: every second, exactly one replica (lock) lets the next N buyers in. FIFO by construction.
async function admitTick() {
  try {
    const gotLock = await redis.set(k.lock(EVENT_ID), '1', { NX: true, PX: 900 });
    if (gotLock && (await redis.get(k.open(EVENT_ID))) === '1') {
      await redis.incrBy(k.admitted(EVENT_ID), ADMIT_PER_SECOND);
    }
  } catch (e) {
    log(SERVICE, { level: 'error', msg: `admitter: ${e.message}` });
  }
}

(async () => {
  await withRetry('redis connect', () => redis.connect(), { service: SERVICE });
  if (process.env.SALE_OPEN === 'true') await redis.set(k.open(EVENT_ID), '1');
  setInterval(admitTick, 1000);
  const server = app.listen(PORT);
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => app.shutdown(server, () => redis.quit()));
  }
})().catch((e) => { log(SERVICE, { level: 'fatal', msg: e.message }); process.exit(1); });
