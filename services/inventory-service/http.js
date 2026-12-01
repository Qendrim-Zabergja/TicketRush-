'use strict';
// Tiny HTTP router on node:http (same file in every service — no framework needed).
const http = require('node:http');

class HttpError extends Error {
  constructor(status, code, message, headers = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

function log(service, fields) {
  console.log(JSON.stringify({ time: new Date().toISOString(), service, ...fields }));
}

// Retries a startup step (DB/Redis not up yet in Kubernetes) instead of crashing.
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
    routes.push({ method, re, keys, handler });
  }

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

  function send(res, status, body, headers = {}) {
    // While draining, ask every client to drop its keep-alive connection → no request lands on a closing socket.
    const drain = shuttingDown ? { Connection: 'close' } : {};
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers, ...drain });
    res.end(body === undefined ? '' : JSON.stringify(body));
  }

  const server = http.createServer(async (req, res) => {
    const t0 = process.hrtime.bigint();
    res.on('finish', () => log(service, {
      method: req.method, path: req.url, status: res.statusCode,
      ms: +(Number(process.hrtime.bigint() - t0) / 1e6).toFixed(2),
    }));
    try {
      const url = new URL(req.url, 'http://localhost');
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = url.pathname.match(r.re);
        if (!m) continue;
        const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
        const body = req.method === 'GET' ? {} : await readJson(req);
        const out = await r.handler({ params, body, headers: req.headers, query: url.searchParams });
        return send(res, out.status || 200, out.body, out.headers);
      }
      throw new HttpError(404, 'NOT_FOUND', `${req.method} ${url.pathname} not found`);
    } catch (err) {
      if (err instanceof HttpError) {
        return send(res, err.status, { error: { code: err.code, message: err.message } }, err.headers);
      }
      log(service, { level: 'error', msg: err.message, stack: err.stack });
      return send(res, 500, { error: { code: 'INTERNAL', message: 'Internal error' } });
    }
  });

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

module.exports = { createApp, HttpError, log, withRetry };
