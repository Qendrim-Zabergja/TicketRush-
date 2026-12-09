#!/usr/bin/env bash
# Smoke test after a deploy: checks ONE full path through the whole system.
#   1) /health and /ready on all 3 services
#   2) buyer joins the queue (queue-service) and waits until ADMITTED
#   3) POST /orders (order-service → queue verify → inventory hold → payment → outbox)  → 201 PAID
#   4) GET /orders/{id}                                                              → 200 PAID
#   5) async: order.paid reaches inventory-worker via Redis Streams → "sold" goes up by 1
# Exit code 0 = everything OK; anything else = the deploy is broken (CI stops, see docs/rollback.md).
# Usage: bash scripts/smoke.sh            (defaults: kind NodePorts on localhost:30081-30083)
#        QUEUE_URL=http://localhost:8081 INVENTORY_URL=http://localhost:8082 ORDER_URL=http://localhost:8083 bash scripts/smoke.sh
set -uo pipefail
export MSYS_NO_PATHCONV=1

QUEUE_URL="${QUEUE_URL:-http://localhost:30081}"
INVENTORY_URL="${INVENTORY_URL:-http://localhost:30082}"
ORDER_URL="${ORDER_URL:-http://localhost:30083}"
EVENT_ID="${EVENT_ID:-concert-2026}"
WAIT_S="${SMOKE_WAIT_S:-30}"

START=$(date +%s)
pass() { echo "  ✓ $*"; }
fail() { echo "  ✗ $*"; echo "SMOKE FAILED after $(( $(date +%s) - START ))s"; exit 1; }
# json FIELD  (reads JSON from stdin; nested fields with dots, e.g. error.code)
json() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{let v;try{v=JSON.parse(s)}catch{v=undefined}
  for(const k of process.argv[1].split("."))v=v==null?undefined:v[k];process.stdout.write(v==null?"":String(v))})' "$1"; }
# call METHOD URL BODY [extra curl args...] → sets $CODE and $BODY  (BODY "" = none)
call() {
  local m=$1 u=$2 b=$3; shift 3
  local out; out=$(curl -sS -m 5 -X "$m" -H 'Content-Type: application/json' ${b:+--data "$b"} "$@" -w $'\n%{http_code}' "$u" 2>&1) || { CODE=000; BODY="$out"; return; }
  CODE=${out##*$'\n'}; BODY=${out%$'\n'*}
}

echo "== smoke: queue=$QUEUE_URL inventory=$INVENTORY_URL order=$ORDER_URL"

echo "-- 1) health + readiness"
for u in "$QUEUE_URL" "$INVENTORY_URL" "$ORDER_URL"; do
  call GET "$u/health" ""; [ "$CODE" = 200 ] || fail "$u/health → $CODE $BODY"
  svc=$(echo "$BODY" | json service); ver=$(echo "$BODY" | json version)
  call GET "$u/ready" "";  [ "$CODE" = 200 ] || fail "$u/ready → $CODE $BODY"
  pass "$svc ($ver): /health 200, /ready 200"
done

call GET "$INVENTORY_URL/events/$EVENT_ID/availability" ""
[ "$CODE" = 200 ] || fail "availability → $CODE $BODY"
SOLD0=$(echo "$BODY" | json sold); AVAIL0=$(echo "$BODY" | json available)
pass "availability: available=$AVAIL0 sold=$SOLD0"
[ "${AVAIL0:-0}" -ge 1 ] || fail "no tickets left to test with (available=$AVAIL0)"

echo "-- 2) join queue"
call POST "$QUEUE_URL/queue/join" "{\"eventId\":\"$EVENT_ID\"}"
TOKEN=$(echo "$BODY" | json token); SEQ=$(echo "$BODY" | json seq)
{ [ "$CODE" = 200 ] || [ "$CODE" = 201 ] || [ "$CODE" = 202 ]; } && [ -n "$TOKEN" ] || fail "POST /queue/join → $CODE $BODY"
pass "joined, seq=$SEQ"
STATUS=""
for _ in $(seq 1 "$WAIT_S"); do
  call GET "$QUEUE_URL/queue/status/$TOKEN" ""; STATUS=$(echo "$BODY" | json status)
  [ "$STATUS" = ADMITTED ] && break; sleep 1
done
[ "$STATUS" = ADMITTED ] || fail "not ADMITTED after ${WAIT_S}s (status=$STATUS)"
pass "ADMITTED"

echo "-- 3) create order (sync: queue verify + inventory hold + payment + outbox)"
IDEM="smoke-$(date +%s)-$RANDOM"
call POST "$ORDER_URL/orders" \
  "{\"eventId\":\"$EVENT_ID\",\"quantity\":1,\"buyer\":{\"email\":\"smoke@example.com\"},\"payment\":{\"outcome\":\"approve\"}}" \
  -H "Idempotency-Key: $IDEM" -H "X-Queue-Token: $TOKEN"
ORDER_ID=$(echo "$BODY" | json orderId); OSTATUS=$(echo "$BODY" | json status)
[ "$CODE" = 201 ] && [ "$OSTATUS" = PAID ] || fail "POST /orders → $CODE $BODY"
pass "order $ORDER_ID → 201 PAID"

echo "-- 4) read order back"
call GET "$ORDER_URL/orders/$ORDER_ID" ""
[ "$CODE" = 200 ] && [ "$(echo "$BODY" | json status)" = PAID ] || fail "GET /orders/$ORDER_ID → $CODE $BODY"
pass "GET /orders/{id} → 200 PAID"

echo "-- 5) async: order.paid → Redis Streams → inventory-worker → sold +1"
SOLD=$SOLD0
for _ in $(seq 1 "$WAIT_S"); do
  call GET "$INVENTORY_URL/events/$EVENT_ID/availability" ""; SOLD=$(echo "$BODY" | json sold)
  [ "${SOLD:-0}" -gt "$SOLD0" ] && break; sleep 1
done
[ "${SOLD:-0}" -gt "$SOLD0" ] || fail "sold did not increase within ${WAIT_S}s (still $SOLD) — worker/outbox broken?"
pass "sold $SOLD0 → $SOLD"

echo "SMOKE OK in $(( $(date +%s) - START ))s"
