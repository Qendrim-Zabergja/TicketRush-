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

function createApp(service) {
  const routes = [];
  const startedAt = Date.now();

  function route(method, pattern, handler) {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/\{(\w+)\}/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    routes.push({ method, re, keys, handler });
  }

  route('GET', '/health', async () => ({
    status: 200,
    body: { status: 'ok', service, uptimeSeconds: Math.round((Date.now() - startedAt) / 1000) },
  }));

  async function readJson(req) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    if (!chunks.length) return {};
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw new HttpError(400, 'INVALID_JSON', 'Request body is not valid JSON'); }
  }

  function send(res, status, body, headers = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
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
    listen(port) {
      server.listen(port, () => log(service, { msg: `listening on :${port}` }));
      return server;
    },
  };
}

module.exports = { createApp, HttpError, log };
