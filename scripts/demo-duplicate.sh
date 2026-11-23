#!/usr/bin/env bash
# DEMO 1 — same message twice → one effect.
# Buys 1 ticket, then re-publishes that exact order.paid message (same message_id) TWICE more.
# Expected: tickets "sold" grows by 1 only; the worker logs "duplicate skipped".
set -euo pipefail
cd "$(dirname "$0")/.."

sold() { docker compose exec -T postgres psql -U postgres -d inventory -tAc "SELECT sold FROM ticket_pools WHERE event_id='concert-2026'"; }

echo "== sold before: $(sold)"
node scripts/buy.js 1 1
sleep 3
echo "== sold after 1 purchase: $(sold)"

row=$(docker compose exec -T postgres psql -U postgres -d orders -tAc \
  "SELECT message_id || '|' || payload::text FROM outbox ORDER BY id DESC LIMIT 1")
msg_id="${row%%|*}"; payload="${row#*|}"
echo "== re-publishing message_id=$msg_id two more times"
for _ in 1 2; do
  docker compose exec -T redis redis-cli XADD events:orders '*' message_id "$msg_id" type order.paid payload "$payload" >/dev/null
done
sleep 3
echo "== sold after 2 duplicates: $(sold)   (must be unchanged)"
echo "== processed_events rows for this message: $(docker compose exec -T postgres psql -U postgres -d inventory -tAc \
  "SELECT count(*) FROM processed_events WHERE message_id='$msg_id'")"
echo "== worker log:"
docker compose logs --no-log-prefix inventory-worker | grep "$msg_id" | tail -3
