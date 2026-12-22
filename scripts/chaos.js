#!/usr/bin/env node
'use strict';
// Chaos experiment on the compose stack: steady load, freeze one container for 30 s, measure before/during/after.
// `docker pause` freezes the process: TCP still connects but nobody answers (a hung dependency — worse than a dead one).
// Usage: node scripts/chaos.js [target=inventory-service] [label=run]
//   "before" run: CB_ENABLED=false docker compose up -d order-service && node scripts/chaos.js inventory-service no-breaker
//   "after" run:  docker compose up -d order-service && node scripts/chaos.js inventory-service breaker
// Env: RATE buyers/s (3), BEFORE_S (15), OUTAGE_S (30), AFTER_S (15). Every buyer behaves like a real client:
// on 503 it waits Retry-After and tries again with the SAME Idempotency-Key.
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const TARGET = process.argv[2] || 'inventory-service';
const LABEL = process.argv[3] || 'run';
const RATE = Number(process.env.RATE) || 3;
const [BEFORE, OUTAGE, AFTER] = [['BEFORE_S', 15], ['OUTAGE_S', 30], ['AFTER_S', 15]].map(([k, d]) => (Number(process.env[k]) || d) * 1000);
const QUEUE = process.env.QUEUE_URL || 'http://localhost:8081';
const ORDER = process.env.ORDER_URL || 'http://localhost:8083';
const PROM = process.env.PROM_URL || 'http://localhost:9090';
const EVENT_ID = 'concert-2026';
const RUN = crypto.randomUUID().slice(0, 8);
const CONTAINER = `ticketrush-${TARGET}-1`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const docker = (...a) => execFileSync('docker', a, { encoding: 'utf8' }).trim();
const sql = (db, q) => docker('exec', 'ticketrush-postgres-1', 'psql', '-U', 'postgres', '-d', db, '-Atc', q);
const p = (xs, q) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)] : null; };

const t0 = Date.now();
const at = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(5);
const say = (m) => console.log(`[${at()}s] ${m}`);
const calls = []; // { kind: join|order, start, ms, status }
const buyers = [];

async function http(kind, url, opts) {
  const start = Date.now();
  let status = 0, body = {}, headers;
  try {
    const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(10000) });
    status = res.status; headers = res.headers;
    body = await res.json().catch(() => ({}));
  } catch { /* status 0 = network error or client timeout */ }
  if (kind) calls.push({ kind, start: start - t0, ms: Date.now() - start, status });
  return { status, body, retryAfter: Number(headers?.get('retry-after')) || 1 };
}

async function buyer(i) {
  const b = { i, start: Date.now() - t0, result: 'gave_up', tries: 0 };
  buyers.push(b);
  const json = { 'Content-Type': 'application/json' };
  const deadline = Date.now() + 60000;
  const join = await http('join', `${QUEUE}/queue/join`, { method: 'POST', headers: json, body: JSON.stringify({ eventId: EVENT_ID }) });
  if (!join.body.token) { b.result = 'join_failed'; return; }
  for (let ok = false; !ok && Date.now() < deadline;) {
    ok = (await http(null, `${QUEUE}/queue/status/${join.body.token}`)).body.status === 'ADMITTED';
    if (!ok) await sleep(500);
  }
  const key = crypto.randomUUID();
  while (Date.now() < deadline) {
    b.tries++;
    const r = await http('order', `${ORDER}/orders`, {
      method: 'POST', headers: { ...json, 'Idempotency-Key': key, 'X-Queue-Token': join.body.token },
      body: JSON.stringify({ eventId: EVENT_ID, quantity: 1, buyer: { email: `chaos-${RUN}-${i}@example.com` }, payment: { outcome: 'approve' } }),
    });
    if (r.status === 201 || r.status === 200) { b.result = 'paid'; b.ms = Date.now() - t0 - b.start; return; }
    if (r.status !== 503 && r.status !== 0) { b.result = `http_${r.status}_${r.body.error?.code}`; return; }
    await sleep(r.retryAfter * 1000 + Math.random() * 300);
  }
}

// Watches what an on-call engineer would see: alerts in Prometheus + breaker state in order-service.
const seen = new Map();
let watching = true;
async function watch() {
  let breaker = '';
  while (watching) {
    const [alerts, metrics] = await Promise.all([
      fetch(`${PROM}/api/v1/alerts`, { signal: AbortSignal.timeout(2000) }).then((r) => r.json()).catch(() => null),
      fetch(`${ORDER}/metrics`, { signal: AbortSignal.timeout(2000) }).then((r) => r.text()).catch(() => ''),
    ]);
    const firing = new Set((alerts?.data?.alerts || []).filter((a) => a.state === 'firing')
      .map((a) => `${a.labels.alertname}(${a.labels.job || a.labels.target || '-'})`));
    if (alerts) {
      for (const a of firing) if (!seen.get(a)) { seen.set(a, true); say(`ALERT firing   ${a}`); }
      for (const [a, on] of seen) if (on && !firing.has(a)) { seen.set(a, false); say(`alert resolved ${a}`); }
      for (const a of firing) seen.set(a, true);
    }
    const m = metrics.match(new RegExp(`circuit_breaker_state\\{target="${TARGET}"\\} (\\d)`));
    if (m && m[1] !== breaker) { breaker = m[1]; say(`breaker ${TARGET}: ${['CLOSED', 'HALF_OPEN', 'OPEN'][+m[1]]}`); }
    await sleep(500);
  }
}

(async () => {
  say(`chaos '${LABEL}': ${RATE} buyers/s, pause ${CONTAINER} for ${OUTAGE / 1000} s`);
  const w = watch();
  let paused = false, n = 0;
  const running = [];
  const unpause = () => { if (paused) { docker('unpause', CONTAINER); paused = false; } };
  process.on('exit', unpause);                     // never leave the container frozen
  process.on('SIGINT', () => process.exit(130));
  let pausedAt, resumedAt;
  try {
    for (const end = t0 + BEFORE + OUTAGE + AFTER; Date.now() < end;) {
      const t = Date.now() - t0;
      if (!pausedAt && t >= BEFORE) { docker('pause', CONTAINER); paused = true; pausedAt = Date.now() - t0; say(`>>> PAUSED ${TARGET}`); }
      if (pausedAt && !resumedAt && t >= pausedAt + OUTAGE) { unpause(); resumedAt = Date.now() - t0; say(`<<< RESUMED ${TARGET}`); }
      running.push(buyer(++n));
      await sleep(1000 / RATE);
    }
  } finally { unpause(); }
  say(`load stopped, waiting for ${n} buyers to finish`);
  await Promise.all(running);
  await sleep(3000); // let the worker drain the stream
  watching = false; await w;

  const phase = (c) => (c.start < pausedAt ? 'before' : c.start < resumedAt ? 'outage' : 'after');
  const table = [];
  for (const kind of ['join', 'order']) {
    for (const ph of ['before', 'outage', 'after']) {
      const cs = calls.filter((c) => c.kind === kind && phase(c) === ph);
      const ms = cs.map((c) => c.ms);
      const codes = {};
      for (const c of cs) codes[c.status] = (codes[c.status] || 0) + 1;
      table.push({ call: kind, phase: ph, requests: cs.length, p50_ms: p(ms, 0.5), p95_ms: p(ms, 0.95), max_ms: Math.max(...ms), codes: JSON.stringify(codes) });
    }
  }
  console.table(table);
  const firstOk = calls.filter((c) => c.kind === 'order' && c.status === 201 && c.start + c.ms > resumedAt).map((c) => c.start + c.ms - resumedAt);
  const results = {};
  for (const b of buyers) results[b.result] = (results[b.result] || 0) + 1;
  const like = `chaos-${RUN}-%`;
  const out = {
    label: LABEL, target: TARGET, buyers: n, results,
    recovery_ms: firstOk.length ? Math.min(...firstOk) : null,
    paid_orders_db: Number(sql('orders', `SELECT count(*) FROM orders WHERE status='PAID' AND buyer_email LIKE '${like}'`)),
    buyers_with_two_orders: Number(sql('orders', `SELECT count(*) FROM (SELECT 1 FROM orders WHERE buyer_email LIKE '${like}' GROUP BY buyer_email HAVING count(*) > 1) x`)),
    paid_tickets_total: Number(sql('orders', "SELECT coalesce(sum(quantity),0) FROM orders WHERE status='PAID'")),
    pool: sql('inventory', "SELECT 'total='||total||' available='||available||' sold='||sold FROM ticket_pools"),
    holds: sql('inventory', "SELECT coalesce(string_agg(status||'='||n, ' '),'none') FROM (SELECT status, count(*) n FROM holds GROUP BY status) x"),
    alerts: [...seen.keys()],
  };
  console.log(JSON.stringify(out, null, 2));
})().catch((e) => { console.error(e); process.exit(1); });
