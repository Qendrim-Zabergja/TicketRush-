# ADR-0003: Radha FIFO me dy numërues në Redis

- **Statusi:** Pranuar
- **Data:** 2026-11-15

## Konteksti
5.000 blerës në 60 s duhet të hyjnë në radhë me **p95 ≤ 200 ms**, dhe pranimi duhet të jetë
**FIFO i provueshëm**. queue-service mund të ketë disa replika — një numërues në memorien e
procesit do ta prishte rendin.

## Vendimi
Radha është **dy numra në Redis**:

| Çelësi | Kush e ndryshon | Si |
|---|---|---|
| `q:{event}:seq` | `POST /queue/join` | `INCR` → numri FIFO i blerësit |
| `q:{event}:admitted_upto` | timer-i i pranimit | `INCRBY 50` çdo 1 s |

- **Join:** `seq = INCR`, ruaj `q:tok:{token} = {seq, joinedAt}`, kthe `202 {token, seq, position}`.
- **Status:** `seq ≤ admitted_upto` → `ADMITTED`; ndryshe `WAITING` me `position = seq − admitted_upto`.
- **Pranimi:** timer në çdo replikë, por vetëm ajo që merr lock-un `SET q:{event}:lock NX PX 900` bën `INCRBY`.
- **Verify (nga order-service):** token ekziston, `seq ≤ admitted_upto`, dhe `SET q:used:{token} NX` ka sukses → një porosi për token.

Rendi përcaktohet **vetëm** nga `seq`. Nuk ka prioritete.

## Alternativat
- **Sorted set + `ZPOPMIN` për çdo blerës** — funksionon, por ka më shumë gjendje dhe më shumë kod; dy numërues mjaftojnë.
- **Kafka / RabbitMQ** — rend i garantuar, por shumë rëndë për 5.000 mesazhe dhe s'jep lehtë "pozicionin tim".
- **Tabelë Postgres me `SERIAL`** — korrekte, por shkrimi nën ngarkesë rrezikon p95 ≤ 200 ms dhe ngarkon DB-në e inventarit.
- **Lotari** — kërkesa është shprehimisht FIFO.

## Pasojat
- (+) Shumë pak kod; `INCR` < 1 ms → p95 varet nga rrjeti, jo nga logjika.
- (+) FIFO garantohet nga ndërtimi dhe testohet thjesht: renditja sipas kohës së pranimit == renditja sipas `seq`.
- (−) Redis është pikë kritike → AOF + health check (R2).
- (−) Polling shton trafik → `Retry-After: 2` + rate limit në edge.
