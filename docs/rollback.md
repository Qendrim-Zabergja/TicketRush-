# Kthimi mbrapsht (rollback) — TicketRush (F4)

**Qëllimi:** kur një version i keq kalon deri në klaster, ta kthejmë versionin e mirë **brenda sekondave**,
pa ndërtuar asgjë nga e para.

## Kur bëjmë rollback
- `scripts/smoke.sh` dështon pas një deploy-i (në CI ose lokalisht);
- rriten 5xx / koha e përgjigjes pas një versioni të ri;
- një version nuk bëhet kurrë Ready → këtu **s'duhet** rollback: Kubernetes e ndal vetë rollout-in
  (`maxUnavailable: 0`, F3) dhe trafiku mbetet te pod-at e vjetër.

Rasti më i rrezikshëm është i treti i kundërt: versioni **bëhet Ready, por është i prishur**.
Readiness s'e kap, prandaj kemi smoke test-in dhe rollback-un.

## Komandat
**1) Rollback i shpejtë: kthimi te ReplicaSet-i i mëparshëm** (i njëjti imazh dhe konfigurim si më parë)
```bash
kubectl rollout history -n ticketrush deployment/order-service
kubectl rollout undo    -n ticketrush deployment/order-service            # te versioni i mëparshëm
kubectl rollout undo    -n ticketrush deployment/order-service --to-revision=3
kubectl rollout status  -n ticketrush deployment/order-service
```

**2) Rollback te një imazh i caktuar në ghcr.io** (çdo commit ka imazhin e vet me tag = SHA i commit-it)
```bash
kubectl set image -n ticketrush deployment/order-service \
  order-service=ghcr.io/qendrim-zabergja/ticketrush-order-service:<SHA-i-mirë>
```
Kjo funksionon edhe kur historia e rollout-it s'e ka më versionin e mirë (`revisionHistoryLimit`).

**3) Rollback në Git** (që `main` të mos e rideploy-ojë versionin e keq): `git revert <commit-i-keq>` + push →
pipeline-i teston, ndërton dhe vendos versionin e korrigjuar.

## E provuar — 09.12.2026 (klasteri kind lokal)
Skripti: `bash scripts/rollback-demo.sh`. Versioni i keq: `order-service` me `INVENTORY_URL` të gabuar
(gabim konfigurimi, si një typo në një deploy real). Pod-at e tij janë **Ready** (`/ready` kontrollon vetëm
Postgres dhe Redis), por asnjë blerës s'mund të blejë.

```text
================ 15:03:46 2/5 deploy BAD version bad-150343 (wrong INVENTORY_URL)
deployment "order-service" successfully rolled out
order-service-bb9c89f96-jd5wt    1/1     Running       0              7s
order-service-bb9c89f96-mzj5q    1/1     Running       0              13s

================ 15:03:59 3/5 smoke on the BAD version (expected to FAIL)
  ✓ order-service (bad-150343): /health 200, /ready 200
  ✓ joined, seq=6
  ✓ ADMITTED
  ✗ POST /orders → 503 {"error":{"code":"INVENTORY_UNAVAILABLE","message":"Inventory did not answer (timeout); try again"}}
SMOKE FAILED after 3s

================ 15:04:02 4/5 ROLLBACK: kubectl rollout undo deployment/order-service
3         <none>
4         bad-150343: INVENTORY_URL=inventory-service-v2 (bad config)
deployment.apps/order-service rolled back
deployment "order-service" successfully rolled out
>> rollback finished in 12s
order-service-69b79f4789-7s2d6   1/1     Running       0          12s
order-service-69b79f4789-rwb6x   1/1     Running       0          7s

================ 15:04:15 5/5 smoke after rollback
  ✓ order-service (v1): /health 200, /ready 200
  ✓ order c0de637d-481b-40a6-8c59-1d2a7b3917ef → 201 PAID
  ✓ sold 5 → 6
SMOKE OK in 3s
```

| | Vlera |
|---|---|
| Koha nga `rollout undo` deri te 2 pod-a të mirë Ready | **12 s** |
| ReplicaSet-i pas rollback-ut | `69b79f4789`, **i njëjti** si para versionit të keq |
| Smoke para / me versionin e keq / pas rollback-ut | ✓ / ✗ (503) / ✓ |

Rollback-u kalon nëpër të njëjtin rolling update si çdo deploy (F3): `maxUnavailable: 0`, preStop, drain,
pra edhe kthimi mbrapsht bëhet pa ndërprerje.

## Çfarë s'mbulon rollback-u
- **Migrimet e databazës** nuk kthehen me `rollout undo`. Prandaj migrimet tona janë vetëm shtuese
  (`CREATE TABLE IF NOT EXISTS`, kolona të reja me default): versioni i vjetër punon me skemën e re.
- **Ngjarjet e dërguara** (`order.paid`) nuk kthehen; konsumatori idempotent (F2) i trajton sigurt.
