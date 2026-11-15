#!/usr/bin/env bash
# Checks GET /health on all 3 services. Retries for up to ~20 s while containers start.
set -u
HOST="${HOST:-localhost}"
fail=0
for svc in queue-service:8081 inventory-service:8082 order-service:8083; do
  name="${svc%%:*}"; port="${svc##*:}"
  body=""
  for _ in $(seq 1 20); do
    body=$(curl -fsS "http://$HOST:$port/health" 2>/dev/null) && break
    sleep 1
  done
  if [ -n "$body" ]; then
    echo "✓ $name :$port $body"
  else
    echo "✗ $name :$port nuk përgjigjet"; fail=1
  fi
done
exit $fail
