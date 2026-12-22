# Eksperiment chaos: `inventory-service` ngrin për 30 s

- **Data:** 2026-12-22 · **Mjedisi:** docker compose lokal, 1 kopje për shërbim
- **Skripti:** [`scripts/chaos.js`](../../scripts/chaos.js) · **Vendimi:** [ADR-0008](../adr/0008-rezilienca-dhe-observabiliteti.md)

## Çfarë prishëm
`docker pause ticketrush-inventory-service-1` për 30 s, ndërkohë që 3 blerës të rinj në sekondë blejnë bileta.
`pause` e **ngrin** procesin: lidhja TCP hapet, por askush s'përgjigjet. Kjo është më keq se një pod i vdekur
(që e refuzon lidhjen menjëherë), sepse thirrësi duhet ta presë timeout-in.

Çdo blerës sillet si klient i vërtetë: pas një 503 pret `Retry-After` dhe provon sërish me **të njëjtën** `Idempotency-Key`.

## Gjendja e qëndrueshme (steady state)
`POST /orders` p95 nën 800 ms (SLO 5), `POST /queue/join` p95 nën 200 ms (SLO 2), 0 gabime 5xx, 0 mbishitje (SLO 1).

## Hipoteza
1. **Radha s'preket:** `join` mbetet nën 200 ms, sepse queue-service s'varet nga inventory.
2. **Pa circuit breaker** çdo porosi pret deri ~1,5 s (3 prova × 500 ms) para se të marrë 503.
3. **Me circuit breaker** porositë dështojnë në pak milisekonda, dhe thirrjet drejt inventory-t ndalen pothuajse krejt.
4. **Asnjë shitje s'humbet dhe s'dyfishohet:** pas rikthimit çdo blerës paguan saktësisht një herë.

## Rezultatet: para dhe pas

I njëjti eksperiment dy herë: **para** = vetëm timeout + retry (`CB_ENABLED=false`), **pas** = edhe circuit breaker.

| Matja | Para (pa breaker) | Pas (me breaker) |
|---|---|---|
| `POST /orders` para prishjes, p95 | 46 ms | 46 ms |
| `POST /orders` **gjatë prishjes**, p50 | **1627 ms** | **5 ms** |
| `POST /orders` **gjatë prishjes**, p95 | **1662 ms** | **14 ms** |
| `POST /orders` pas rikthimit, p95 | 1237 ms | 295 ms |
| `POST /queue/join` gjatë prishjes, p95 | 16 ms | 9 ms |
| Prova porosie gjatë prishjes / me 503 | 400 / 394 | 449 / 449 |
| Rikthimi: nga `unpause` te porosia e parë 201 | 1,3 s | 3,9 s |
| Blerës / porosi të paguara | 175 / 175 | 174 / 174 |
| Blerës me dy porosi | 0 | 0 |
| Mbishitje | 0 | 0 |

6 porositë me 201 "gjatë prishjes" në rastin pa breaker nisën pak para `unpause` dhe përfunduan pas tij.

### Çfarë u pa në monitorim (me breaker, sekonda nga fillimi)
| Koha | Ngjarja |
|---|---|
| 15,3 s | `inventory-service` ngrin |
| 17,1 s | breaker **OPEN** (pas 5 dështimesh radhazi) |
| çdo ~5 s | **HALF_OPEN**: një thirrje prove, dështon pas 500 ms, sërish OPEN |
| 28,4 s | alarmi `CircuitBreakerOpen` |
| 38,1 s | alarmi `ServiceDown` |
| 45,8 s | `inventory-service` vazhdon |
| 50,0 s | prova kalon, breaker **CLOSED** |

## Përfundimi
Hipotezat 1–4 u vërtetuan. Çfarë degradoi: gjatë 30 sekondave **askush s'mund të blinte**. Çfarë s'degradoi:
radha punoi normalisht, askush s'e humbi vendin dhe të gjithë blenë pas rikthimit.

**Çmimi i breaker-it:** rikthimi është më i ngadaltë (3,9 s kundrejt 1,3 s), sepse pas rikthimit duhet pritur prova
e radhës, deri në 5 s (`CB_OPEN_MS`). E pranojmë: në këmbim, order-service s'mban qindra kërkesa të varura.

## Çfarë ndryshuam pas eksperimentit
- **Alarmi `CircuitBreakerOpen`** tani është `> 0` (OPEN ose HALF_OPEN), që të mos fiket gjatë provave. Provuam edhe
  `for: 5s`, por historiku i Prometheus-it tregoi që vetëm e vononte: 7 s në vend të 2 s nga çasti kur Prometheus e sheh
  breaker-in e hapur. U kthye në `0s`; breaker-i vetë i ka pritur tashmë 5 dështime.
- **Vonesa e plotë e alarmit (~10 s) vjen nga vetë Prometheus-i:** deri 5 s scrape + deri 5 s vlerësim i rregullave.
- **`HighErrorRate`** u shkurtua nga `for: 15s` në `5s`, që të ndizet **gjatë** një prishjeje 30 s.
- **Metrika `short_circuit` s'i numëronte** porositë e ndalura para thirrjes së radhës. U rregullua.
- **Token-i i radhës "digjej" kot:** më parë `verify` e shënonte të përdorur dhe një 503 nga inventory e linte
  blerësin pa mundësi të provonte sërish. Tani token-i lidhet me `Idempotency-Key` (idempotent).

## Prova me kodin përfundimtar
Dy ekzekutime të tjera pas ndryshimeve (2 blerës/s, prishje 30 s dhe 25 s): p95 gjatë prishjes **11 ms** në të dyja,
0 porosi të dyfishta. Në të dytin biletat mbaruan: saktësisht **500 / 500** të shitura, 19 blerës morën 409 `SOLD_OUT`, 0 mbishitje.
Në të parin, në 325 raste kërkesa u ndal nga breaker-i (`short_circuit`) dhe vetëm 12 thirrje pritën timeout-in.

## Kufizimet
- Ngarkesë e vogël (3 blerës/s) dhe një ekzekutim për variant: tregon sjelljen, jo kapacitetin me 5.000 blerës.
- Hold-et që skadojnë s'lirohen ende automatikisht. Nëse një blerës heq dorë pas një timeout-i, biletat e tij mund të mbeten HELD.

## Si përsëritet
```bash
CB_ENABLED=false docker compose up -d order-service && node scripts/chaos.js inventory-service pa-breaker
docker compose up -d order-service && node scripts/chaos.js inventory-service me-breaker
```
Çdo ekzekutim shet ~175 nga 500 biletat; `docker compose down -v` i rikthen në fillim (fshin të dhënat lokale).
