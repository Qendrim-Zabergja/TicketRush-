'use strict';
// inventory-service — skeleton (F1). Contract: contracts/inventory-service.yaml
const http = require('node:http');

const SERVICE = 'inventory-service';
const PORT = Number(process.env.PORT) || 8082;
const startedAt = Date.now();

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

const server = http.createServer((req, res) => {
  const t0 = process.hrtime.bigint();
  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    console.log(JSON.stringify({ service: SERVICE, method: req.method, path: req.url, status: res.statusCode, ms: +ms.toFixed(2) }));
  });

  if (req.method === 'GET' && req.url === '/health') {
    return send(res, 200, { status: 'ok', service: SERVICE, uptimeSeconds: Math.round((Date.now() - startedAt) / 1000) });
  }
  return send(res, 404, { error: { code: 'NOT_FOUND', message: `${req.method} ${req.url} not implemented yet` } });
});

server.listen(PORT, () => console.log(JSON.stringify({ service: SERVICE, msg: `listening on :${PORT}` })));

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => server.close(() => process.exit(0)));
}
