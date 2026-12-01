#!/usr/bin/env bash
# Measures a rolling update UNDER LOAD.
#  1) starts constant load against the service (through its NodePort → Service → all ready pods)
#  2) after a few seconds changes an env var (APP_VERSION) → Kubernetes rolls out new pods
#  3) waits for the rollout and the load, then prints: total requests, 5xx, network errors, versions seen
# Usage: bash scripts/rolling-update-test.sh [deployment=inventory-service] [seconds=60] [concurrency=10]
set -euo pipefail
export MSYS_NO_PATHCONV=1   # Git Bash: don't rewrite "/events/..." into a Windows path
cd "$(dirname "$0")/.."
NS=ticketrush
DEP="${1:-inventory-service}"
SECS="${2:-60}"
CONC="${3:-10}"
case "$DEP" in
  queue-service)     URL=http://localhost:30081; PATHQ=/health ;;
  inventory-service) URL=http://localhost:30082; PATHQ=/events/concert-2026/availability ;;
  order-service)     URL=http://localhost:30083; PATHQ=/health ;;
  *) echo "unknown deployment $DEP"; exit 1 ;;
esac
NEW="v$(date +%H%M%S)"
OUT="$(mktemp)"

echo "== pods before:"; kubectl get pods -n "$NS" -l app="$DEP"
echo "== load: $CONC parallel clients for ${SECS}s → $URL$PATHQ"
node scripts/load.js "$URL" "$SECS" "$CONC" "$PATHQ" > "$OUT" &
LOAD_PID=$!

sleep 8
echo "== $(date +%T) rolling update: APP_VERSION=$NEW"
kubectl set env -n "$NS" "deployment/$DEP" APP_VERSION="$NEW"
kubectl rollout status -n "$NS" "deployment/$DEP" --timeout=180s
echo "== $(date +%T) rollout finished; waiting for the load to end"

wait "$LOAD_PID"
echo "== pods after:"; kubectl get pods -n "$NS" -l app="$DEP"
echo "== result:"; cat "$OUT"
