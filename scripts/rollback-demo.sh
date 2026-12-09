#!/usr/bin/env bash
# Rollback demo on the local kind cluster (docs/rollback.md):
#   1) smoke test on the current (good) version            → OK
#   2) deploy a BAD version of order-service                → rollout succeeds (pods are Ready!)
#      (bad config: INVENTORY_URL points to a service that doesn't exist; /ready doesn't check it)
#   3) smoke test                                           → FAILS (POST /orders → 503)
#   4) kubectl rollout undo deployment/order-service        → previous ReplicaSet comes back
#   5) smoke test                                           → OK again
# Usage: bash scripts/rollback-demo.sh
set -uo pipefail
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/.."
NS=ticketrush
DEP=order-service
BAD="bad-$(date +%H%M%S)"
step() { echo; echo "================ $(date +%T) $*"; }

step "1/5 smoke on the current version"
kubectl rollout history -n "$NS" "deployment/$DEP" | tail -n 3
bash scripts/smoke.sh || { echo "current version is already broken; fix it first"; exit 1; }

step "2/5 deploy BAD version $BAD (wrong INVENTORY_URL)"
kubectl set env -n "$NS" "deployment/$DEP" APP_VERSION="$BAD" INVENTORY_URL=http://inventory-service-v2:8082
kubectl annotate -n "$NS" "deployment/$DEP" kubernetes.io/change-cause="$BAD: INVENTORY_URL=inventory-service-v2 (bad config)" --overwrite >/dev/null
kubectl rollout status -n "$NS" "deployment/$DEP" --timeout=180s
kubectl get pods -n "$NS" -l app="$DEP"

step "3/5 smoke on the BAD version (expected to FAIL)"
if bash scripts/smoke.sh; then echo "!! smoke passed on the bad version — demo did not break anything"; exit 1; fi
echo ">> smoke failed as expected: this version must be rolled back"

step "4/5 ROLLBACK: kubectl rollout undo deployment/$DEP"
kubectl rollout history -n "$NS" "deployment/$DEP" | tail -n 3
T0=$(date +%s)
kubectl rollout undo -n "$NS" "deployment/$DEP"
kubectl rollout status -n "$NS" "deployment/$DEP" --timeout=180s
echo ">> rollback finished in $(( $(date +%s) - T0 ))s"
kubectl get pods -n "$NS" -l app="$DEP"

step "5/5 smoke after rollback"
bash scripts/smoke.sh
