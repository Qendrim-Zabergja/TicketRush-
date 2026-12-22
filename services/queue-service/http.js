'use strict';
// Tiny HTTP router on node:http (same file in every service — no framework needed).
// F5: every request gets a request id (X-Request-Id, passed on to other services) and every log line carries
// request_id + trace_id/span_id (OpenTelemetry). RED metrics for Prometheus at GET /metrics.
const http = require('node:http');
const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const { trace } = require('@opentelemetry/api');
const promClient = require('prom-client');

promClient.collectDefaultMetrics(); // CPU, memory, event-loop lag, GC …
const httpRequests = new promClient.Counter({
  name: 'http_requests_total', help: 'HTTP requests handled (R and E of RED)', labelNames: ['method', 'route', 'status'],
});
// Buckets include the SLO limits (0.2 s join, 0.8 s order) so p95 vs SLO is exact at the boundary.
const httpDuration = new promClient.Histogram({
  name: 'http_request_duration_seconds', help: 'HTTP request duration (D of RED)', labelNames: ['method', 'route', 'status'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.2, 0.3, 0.5, 0.8, 1, 2, 5],
});

// Request context for logs: set once per request (or per consumed event), read by log() anywhere below it.
const ctx = new AsyncLocalStorage();
const currentRequestId = () => ctx.getStore()?.requestId;
const withLogContext = (store, fn) => ctx.run(store, fn);
// Lines written outside a request/event (startup, relay, admitter) share one id per process → no line without an id.
const PROCESS_ID = `proc-${crypto.randomUUID().slice(0, 8)}`;

// Errors from a dependency that is down/unreachable → 503 (retryable), not 500 (bug).
const UNAVAILABLE_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', '57P01', '57P03']);
const isUnavailable = (e) => UNAVAILABLE_CODES.has(e.code)
  || /ClientClosedError|ClientOfflineError|ConnectionTimeoutError|SocketClosedUnexpectedlyError|TimeoutError/.test(e.name || '')
  || /client is (closed|offline)|Connection terminated|timeout|connect ECONNREFUSED/i.test(e.message || '');

class HttpError extends Error {
  constructor(status, code, message, headers = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

function log(service, fields) {
  const store = ctx.getStore();
  const sc = trace.getActiveSpan()?.spanContext() || store?.spanContext;
  console.log(JSON.stringify({
    time: new Date().toISOString(), service,
    request_id: store?.requestId || PROCESS_ID,
    ...(sc ? { trace_id: sc.traceId, span_id: sc.spanId } : {}),
    ...fields,
  }));
}

// Retries a startup step (DB/Redis not up yet in Kubernetes) instead of crashing.
// (Startup only, fixed delay is fine here; calls between services use resilience.js retry with backoff + jitter.)
async function withRetry(label, fn, { attempts = 60, delayMs = 2000, service = 'app' } = {}) {
  for (let i = 1; ; i++) {
    try { return await fn(); } catch (e) {
      if (i >= attempts) throw e;
      log(service, { level: 'warn', msg: `${label} failed (${e.message}), retry ${i}/${attempts}` });
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

// ready(): async check of this service's dependencies. Used by Kubernetes readinessProbe (/ready).
// /health = liveness ("the process is alive"), /ready = readiness ("I can serve traffic now").
function createApp(service, { ready = async () => {} } = {}) {
  const routes = [];
  const startedAt = Date.now();
  let shuttingDown = false;

  function route(method, pattern, handler) {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/\{(\w+)\}/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    routes.push({ method, pattern, re, keys, handler });
  }

  // Prometheus scrape endpoint (text format, not JSON).
  route('GET', '/metrics', async () => ({
    status: 200, raw: await promClient.register.metrics(), headers: { 'Content-Type': promClient.register.contentType },
  }));

  route('GET', '/health', async () => ({
    status: 200,
    body: { status: 'ok', service, version: process.env.APP_VERSION || 'dev', uptimeSeconds: Math.round((Date.now() - startedAt) / 1000) },
  }));

  route('GET', '/ready', async () => {
    if (shuttingDown) throw new HttpError(503, 'SHUTTING_DOWN', 'Draining before shutdown');
    // Demo switch: a pod that is alive (/health 200) but must not receive traffic (/ready 503).
    if (process.env.FORCE_NOT_READY === 'true') throw new HttpError(503, 'NOT_READY', 'FORCE_NOT_READY=true');
    try {
      await Promise.race([ready(), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 1000))]);
    } catch (e) {
      throw new HttpError(503, 'NOT_READY', `dependency not ready: ${e.message}`);
    }
    return { status: 200, body: { status: 'ready', service } };
  });

  async function readJson(req) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    if (!chunks.length) return {};
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw new HttpError(400, 'INVALID_JSON', 'Request body is not valid JSON'); }
  }

  function send(res, status, body, headers = {}, raw) {
    // While draining, ask every client to drop its keep-alive connection → no request lands on a closing socket.
    const drain = shuttingDown ? { Connection: 'close' } : {};
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers, ...drain });
    res.end(raw !== undefined ? raw : body === undefined ? '' : JSON.stringify(body));
  }

  const server = http.createServer((req, res) => {
    // Correlation id: keep the caller's X-Request-Id (so one purchase has ONE id across services) or make one.
    const requestId = String(req.headers['x-request-id'] || crypto.randomUUID()).slice(0, 100);
    res.setHeader('X-Request-Id', requestId);
    const spanContext = trace.getActiveSpan()?.spanContext();
    if (spanContext) res.setHeader('X-Trace-Id', spanContext.traceId);
    return ctx.run({ requestId, spanContext }, () => handle(req, res));
  });

  async function handle(req, res) {
    const t0 = process.hrtime.bigint();
    let routeLabel = 'unmatched';
    res.on('finish', () => {
      const seconds = Number(process.hrtime.bigint() - t0) / 1e9;
      const labels = { method: req.method, route: routeLabel, status: String(res.statusCode) };
      httpRequests.inc(labels);
      httpDuration.observe(labels, seconds);
      if (routeLabel === '/metrics' || routeLabel === '/health' || routeLabel === '/ready') return; // keep logs readable
      log(service, { method: req.method, path: req.url, route: routeLabel, status: res.statusCode, ms: +(seconds * 1000).toFixed(2) });
    });
    try {
      const url = new URL(req.url, 'http://localhost');
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = url.pathname.match(r.re);
        if (!m) continue;
        routeLabel = r.pattern; // pattern, not the raw URL → bounded number of metric series
        const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
        const body = req.method === 'GET' ? {} : await readJson(req);
        const out = await r.handler({ params, body, headers: req.headers, query: url.searchParams });
        return send(res, out.status || 200, out.body, out.headers, out.raw);
      }
      throw new HttpError(404, 'NOT_FOUND', `${req.method} ${url.pathname} not found`);
    } catch (err) {
      if (err instanceof HttpError) {
        return send(res, err.status, { error: { code: err.code, message: err.message } }, err.headers);
      }
      if (isUnavailable(err)) {
        log(service, { level: 'warn', msg: `dependency unavailable: ${err.message}` });
        return send(res, 503, { error: { code: 'DEPENDENCY_UNAVAILABLE', message: 'A dependency is unavailable; try again' } }, { 'Retry-After': '2' });
      }
      log(service, { level: 'error', msg: err.message, stack: err.stack });
      return send(res, 500, { error: { code: 'INTERNAL', message: 'Internal error' } });
    }
  }

  return {
    route,
    // Graceful shutdown (SIGTERM): 1) /ready → 503 and responses carry "Connection: close"
    // 2) after SHUTDOWN_DRAIN_MS stop accepting connections, let in-flight requests finish
    // 3) run cleanup (close Redis/Postgres) and exit 0.
    shutdown(server, cleanup = async () => {}) {
      if (shuttingDown) return;
      shuttingDown = true;
      const drainMs = Number(process.env.SHUTDOWN_DRAIN_MS ?? 3000);
      log(service, { msg: `SIGTERM: draining for ${drainMs} ms` });
      setTimeout(() => {
        server.close(async () => { await cleanup().catch(() => {}); process.exit(0); });
        server.closeIdleConnections?.();
      }, drainMs);
    },
    listen(port) {
      server.listen(port, () => log(service, { msg: `listening on :${port}` }));
      return server;
    },
  };
}

module.exports = { createApp, HttpError, log, withRetry, promClient, currentRequestId, withLogContext };
