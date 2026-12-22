'use strict';
// Unit tests for services/*/resilience.js (pure logic, no Docker): backoff + jitter, retry, circuit breaker.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const R = require('../../services/order-service/resilience');

test('resilience.js is the same file in every service', () => {
  const read = (s) => fs.readFileSync(path.join(__dirname, '../../services', s, 'resilience.js'), 'utf8');
  assert.equal(read('queue-service'), read('order-service'));
  assert.equal(read('inventory-service'), read('order-service'));
});

test('backoffDelay grows exponentially and the jitter stays inside [step/2, step]', () => {
  for (let attempt = 0; attempt < 5; attempt++) {
    const step = 50 * 2 ** attempt;
    assert.equal(R.backoffDelay(attempt, { baseMs: 50, random: () => 0 }), step / 2);
    assert.equal(R.backoffDelay(attempt, { baseMs: 50, random: () => 1 }), step);
  }
  assert.equal(R.backoffDelay(20, { baseMs: 50, maxMs: 400, random: () => 1 }), 400, 'capped at maxMs');
  const many = new Set(Array.from({ length: 50 }, () => R.backoffDelay(3, { baseMs: 50 })));
  assert.ok(many.size > 10, 'jitter: retries of many clients are spread out, not synchronized');
});

test('retry: retries retryable errors, then succeeds', async () => {
  let calls = 0;
  const out = await R.retry(async () => { calls++; if (calls < 3) throw Object.assign(new Error('503'), { retryable: true }); return 'ok'; },
    { retries: 2, baseMs: 1 });
  assert.equal(out, 'ok');
  assert.equal(calls, 3);
});

test('retry: gives up after `retries` and never retries non-retryable errors', async () => {
  let calls = 0;
  await assert.rejects(R.retry(async () => { calls++; throw new Error('down'); }, { retries: 2, baseMs: 1 }), /down/);
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(R.retry(async () => { calls++; throw Object.assign(new Error('400'), { retryable: false }); }, { retries: 5, baseMs: 1 }));
  assert.equal(calls, 1);
});

test('retry: respects the overall deadline', async () => {
  let t = 0;
  const now = () => t;
  await assert.rejects(R.retry(async () => { t += 400; throw new Error('timeout'); }, { retries: 5, baseMs: 200, deadlineMs: 1000, now, random: () => 1 }),
    (e) => e instanceof R.DeadlineExceededError);
});

test('circuit breaker: CLOSED → OPEN after N failures, fails fast, HALF_OPEN trial closes it', async () => {
  let t = 0;
  const changes = [];
  const cb = new R.CircuitBreaker('inventory', { failureThreshold: 3, openMs: 5000, now: () => t,
    onStateChange: (from, to) => changes.push(`${from}->${to}`) });
  const fail = () => cb.exec(async () => { throw Object.assign(new Error('timeout'), { retryable: true }); });

  for (let i = 0; i < 3; i++) await assert.rejects(fail(), /timeout/);
  assert.equal(cb.state, 'OPEN');

  let called = false;
  await assert.rejects(cb.exec(async () => { called = true; }), (e) => e instanceof R.CircuitOpenError);
  assert.equal(called, false, 'open circuit does not call the dependency');
  assert.equal(cb.canRequest(), false);

  t = 5001; // openMs passed → one trial call
  assert.equal(cb.canRequest(), true);
  assert.equal(await cb.exec(async () => 'ok'), 'ok');
  assert.equal(cb.state, 'CLOSED');
  assert.deepEqual(changes, ['CLOSED->OPEN', 'OPEN->HALF_OPEN', 'HALF_OPEN->CLOSED']);
});

test('circuit breaker: failed trial re-opens; 4xx answers do not count as failures', async () => {
  let t = 0;
  const cb = new R.CircuitBreaker('x', { failureThreshold: 2, openMs: 1000, now: () => t });
  const err = () => Object.assign(new Error('503'), { retryable: true });
  await assert.rejects(cb.exec(async () => { throw err(); }));
  await assert.rejects(cb.exec(async () => { throw err(); }));
  t = 1001;
  await assert.rejects(cb.exec(async () => { throw err(); }));
  assert.equal(cb.state, 'OPEN', 'trial failed → open again');

  const cb2 = new R.CircuitBreaker('y', { failureThreshold: 2 });
  for (let i = 0; i < 5; i++) await assert.rejects(cb2.exec(async () => { throw Object.assign(new Error('409'), { retryable: false }); }));
  assert.equal(cb2.state, 'CLOSED');
});

test('retry around breaker stops at once when the circuit opens', async () => {
  const cb = new R.CircuitBreaker('z', { failureThreshold: 2, openMs: 60000 });
  let attempts = 0;
  await assert.rejects(R.retry(() => cb.exec(async () => { attempts++; throw Object.assign(new Error('timeout'), { retryable: true }); }),
    { retries: 5, baseMs: 1 }), (e) => e instanceof R.CircuitOpenError);
  assert.equal(attempts, 2, 'only 2 real calls, then short-circuit instead of 4 more timeouts');
});
