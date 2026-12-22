# TicketRush — Biletat për koncert (flash sale)

[![CI](https://github.com/Qendrim-Zabergja/TicketRush-/actions/workflows/ci.yml/badge.svg)](https://github.com/Qendrim-Zabergja/TicketRush-/actions/workflows/ci.yml)

## Ideja
Shitje e shpejtë biletash për një koncert në qytet. Kur hapet shitja, të gjithë blerësit hyjnë
në një **radhë pritjeje virtuale**, pranohen me radhë (FIFO) dhe blejnë biletat nga një inventar
i kufizuar. Pagesa është e simuluar.

## Sfida kryesore
**5.000 blerës në 60 sekonda për 500 bileta**, me:
- **0 bileta të mbishitura** (asnjëherë më shumë se 500 porosi të paguara),
- **radhë të drejtë (FIFO)**: kush hyn i pari në radhë, pranohet i pari,
- **hyrje në radhë ≤ 200 ms (p95)** nën ngarkesë.

Shkallë: rate limiting në edge (NGINX) kur nis shitja + HPA në Kubernetes.
Edge: faqja e eventit shërbehet nga cache i NGINX para shërbimeve.

## Shërbimet
| Shërbimi | Porta | Përgjegjësia | Pronar i të dhënave |
|---|---|---|---|
| `queue-service` | 8081 | Radha e pritjes FIFO, pranimi i blerësve | Radha (Redis) |
| `inventory-service` | 8082 | Inventari i biletave, rezervimet (holds) | Biletat (Postgres `inventory`) |
| `order-service` | 8083 | Porositë + pagesa e simuluar | Porositë, pagesat (Postgres `orders`) |

Infrastruktura: `redis` (radha + broker Redis Streams), `postgres` (databazat `inventory` dhe `orders`),
`inventory-worker` (konsumuesi i ngjarjes `order.paid`). NGINX edge vjen në fazën tjetër.
Komunikimi (thirrjet sinkrone, ngjarjet, outbox): [docs/communication.md](docs/communication.md).

Detajet: [docs/architecture.md](docs/architecture.md) · SLO: [docs/slo.md](docs/slo.md) ·
Vendimet: [docs/adr/](docs/adr/) · Rreziqet: [docs/risks.md](docs/risks.md) · Kontratat: [contracts/](contracts/)

## Si niset (3 komanda)
```bash
docker compose up -d --build
node scripts/buy.js 3
docker compose down
```
`node scripts/buy.js 3` simulon 3 blerës: hyjnë në radhë → pranohen → blejnë.
Kontrolli i `/health`: `bash scripts/health.sh` · testet: `npm install && npm test`.

Pa Docker (Node ≥ 20, pas `npm ci` në çdo shërbim): `node services/queue-service/server.js` (dhe njësoj për dy të tjerat).

## Kubernetes (kind)
```bash
bash scripts/deploy-kind.sh                               # krijon klasterin, ndërton imazhet, vendos sistemin
kubectl get pods -n ticketrush
bash scripts/rolling-update-test.sh inventory-service 60 10   # rolling update nën ngarkesë
```
Shërbimet: `localhost:30081` (queue), `:30082` (inventory), `:30083` (order).
Rolling update i matur: [docs/rolling-update.md](docs/rolling-update.md) · fshirja: `bash scripts/deploy-kind.sh --delete`.

## CI/CD (GitHub Actions)
Çdo push kalon nëpër [`.github/workflows/ci.yml`](.github/workflows/ci.yml):

```
test  ──►  build + push (3 imazhe në ghcr.io, tag = SHA i commit-it)  ──►  deploy në kind brenda CI  ──►  smoke test
```
- **test**: `npm ci` (çdo lockfile), `node --check`, contract tests (`npm test`). Nëse dështon, **asgjë s'ndërtohet dhe s'vendoset**.
- **build**: `docker/build-push-action` → `ghcr.io/qendrim-zabergja/ticketrush-<shërbimi>:<sha>` (me `GITHUB_TOKEN`, pa fjalëkalime).
- **deploy**: `helm/kind-action` krijon klasterin me të njëjtin `scripts/kind-config.yaml`, tërheq imazhet nga ghcr.io,
  `kubectl apply` manifestet e `k8s/` me imazhin e këtij commit-i, pret rollout-in.
- **smoke**: [`scripts/smoke.sh`](scripts/smoke.sh) — /health + /ready, radha → ADMITTED → `POST /orders` 201 PAID →
  `order.paid` mbërrin te worker-i (`sold` +1). Lokalisht: `bash scripts/smoke.sh`.
- **Rollback**: [docs/rollback.md](docs/rollback.md) · demo: `bash scripts/rollback-demo.sh` · vendimi: [ADR-0007](docs/adr/0007-ci-cd-github-actions-ghcr-kind.md).

**Ekzekutim i suksesshëm i pipeline-it:** [CI run #1 — Success, 3m 59s](https://github.com/Qendrim-Zabergja/TicketRush-/actions/runs/48321611190)
(test 15 s → build + push 3 imazhe → deploy në kind + smoke 2m 48s) · të gjitha: [Actions → CI](https://github.com/Qendrim-Zabergja/TicketRush-/actions/workflows/ci.yml)

### Mbrojtja e `main`
Rregulli (ruleset "protect-main" te Settings → Rules → Rulesets, kur llogaria e lejon për repo private):
- asnjë push direkt në `main`: ndryshimet hyjnë vetëm me **pull request**;
- PR-ja bashkohet vetëm kur check-u **`test`** i CI-së është i gjelbër;
- s'lejohet `force push` dhe fshirja e `main`.

Nëse ruleset-i s'është i disponueshëm (repo private pa GitHub Pro), e zbatojmë të njëjtin rregull me disiplinë:
punojmë në degë `feat/*`, hapim PR drejt `main`, dhe bashkojmë vetëm pasi CI-ja të jetë ✓ (pipeline-i nis
edhe për `pull_request` drejt `main`).

## Rezilienca dhe observabiliteti (F5)
`docker compose up -d --build` nis edhe monitorimin:

| Çka | Ku | Çfarë sheh |
|---|---|---|
| Grafana | http://localhost:3000 | Dashboard **TicketRush — RED, resilience, alerts** (pa login, vetëm lokalisht) |
| Prometheus | http://localhost:9090/alerts | 8 alarme nga [docs/slo.md](docs/slo.md): `ServiceDown`, `CircuitBreakerOpen`, `HighErrorRate`… |
| Jaeger | http://localhost:16686 | Një blerje si një gjurmë: order → queue → inventory → worker |

- **Rezilienca:** timeout në çdo thirrje, retry me backoff eksponencial + jitter, circuit breaker, retry idempotente
  ([`resilience.js`](services/order-service/resilience.js), [ADR-0008](docs/adr/0008-rezilienca-dhe-observabiliteti.md)).
- **Chaos:** `node scripts/chaos.js` e ngrin `inventory-service` për 30 s nën ngarkesë. Me circuit breaker, p95 i
  `POST /orders` gjatë prishjes ra nga **1662 ms në 14 ms**, me 0 porosi të humbura ose të dyfishta
  ([raporti](docs/chaos/2026-12-22-inventory-ngrirje-30s.md)).
- **Loget** janë JSON me `request_id` (header `X-Request-Id`) dhe `trace_id`: `docker compose logs | grep <trace_id>`.

## Struktura
```
contracts/          OpenAPI 3 për çdo shërbim
docs/               SLO, arkitektura (C4), ADR, rreziqet, ditari
services/           queue-service, inventory-service, order-service
contracts/events/   skemat JSON të ngjarjeve (order.paid v1)
k8s/                manifestet Kubernetes (Deployment + Service + probes + resources)
.github/workflows/  ci.yml: test → build+push ghcr.io → deploy kind → smoke
observability/      prometheus.yml, alerts.yml, grafana/ (datasources + dashboard RED)
docs/chaos/         eksperimentet chaos (hipoteza, para/pas)
scripts/            chaos.js, deploy-kind.sh, smoke.sh, rollback-demo.sh, rolling-update-test.sh, load.js, demo-*.sh, buy.js, health.sh
tests/contract/     contract tests (npm test)
tests/resilience/   unit teste për backoff, retry dhe circuit breaker
tests/load/         skriptet k6 (matja e SLO-ve)
```
