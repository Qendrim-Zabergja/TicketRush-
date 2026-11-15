# ADR-0002: Rezervim atomik i inventarit me UPDATE të kushtëzuar në Postgres

- **Statusi:** Pranuar
- **Data:** 2026-11-15

## Konteksti
SLO: **0 bileta të mbishitura**. Shumë kërkesa njëkohësisht mund të lexojnë `available = 1`
dhe të dyja të shesin biletën e fundit (race condition "lexo-pastaj-shkruaj").
Ngarkesa reale te inventari është e kufizuar nga radha (~50 pranime/s), jo 5.000/s.

## Vendimi
Rezervimi bëhet me **një deklaratë atomike** në Postgres:
```sql
UPDATE ticket_pools
   SET available = available - $qty
 WHERE event_id = $eventId AND available >= $qty
RETURNING available;
```
- 0 rreshta të ndikuar ⇒ `409 SOLD_OUT`.
- Në të njëjtin transaksion krijohet `holds` (status `HELD`, `expires_at = now() + 5 min`).
- `CHECK (available >= 0)` si rrjetë e dytë sigurie.
- `confirm` e kalon hold-in në `CONFIRMED`; `release`/skadimi e kthen `qty` në `available`.

## Alternativat
- **Redis `DECRBY` + Lua** — shumë i shpejtë, por Redis bëhet burim i së vërtetës për para/bileta; persistenca (AOF) dhe rikuperimi janë më të dobëta; duhet sinkronizim me Postgres.
- **`SELECT … FOR UPDATE`** — korrekt, por mban lock-un më gjatë (dy round-trip) dhe ul throughput-in në rreshtin "hot".
- **Një bilet = një rresht + `SKIP LOCKED`** — i mirë për ulëse të numëruara; për bileta pa ulëse është kompleksitet i panevojshëm.
- **Optimistic locking (version)** — shumë retry nën konkurrencë të lartë.

## Pasojat
- (+) Mbishitja është e pamundur në nivel DB, edhe me shumë replika.
- (+) E thjeshtë për t'u testuar dhe shpjeguar.
- (−) Një rresht "hot" → kufi throughput (~mijëra/s) — mjaft, sepse radha e kufizon ritmin.
- (−) Duhet job për holds të skaduara (shih R4 në risks.md).
