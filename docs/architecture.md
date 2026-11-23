# Arkitektura — TicketRush

Qëllimi: 5.000 blerës në 60 s për 500 bileta, **0 mbishitje**, **radhë FIFO**.
Gjithçka në këtë dokument niset lokalisht me `docker-compose` — s'ka asgjë që nuk e ndërtojmë.

**Përbërësit (gjithsej 7 kontejnerë):**

| Kontejneri | Teknologjia | Roli |
|---|---|---|
| `edge` | NGINX | Cache i faqes së eventit, rate limiting, routing `/api/*` |
| `queue-service` | Node.js | Radha FIFO dhe pranimi |
| `inventory-service` | Node.js | Biletat dhe rezervimet |
| `order-service` | Node.js | Porosia + pagesa e simuluar |
| `redis` | Redis 7 | Të dhënat e radhës |
| `postgres` | PostgreSQL 16 | Dy databaza të ndara: `inventory` dhe `orders` |
| `inventory-worker` | Node.js (kodi i inventory-service) | Konsumon `order.paid` nga Redis Streams (F2) |

---

## C4 Niveli 1 — Konteksti

Kush e përdor sistemin. Pagesa është e simuluar **brenda** sistemit, prandaj s'ka sistem të jashtëm.

```mermaid
flowchart LR
    buyer["<b>Blerësi</b><br/>hap faqen e eventit,<br/>hyn në radhë, blen 1–2 bileta"]
    org["<b>Organizatori</b><br/>krijon eventin me 500 bileta<br/>(skript seed)"]
    tr["<b>TicketRush</b><br/>radhë FIFO · inventar ·<br/>porosi · pagesë e simuluar"]

    buyer -->|"HTTPS"| tr
    org -->|"seed SQL"| tr

    classDef person fill:#08427b,color:#fff,stroke:#052e56
    classDef system fill:#1168bd,color:#fff,stroke:#0b4884
    class buyer,org person
    class tr system
```

## C4 Niveli 2 — Kontejnerët

Shigjetat lexohen nga lart poshtë: kërkesa hyn te `edge`, kalon te një shërbim, shërbimi flet vetëm me databazën e vet.

```mermaid
flowchart TB
    buyer["<b>Blerësi</b><br/>shfletues ose k6"]

    subgraph TR["TicketRush — docker-compose"]
        edge["<b>edge</b> · NGINX :8080<br/>cache i faqes së eventit (60 s)<br/>rate limit 5 req/s për IP"]

        subgraph SVC["Shërbimet — Node.js, pa gjendje"]
            direction LR
            queue["<b>queue-service</b> :8081<br/>radha FIFO, pranimi"]
            order["<b>order-service</b> :8083<br/>porosia + pagesa (simulim)"]
            inv["<b>inventory-service</b> :8082<br/>biletat, rezervimet"]
            worker["<b>inventory-worker</b><br/>konsumon order.paid"]
        end

        subgraph DATA["Të dhënat — secili shërbim vetëm të vetat"]
            direction LR
            redis[("<b>Redis</b><br/>radha + Redis Streams")]
            pgo[("<b>Postgres</b><br/>db: orders")]
            pgi[("<b>Postgres</b><br/>db: inventory")]
        end
    end

    buyer -->|"HTTP"| edge
    edge -->|"/api/queue/*"| queue
    edge -->|"/api/orders/*"| order
    edge -->|"/api/events/*"| inv

    order -->|"1. a është pranuar?"| queue
    order -->|"2. rezervo / konfirmo / liro"| inv

    order -.->|"order.paid (outbox → Redis Streams)"| redis
    redis -.->|"XREADGROUP"| worker

    queue --> redis
    order --> pgo
    inv --> pgi
    worker --> pgi

    classDef person fill:#08427b,color:#fff,stroke:#052e56
    classDef svc fill:#1168bd,color:#fff,stroke:#0b4884
    classDef infra fill:#6b7280,color:#fff,stroke:#4b5563
    classDef db fill:#f3f4f6,color:#111,stroke:#6b7280
    class buyer person
    class queue,order,inv,worker svc
    class edge infra
    class redis,pgo,pgi db
```

> `pgo` dhe `pgi` janë **një kontejner Postgres me dy databaza** — e ndara logjikisht, e thjeshtë për t'u nisur.

---

## Shërbimet dhe pronësia e të dhënave

Rregull: **asnjë shërbim nuk lexon databazën e tjetrit** — vetëm përmes API-së ([contracts/](../contracts/)).

### queue-service → Redis
| Çelësi | Tipi | Kuptimi |
|---|---|---|
| `q:{event}:open` | string | `1` kur shitja është hapur |
| `q:{event}:seq` | counter | `INCR` → numri FIFO i blerësit të radhës |
| `q:{event}:admitted_upto` | counter | të gjithë me `seq ≤` këtë vlerë janë pranuar |
| `q:tok:{token}` | hash | `{ event, seq, joinedAt }`, TTL 1 h |
| `q:used:{token}` | string | vendoset kur token-i përdoret për porosi (një porosi për token) |

### inventory-service → Postgres `inventory`
```sql
ticket_pools(event_id PK, total INT, available INT CHECK (available >= 0))
holds(id PK, event_id, order_id UNIQUE, quantity, status, expires_at)
      -- status: HELD | CONFIRMED | RELEASED | EXPIRED
```

### order-service → Postgres `orders`
```sql
orders(id PK, idempotency_key UNIQUE, event_id, buyer_email, quantity, status, hold_id, created_at)
       -- status: PENDING | PAID | FAILED
payments(id PK, order_id, status, amount_cents)   -- status: APPROVED | DECLINED
```

---

## Si funksionon radha (FIFO)

E thjeshtë me qëllim — dy numra në Redis:

1. **Join:** `seq = INCR q:{event}:seq` → blerësi merr `token` dhe `seq`.
2. **Pranimi:** një timer në queue-service, çdo 1 s: `INCRBY q:{event}:admitted_upto 50`
   (me lock `SET NX` që vetëm një replikë ta bëjë).
3. **Status:** `seq ≤ admitted_upto` → `ADMITTED`; përndryshe `WAITING`, pozicioni = `seq − admitted_upto`.

FIFO garantohet nga ndërtimi: pranohen gjithmonë numrat më të vegjël të parët. Detajet: [ADR-0003](adr/0003-radha-fifo-me-redis.md).

## Si shmanget mbishitja

Një deklaratë SQL atomike në inventory-service:
```sql
UPDATE ticket_pools SET available = available - $qty
 WHERE event_id = $event AND available >= $qty;   -- 0 rreshta ⇒ SOLD_OUT
```
Plus `CHECK (available >= 0)`. Detajet: [ADR-0002](adr/0002-rezervimi-atomik-i-inventarit.md).

---

## Rrjedha e blerjes

```mermaid
sequenceDiagram
    autonumber
    actor B as Blerësi
    participant Q as queue-service
    participant O as order-service
    participant I as inventory-service

    B->>Q: POST /queue/join
    Q-->>B: 202 { token, seq, position }

    loop çdo 2 s
        B->>Q: GET /queue/status/{token}
        Q-->>B: WAITING (position) ose ADMITTED
    end

    B->>O: POST /orders  (X-Queue-Token, Idempotency-Key)
    O->>Q: POST /admissions/verify { token }
    Q-->>O: valid
    O->>I: POST /holds { qty }
    I-->>O: 201 hold  (ose 409 SOLD_OUT)
    Note over O: pagesa e simuluar → order + payment + outbox në 1 transaksion
    O-->>B: 201 { orderId, status: PAID }
    O--)I: order.paid (asinkron: outbox → Redis Streams → inventory-worker → hold CONFIRMED)
```

Detajet e thirrjeve dhe ngjarjeve (timeout, retry, idempotencë): [communication.md](communication.md).

Nëse pagesa refuzohet: `O → I: /holds/{id}/release` dhe blerësi merr `402`.
Nëse blerësi zhduket: hold skadon pas 5 min dhe biletat kthehen.

---

## Pse i kemi prerë shërbimet kështu

| Shërbimi | Pse është shërbim më vete |
|---|---|
| **queue-service** | Merr ngarkesën më të madhe (5.000 join + polling) dhe ka SLO-në më të rreptë (p95 ≤ 200 ms). Duhet të shkallëzohet vetë dhe të mos varet nga Postgres. |
| **inventory-service** | Mban rregullin më të rëndësishëm (0 mbishitje). E mbajmë të vogël që logjika atomike të jetë në një vend. |
| **order-service** | Koordinon blerjen. Pagesa është modul brenda tij, jo shërbim i veçantë — [ADR-0001](adr/0001-kufijte-e-sherbimeve.md). |

## Shkalla dhe edge

- **Edge (NGINX):** faqja e eventit `/` dhe `GET /api/events/{id}` ruhen në `proxy_cache` (60 s) → rifreskimet nuk arrijnë shërbimet. [ADR-0004](adr/0004-edge-cache-faqja-eventit.md)
- **Rate limiting (NGINX `limit_req`):** 5 req/s për IP, burst 10; teprica → `429`.
- **Pranimi me ritëm:** radha lejon vetëm 50 blerës/s te porositë → inventory s'mbingarkohet.
- **HPA:** në fazën me Kubernetes (kind/k3d), queue-service 2→6 replika sipas CPU. Shërbimet s'kanë gjendje lokale, prandaj replikat janë të sigurta.

---

## Plani i ndërtimit (hap pas hapi)

| Hapi | Çfarë ndërtohet | Si provohet |
|---|---|---|
| 1 ✅ | 3 shërbime skelet me `/health` | `bash scripts/health.sh` |
| 2 ✅ | Redis + Postgres në compose, seed 500 bileta | `docker compose up` |
| 3 ✅ | `join` / `status` / `verify` në queue-service | `node scripts/buy.js 3` |
| 4 ✅ | `holds` atomike, `orders` + pagesë simulim, outbox + `order.paid` → worker | `scripts/demo-*.sh`, `npm test` |
| 5 | NGINX edge: cache + rate limit | `curl -I` tregon `X-Cache-Status: HIT`; 429 kur tejkalohet |
| 6 | k6 5.000 blerës / 60 s | threshold-et e SLO-ve kalojnë |
| 7 | Kubernetes (kind) + HPA për queue-service | `kubectl get hpa` gjatë testit k6 |
