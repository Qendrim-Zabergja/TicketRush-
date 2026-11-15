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

Infrastruktura (shtohet hap pas hapi, shih planin në architecture.md): `edge` (NGINX :8080), `redis`, `postgres`.

Detajet: [docs/architecture.md](docs/architecture.md) · SLO: [docs/slo.md](docs/slo.md) ·
Vendimet: [docs/adr/](docs/adr/) · Rreziqet: [docs/risks.md](docs/risks.md) · Kontratat: [contracts/](contracts/)

## Si niset (3 komanda)
```bash
docker-compose up -d --build
bash scripts/health.sh
docker-compose down
```
(Me Docker Compose v2 plugin funksionon edhe `docker compose ...`.)

Pa Docker (Node ≥ 18): `node services/queue-service/server.js` (dhe njësoj për dy të tjerat).

## Struktura
```
contracts/          OpenAPI 3 për çdo shërbim
docs/               SLO, arkitektura (C4), ADR, rreziqet, ditari
services/           queue-service, inventory-service, order-service
scripts/health.sh   kontrollon /health të tre shërbimeve
tests/load/         skriptet k6 (matja e SLO-ve)
```
