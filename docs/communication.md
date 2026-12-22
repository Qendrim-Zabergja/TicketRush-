# Komunikimi — TicketRush (F2)

Shërbimet flasin në dy mënyra:

| Mënyra | Kur | Te TicketRush |
|---|---|---|
| **Thirrje sinkrone (HTTP)** | blerësi pret përgjigjen **tani** | order → queue (`verify`), order → inventory (`holds`) |
| **Ngjarje asinkrone (Redis Streams)** | puna mund të bëhet **pak më vonë**, dhe s'guxon të humbasë | `order.paid`: order-service → inventory-worker |

Broker-i: **Redis Streams** (`compose.yaml` → `redis`), stream-i `events:orders`, consumer group `inventory`.
Pse Redis Streams: [ADR-0005](adr/0005-redis-streams-outbox.md).

---

## Diagrami i sekuencës — blerja

```mermaid
sequenceDiagram
    autonumber
    actor B as Blerësi
    participant Q as queue-service
    participant O as order-service
    participant ODB as Postgres orders
    participant I as inventory-service
    participant R as Redis Streams
    participant W as inventory-worker
    participant IDB as Postgres inventory

    B->>Q: POST /queue/join
    Q-->>B: 202 {token, seq}
    B->>Q: GET /queue/status/{token}  (polling)
    Q-->>B: ADMITTED

    B->>O: POST /orders (Idempotency-Key, X-Queue-Token)
    rect rgb(230,240,255)
    Note over O,I: SINKRONE — me timeout
    O->>Q: POST /admissions/verify (timeout 300 ms, 2 retry, idempotent nga Idempotency-Key)
    Q-->>O: 200 valid
    O->>I: POST /holds (timeout 500 ms, 2 retry, idempotent nga orderId)
    I->>IDB: UPDATE available = available - qty WHERE available >= qty
    I-->>O: 201 hold (HELD)
    end

    Note over O: pagesa e simuluar → APPROVED
    O->>ODB: BEGIN · INSERT orders · INSERT payments · INSERT outbox(order.paid) · COMMIT
    O-->>B: 201 {orderId, status: PAID}

    rect rgb(235,250,235)
    Note over O,W: ASINKRONE — outbox → broker → konsumues idempotent
    loop çdo 500 ms (outbox relay)
        O->>ODB: SELECT … WHERE published_at IS NULL FOR UPDATE SKIP LOCKED
        O->>R: XADD events:orders {message_id, type, payload}
        O->>ODB: UPDATE outbox SET published_at = now()
    end
    R-->>W: XREADGROUP inventory
    W->>IDB: BEGIN · INSERT processed_events(message_id) ON CONFLICT DO NOTHING
    alt mesazh i ri
        W->>IDB: UPDATE holds SET status='CONFIRMED' · UPDATE ticket_pools SET sold = sold + qty · COMMIT
    else i njëjti message_id prapë
        W->>IDB: ROLLBACK/asnjë ndryshim (duplicate skipped)
    end
    W->>R: XACK
    end
```

---

## Thirrjet sinkrone

| Nga → Te | Endpoint | Timeout | Retry | Kur dështon |
|---|---|---|---|---|
| order → queue | `POST /admissions/verify` | **300 ms** | 2 (i sigurt: token-i lidhet me `Idempotency-Key`) | `503 QUEUE_UNAVAILABLE` + `Retry-After: 2` |
| order → inventory | `POST /holds` | **500 ms** | 2 (i sigurt: `orderId` rrjedh nga `Idempotency-Key` → i njëjti hold) | `503 INVENTORY_UNAVAILABLE` + `Retry-After: 2` |
| order → inventory | `POST /holds/{id}/release` | 500 ms | 2 (i sigurt: lirohet vetëm një hold HELD) | gabim në log me `holdId`; hold-i mbetet HELD (job-i i skadimit s'është ndërtuar ende) |

Timeout-i zbatohet me `AbortSignal.timeout(ms)` te `fetch` (shih `services/order-service/server.js`).
Retry ka backoff eksponencial + jitter (25–50 ms, 50–100 ms) dhe asnjë provë e re s'nis pas 1,5 s. Çdo varësi ka
circuit breaker: 5 dështime radhazi → 5 s OPEN, ku kërkesat marrin 503 menjëherë ([ADR-0008](adr/0008-rezilienca-dhe-observabiliteti.md)).
Rasti më i keq: ~1,05 s për queue + ~1,65 s për inventory; normalisht < 50 ms.

---

## Tabela e ngjarjeve

| Emri | Prodhuesi | Konsumuesit | Stream / Group | Skema | Çelësi i idempotencës |
|---|---|---|---|---|---|
| `order.paid` v1 | **order-service** (përmes outbox) | **inventory-worker** (inventory-service) | `events:orders` / `inventory` | [`contracts/events/order.paid.v1.schema.json`](../contracts/events/order.paid.v1.schema.json) | `message_id` → tabela `processed_events` |

### Skema `order.paid` v1
```json
{
  "message_id": "uuid",
  "type": "order.paid",
  "version": 1,
  "occurred_at": "2026-11-23T18:00:00.000Z",
  "data": {
    "order_id": "uuid",
    "event_id": "concert-2026",
    "hold_id": "uuid",
    "quantity": 2,
    "amount_cents": 7000,
    "buyer_email": "buyer@example.com"
  }
}
```
Në stream shkon si fusha: `message_id`, `type`, `payload` (JSON-i i plotë më lart).
Që nga F5 edhe `traceparent` dhe `request_id` (opsionale, **jashtë** payload-it të kontratës): worker-i vazhdon të njëjtën gjurmë.

**Efekti te konsumuesi:** hold-i kalon `HELD → CONFIRMED` dhe `ticket_pools.sold += quantity`.

---

## Si garantojmë "nuk humb dhe nuk dyfishon"

| Rreziku | Masa | Ku në kod |
|---|---|---|
| Porosia ruhet, por ngjarja s'dërgohet (crash mes DB dhe broker) | **Outbox**: ngjarja shkruhet në të **njëjtin transaksion** me porosinë; relay-i e dërgon më vonë | `order-service/server.js` (hapi 4), `outbox-relay.js` |
| Broker-i (Redis) bie | Relay-i bën ROLLBACK dhe provon sërish çdo 500 ms; rreshtat mbeten `published_at IS NULL` | `outbox-relay.js` |
| Konsumuesi bie para se ta përpunojë | Consumer group: mesazhi mbetet në stream (lag) deri sa dikush e lexon | `worker.js` |
| Konsumuesi bie **gjatë** përpunimit | `XACK` vetëm pas `COMMIT`; mesazhi mbetet *pending* dhe merret sërish me `XAUTOCLAIM` pas 10 s | `worker.js` |
| I njëjti mesazh vjen dy herë (relay i ridërgon, ose retry) | **Konsumues idempotent**: `INSERT processed_events(message_id) ON CONFLICT DO NOTHING` në **të njëjtin transaksion** me efektin | `worker.js` → `applyOrderPaid` |
| Mesazh "helmues" (s'përputhet me kontratën) | Pas 3 provash (ose menjëherë nëse kontrata shkelet) → stream-i DLQ `events:orders:dlq` | `worker.js` → `handle` |

Rezultati: dërgim **at-least-once** + efekt **idempotent** = efekt **një herë**.

---

## Contract test

`npm test` (pa Docker) — [tests/contract/order-paid.contract.test.js](../tests/contract/order-paid.contract.test.js):
1. **Prodhuesi**: `buildOrderPaid()` i order-service prodhon JSON që kalon skemën.
2. **Konsumuesi**: `parseOrderPaid()` i inventory-worker e lexon saktë atë që dërgon prodhuesi.
3. Shembulli i skemës është valid dhe konsumuesi e pranon.
4. Pa `hold_id` → skema dhe konsumuesi e refuzojnë.
5. `message_id` është unik për çdo ngjarje.

**Si e prish kontratën (për videon):** te `services/order-service/events.js` ndrysho `hold_id:` në `holdId:` → `npm test` dështon (✖ 2 teste). Ktheje → kalon.

---

## Si provohet (demo)

```bash
docker compose up -d --build
node scripts/buy.js 3                  # 3 blerës end-to-end
bash scripts/demo-duplicate.sh         # i njëjti mesazh 2× → efekti 1×
bash scripts/demo-consumer-down.sh 5   # konsumuesi i ndalur → 0 mesazhe të humbura
npm test                               # contract tests
```
