#!/usr/bin/env node
'use strict';
// Constant HTTP load for measuring a rolling update. Counts every response by status code,
// network errors (connection refused/reset/timeout) and which APP_VERSION answered when.
// Usage: node scripts/load.js <baseUrl> <seconds> [concurrency=10] [path=/events/concert-2026/availability]
const BASE = process.argv[2] || 'http://localhost:30082';
const SECONDS = Number(process.argv[3]) || 60;
const CONC = Number(process.argv[4]) || 10;
const PATH = process.argv[5] || '/events/concert-2026/availability';

const t0 = Date.now();
const end = t0 + SECONDS * 1000;
const status = {};
const versions = {}; // version → { first, last, count } in seconds since start
let total = 0, netErrors = 0;
const lat = [];
const netErrorKinds = {};

async function one(url, isVersionProbe) {
  const s = Date.now();
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    const body = await res.json().catch(() => ({}));
    total++;
    status[res.status] = (status[res.status] || 0) + 1;
    lat.push(Date.now() - s);
    if (isVersionProbe && body.version) {
      const t = +((Date.now() - t0) / 1000).toFixed(1);
      const v = (versions[body.version] ||= { first: t, last: t, count: 0 });
      v.last = t; v.count++;
    }
  } catch (e) {
    total++; netErrors++;
    const kind = e.cause?.code || e.name;
    netErrorKinds[kind] = (netErrorKinds[kind] || 0) + 1;
  }
}

async function worker() {
  let i = 0;
  while (Date.now() < end) {
    await one(BASE + PATH, false);
    if (++i % 5 === 0) await one(BASE + '/health', true);
  }
}

(async () => {
  await Promise.all(Array.from({ length: CONC }, worker));
  lat.sort((a, b) => a - b);
  const pct = (p) => lat[Math.min(lat.length - 1, Math.floor(lat.length * p))] || 0;
  const fivexx = Object.entries(status).filter(([c]) => c >= 500).reduce((n, [, v]) => n + v, 0);
  const secs = (Date.now() - t0) / 1000;
  const summary = {
    url: BASE + PATH, seconds: +secs.toFixed(1), concurrency: CONC,
    totalRequests: total, rps: Math.round(total / secs),
    status, http5xx: fivexx, networkErrors: netErrors, netErrorKinds,
    errorRate: +((fivexx + netErrors) / Math.max(total, 1) * 100).toFixed(3) + '%',
    latencyMs: { p50: pct(0.5), p95: pct(0.95), p99: pct(0.99), max: lat.at(-1) || 0 },
    versionsSeen: versions,
  };
  console.log(JSON.stringify(summary, null, 2));
})();
