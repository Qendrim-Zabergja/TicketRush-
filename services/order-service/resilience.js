'use strict';
// Resilience building blocks (same file in every service, like http.js). No I/O → unit-tested in tests/resilience.
//   backoffDelay  exponential backoff with jitter
//   retry         bounded retries + overall deadline; only for idempotent calls
//   CircuitBreaker CLOSED → OPEN → HALF_OPEN → CLOSED, so a dead dependency fails fast instead of eating timeouts
//   redisOptions  Redis client that fails fast while disconnected and reconnects with backoff + jitter
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// "Equal jitter": half of the exponential step is fixed, half is random.
// attempt 0 → 25–50 ms, 1 → 50–100 ms, 2 → 100–200 ms … capped at maxMs.
// The random half spreads retries of many clients over time, so they don't all hit the recovering service at once.
function backoffDelay(attempt, { baseMs = 50, maxMs = 2000, random = Math.random } = {}) {
  const step = Math.min(maxMs, baseMs * 2 ** attempt);
  return Math.round(step / 2 + random() * (step / 2));
}

class DeadlineExceededError extends Error {
  constructor(message, cause) { super(message); this.name = 'DeadlineExceededError'; this.cause = cause; this.retryable = false; }
}

// Calls fn(attempt) up to 1 + retries times. Retries only errors where shouldRetry(err) is true,
// and never starts a wait that would cross deadlineMs (total time budget for the whole call).
async function retry(fn, { retries = 2, baseMs = 50, maxMs = 2000, deadlineMs = Infinity,
  shouldRetry = (e) => e.retryable !== false, onRetry = () => {}, random = Math.random, now = Date.now } = {}) {
  const start = now();
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (e) {
      if (attempt >= retries || !shouldRetry(e)) throw e;
      const delay = backoffDelay(attempt, { baseMs, maxMs, random });
      if (now() - start + delay >= deadlineMs) throw new DeadlineExceededError(`deadline ${deadlineMs} ms exceeded`, e);
      onRetry(e, attempt + 1, delay);
      await sleep(delay);
    }
  }
}

class CircuitOpenError extends Error {
  constructor(name, retryAfterMs) {
    super(`circuit '${name}' is open`);
    this.name = 'CircuitOpenError';
    this.retryable = false;          // retrying an open circuit is pointless: fail fast
    this.retryAfterMs = retryAfterMs;
  }
}

const STATE_VALUE = { CLOSED: 0, HALF_OPEN: 1, OPEN: 2 };

// CLOSED:    calls go through; `failureThreshold` failures in a row → OPEN.
// OPEN:      calls are rejected immediately (CircuitOpenError) for `openMs`.
// HALF_OPEN: after openMs, `halfOpenMax` trial call(s) go through. Success → CLOSED, failure → OPEN again.
// Only errors where isFailure(err) is true count (timeouts, network errors, 5xx) — a 409 SOLD_OUT is a healthy answer.
class CircuitBreaker {
  constructor(name, { failureThreshold = 5, openMs = 5000, halfOpenMax = 1, enabled = true,
    isFailure = (e) => e.retryable !== false, onStateChange = () => {}, now = Date.now } = {}) {
    Object.assign(this, { name, failureThreshold, openMs, halfOpenMax, enabled, isFailure, onStateChange, now });
    this.state = 'CLOSED';
    this.failures = 0;
    this.openedAt = 0;
    this.trials = 0;
  }

  _to(state) {
    if (this.state === state) return;
    const from = this.state;
    this.state = state;
    if (state === 'OPEN') this.openedAt = this.now();
    if (state !== 'HALF_OPEN') this.trials = 0;
    if (state === 'CLOSED') this.failures = 0;
    this.onStateChange(from, state, this);
  }

  // Would a call be allowed right now? (Lets a caller skip work that only makes sense if the call can happen.)
  canRequest() {
    if (!this.enabled || this.state === 'CLOSED') return true;
    if (this.state === 'OPEN') return this.now() - this.openedAt >= this.openMs;
    return this.trials < this.halfOpenMax;
  }

  retryAfterMs() {
    return this.state === 'OPEN' ? Math.max(0, this.openMs - (this.now() - this.openedAt)) : 0;
  }

  async exec(fn) {
    if (!this.enabled) return fn();
    if (this.state === 'OPEN') {
      if (this.now() - this.openedAt < this.openMs) throw new CircuitOpenError(this.name, this.retryAfterMs());
      this._to('HALF_OPEN');
    }
    if (this.state === 'HALF_OPEN') {
      if (this.trials >= this.halfOpenMax) throw new CircuitOpenError(this.name, this.openMs);
      this.trials++;
    }
    try {
      const out = await fn();
      if (this.state === 'HALF_OPEN') this._to('CLOSED');
      this.failures = 0;
      return out;
    } catch (e) {
      if (this.isFailure(e)) {
        this.failures++;
        if (this.state === 'HALF_OPEN' || this.failures >= this.failureThreshold) this._to('OPEN');
      } else if (this.state === 'HALF_OPEN') {
        this._to('CLOSED'); // the dependency answered (e.g. 4xx) → it is alive
      }
      throw e;
    }
  }
}

// Redis client options: no offline queue (a command during an outage fails at once instead of hanging the request),
// 2 s connect timeout, reconnect with exponential backoff + jitter (100 ms … 3 s).
function redisOptions(url) {
  return {
    url,
    disableOfflineQueue: true,
    socket: {
      connectTimeout: 2000,
      reconnectStrategy: (retries) => backoffDelay(retries, { baseMs: 100, maxMs: 3000 }),
    },
  };
}

module.exports = { backoffDelay, retry, CircuitBreaker, CircuitOpenError, DeadlineExceededError, STATE_VALUE, redisOptions, sleep };
