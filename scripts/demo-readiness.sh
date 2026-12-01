#!/usr/bin/env bash
# DEMO — what the readinessProbe does when a pod is NOT ready.
# Rolls out a version whose /ready answers 503 (FORCE_NOT_READY=true) while /health stays 200.
# Expected: the new pod is Running but 0/1 READY, it gets no traffic, the rollout STOPS
# (maxUnavailable: 0) and the old pods keep serving → users see no errors. Then we roll back.
set -euo pipefail
cd "$(dirname "$0")/.."
NS=ticketrush
DEP="${1:-inventory-service}"

echo "== 1) deploy a version that is alive but NOT ready"
kubectl set env -n "$NS" "deployment/$DEP" FORCE_NOT_READY=true APP_VERSION=broken
sleep 15
kubectl get pods -n "$NS" -l app="$DEP"

echo; echo "== 2) why is the new pod not ready?"
NEWPOD=$(kubectl get pods -n "$NS" -l app="$DEP" --sort-by=.metadata.creationTimestamp -o name | tail -1)
kubectl describe -n "$NS" "$NEWPOD" | grep -E "Readiness probe failed|Ready:" | head -3

echo; echo "== 3) the Service only sends traffic to READY pods (endpoints):"
kubectl get endpoints -n "$NS" "$DEP"

echo; echo "== 4) users still get answers (10 requests):"
for _ in $(seq 1 10); do curl -s -o /dev/null -w "%{http_code} " "http://localhost:30082/events/concert-2026/availability"; done; echo

echo; echo "== 5) rollout is stuck on purpose (maxUnavailable: 0) → roll back"
kubectl rollout status -n "$NS" "deployment/$DEP" --timeout=5s || true
kubectl rollout undo -n "$NS" "deployment/$DEP"
kubectl rollout status -n "$NS" "deployment/$DEP" --timeout=120s
kubectl get pods -n "$NS" -l app="$DEP"
