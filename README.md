# TicketRush — Biletat për koncert (flash sale)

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
Kontrolli i `/health`: `bash scripts/health.sh` · contract tests: `npm install && npm test`.

Pa Docker (Node ≥ 18): `node services/queue-service/server.js` (dhe njësoj për dy të tjerat).

## Kubernetes (kind)
```bash
bash scripts/deploy-kind.sh                               # krijon klasterin, ndërton imazhet, vendos sistemin
kubectl get pods -n ticketrush
bash scripts/rolling-update-test.sh inventory-service 60 10   # rolling update nën ngarkesë
```
Shërbimet: `localhost:30081` (queue), `:30082` (inventory), `:30083` (order).
Rolling update i matur: [docs/rolling-update.md](docs/rolling-update.md) · fshirja: `bash scripts/deploy-kind.sh --delete`.

## Struktura
```
contracts/          OpenAPI 3 për çdo shërbim
docs/               SLO, arkitektura (C4), ADR, rreziqet, ditari
services/           queue-service, inventory-service, order-service
contracts/events/   skemat JSON të ngjarjeve (order.paid v1)
k8s/                manifestet Kubernetes (Deployment + Service + probes + resources)
scripts/            deploy-kind.sh, rolling-update-test.sh, load.js, demo-*.sh, buy.js, health.sh
tests/contract/     contract tests (npm test)
tests/load/         skriptet k6 (matja e SLO-ve)
```
