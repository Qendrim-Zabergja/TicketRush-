# SLO — TicketRush

Skenari i referencës (**"dritarja e shitjes"**): 5.000 blerës virtualë hyjnë brenda 60 s,
inventari = 500 bileta, maksimumi 2 bileta për porosi.

| # | SLO | Objektivi | SLI (çfarë matim) | Si matet |
|---|---|---|---|---|
| 1 | **Zero mbishitje** | **0** bileta të shitura mbi inventar | `paid_tickets − 500` pas testit; `available` nuk bie kurrë < 0 | k6 + SQL kontroll pas testit |
| 2 | **Latenca e hyrjes në radhë** | **p95 ≤ 200 ms** për `POST /queue/join` | kohëzgjatja e kërkesës HTTP (te edge) | k6 `http_req_duration{name:join}` threshold |
| 3 | **Drejtësia FIFO** | **100%** e pranimeve në rendin e hyrjes | çdo çift (a, b): `seq(a) < seq(b)` ⇒ `admittedAt(a) ≤ admittedAt(b)` | test automatik FIFO |
| 4 | **Disponueshmëria e radhës** | **≥ 99,5%** e kërkesave `join`/`status` pa 5xx gjatë dritares së shitjes | `1 − (5xx / total)` | k6 `http_req_failed` + metrika Prometheus |
| 5 | **Përfundimi i porosisë** | **p95 ≤ 800 ms** për `POST /orders` (përfshirë pagesën e simuluar) | kohëzgjatja e kërkesës | k6 `http_req_duration{name:order}` |

> Kërkesat `429` nga rate limiting **nuk** llogariten si gabime për SLO 4 (janë sjellje e dëshiruar),
> por numërohen veçmas dhe duhet të jenë < 20% e kërkesave `join`.

## Buxheti i gabimeve
- SLO 1 dhe 3: **buxhet 0** — çdo shkelje është bug kritik dhe ndalon release-in.
- SLO 4: 0,5% e kërkesave të dritares (~25 kërkesa `join` nga 5.000) mund të dështojnë.

## Si matet

### 1. Zero mbishitje
1. `tests/load/flash-sale.js` (k6) ekzekuton të gjithë rrjedhën: join → status (polling) → order.
2. Pas testit:
   ```sql
   -- inventory DB
   SELECT total, available, total - available AS sold FROM ticket_pools WHERE event_id = 'concert-2026';
   -- orders DB
   SELECT COALESCE(SUM(quantity),0) AS paid FROM orders WHERE status = 'PAID';
   ```
   Kalon vetëm nëse `paid ≤ 500`, `available ≥ 0` dhe `sold == paid` (+ holds aktive).
3. Përveç kësaj, constraint në DB: `CHECK (available >= 0)` — mbishitja është e pamundur edhe në nivel DB.

### 2. Latenca e hyrjes në radhë (k6)
`tests/load/queue-join.js`: `ramping-arrival-rate` deri në 5.000 iterime në 60 s.
```js
thresholds: { 'http_req_duration{name:join}': ['p(95)<200'], 'http_req_failed{name:join}': ['rate<0.005'] }
```
k6 del me kod ≠ 0 nëse threshold-i shkelet → përdoret edhe në CI.

### 3. FIFO e provuar me test
Test integrimi (`services/queue-service/test/fifo.test.js`, F2):
1. 1.000 klientë bëjnë `join` paralelisht; ruhet `seq` që kthen secili.
2. Shërbimi pranon me ritëm të kontrolluar; testi bën polling dhe regjistron `admittedAt`.
3. Asert: lista e renditur sipas `admittedAt` == lista e renditur sipas `seq`.
4. Asert: `seq` janë unikë dhe pa boshllëqe (1..1000).

### 4. Disponueshmëria
- Gjatë testit: `http_req_failed` në k6 (vetëm 5xx).
- Në runtime: çdo shërbim ekspozon `/metrics` (Prometheus, F2): `http_requests_total{status}`;
  SLI = `sum(rate(http_requests_total{status!~"5.."}[1m])) / sum(rate(http_requests_total[1m]))`.

### 5. Përfundimi i porosisë
Matet në të njëjtin skenar k6 si SLO 1, `http_req_duration{name:order}`, threshold `p(95)<800`.
