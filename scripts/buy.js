#!/usr/bin/env node
'use strict';
// Simulates N buyers end to end: join queue → wait until ADMITTED → POST /orders.
// Usage: node scripts/buy.js [N=1] [quantity=1]
const crypto = require('node:crypto');

const N = Number(process.argv[2]) || 1;
const QTY = Number(process.argv[3]) || 1;
const QUEUE = process.env.QUEUE_URL || 'http://localhost:8081';
const ORDER = process.env.ORDER_URL || 'http://localhost:8083';
const EVENT_ID = 'concert-2026';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function buyer(i) {
  const join = await fetch(`${QUEUE}/queue/join`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ eventId: EVENT_ID }),
  }).then((r) => r.json());
  if (!join.token) return { i, result: 'join failed', detail: join };

  for (let tries = 0; tries < 30; tries++) {
    const s = await fetch(`${QUEUE}/queue/status/${join.token}`).then((r) => r.json());
    if (s.status === 'ADMITTED') break;
    await sleep(1000);
  }

  const res = await fetch(`${ORDER}/orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID(), 'X-Queue-Token': join.token },
    body: JSON.stringify({ eventId: EVENT_ID, quantity: QTY, buyer: { email: `buyer${i}@example.com` }, payment: { outcome: 'approve' } }),
  });
  const body = await res.json();
  return { i, seq: join.seq, http: res.status, orderId: body.orderId, status: body.status || body.error?.code };
}

(async () => {
  const results = await Promise.all(Array.from({ length: N }, (_, i) => buyer(i + 1)));
  for (const r of results) console.log(JSON.stringify(r));
  const paid = results.filter((r) => r.status === 'PAID').length;
  console.log(`\n${paid}/${N} orders PAID (${paid * QTY} tickets)`);
})().catch((e) => { console.error(e.message); process.exit(1); });
