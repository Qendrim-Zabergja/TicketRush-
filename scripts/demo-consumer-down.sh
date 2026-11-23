#!/usr/bin/env bash
# DEMO 2 — consumer down → nothing lost.
# Stops inventory-worker, buys N tickets (orders are PAID, events wait in the stream),
# starts the worker again and shows that every event was applied.
set -euo pipefail
cd "$(dirname "$0")/.."
N="${1:-5}"

q() { docker compose exec -T postgres psql -U postgres -d "$1" -tAc "$2"; }
sold() { q inventory "SELECT sold FROM ticket_pools WHERE event_id='concert-2026'"; }
lag() { docker compose exec -T redis redis-cli XINFO GROUPS events:orders | awk 'f{print;exit} /^lag$/{f=1}'; }

echo "== stopping the consumer (inventory-worker)"
docker compose stop inventory-worker
before=$(sold); echo "== sold before: $before"

node scripts/buy.js "$N" 1
sleep 2
echo "== sold while consumer is down: $(sold)   (unchanged — nobody consumes)"
echo "== holds still HELD: $(q inventory "SELECT count(*) FROM holds WHERE status='HELD'")"
echo "== messages waiting in the stream for group 'inventory' (lag): $(lag)"

echo "== starting the consumer again"
docker compose start inventory-worker
sleep 6
after=$(sold)
echo "== sold after restart: $after   (expected $((before + N)))"
echo "== lag now: $(lag)"
