#!/usr/bin/env bash
# Creates (or reuses) a local kind cluster, builds + loads the images and deploys TicketRush.
# Usage: bash scripts/deploy-kind.sh          (idempotent: safe to run again)
#        TAG=0.3.0 bash scripts/deploy-kind.sh
#        bash scripts/deploy-kind.sh --delete  (removes the cluster)
set -euo pipefail
cd "$(dirname "$0")/.."

CLUSTER=ticketrush
NS=ticketrush
TAG="${TAG:-0.3.0}"
SERVICES=(queue-service inventory-service order-service)
INFRA_IMAGES=(redis:7.4.1-alpine postgres:16.6-alpine)

need() { command -v "$1" >/dev/null 2>&1 || { echo "✗ '$1' is not installed ($2)"; exit 1; }; }
need docker  "Docker Desktop"
need kind    "winget install -e --id Kubernetes.kind"
need kubectl "comes with Docker Desktop"

if [ "${1:-}" = "--delete" ]; then kind delete cluster --name "$CLUSTER"; exit 0; fi

echo "== 1/5 cluster"
if kind get clusters 2>/dev/null | grep -qx "$CLUSTER"; then
  echo "cluster '$CLUSTER' exists"
else
  kind create cluster --config scripts/kind-config.yaml --wait 120s
fi
kubectl config use-context "kind-$CLUSTER" >/dev/null

echo "== 2/5 build images (tag $TAG)"
for s in "${SERVICES[@]}"; do
  docker build -q -t "ticketrush/$s:$TAG" "services/$s" >/dev/null && echo "built ticketrush/$s:$TAG"
done

echo "== 3/5 load images into the kind node (no registry needed)"
for img in "${INFRA_IMAGES[@]}"; do docker image inspect "$img" >/dev/null 2>&1 || docker pull -q "$img"; done
for img in "${SERVICES[@]/#/ticketrush/}"; do kind load docker-image "$img:$TAG" --name "$CLUSTER" >/dev/null && echo "loaded $img:$TAG"; done
for img in "${INFRA_IMAGES[@]}"; do kind load docker-image "$img" --name "$CLUSTER" >/dev/null && echo "loaded $img"; done

echo "== 4/5 apply manifests to namespace '$NS'"
kubectl create namespace "$NS" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
kubectl apply -n "$NS" -R -f k8s/
kubectl apply -n "$NS" -f scripts/kind-nodeports.yaml

echo "== 5/5 wait for rollout"
for d in redis postgres "${SERVICES[@]}" inventory-worker; do
  kubectl rollout status -n "$NS" "deployment/$d" --timeout=180s
done

kubectl get pods -n "$NS" -o wide
echo
echo "✓ TicketRush is running in kind:"
echo "  queue     http://localhost:30081/health"
echo "  inventory http://localhost:30082/health"
echo "  order     http://localhost:30083/health"
echo "  buy:      QUEUE_URL=http://localhost:30081 ORDER_URL=http://localhost:30083 node scripts/buy.js 3"
