# ADR-0001: Kufijtë e shërbimeve — 3 shërbime, pagesa brenda order-service

- **Statusi:** Pranuar (ndryshuar gjatë F1 — fillimisht 4 shërbime)
- **Data:** 2026-11-15

## Konteksti
Detyra sugjeron katër fusha: radha e pritjes, inventari, porositë, pagesat (simulim).
Fillimisht i dizajnuam si **4 shërbime** (një për fushë). Duke shkruar kontratat OpenAPI,
pamë se `payment-service` kishte vetëm një endpoint (`POST /payments`), thirrej vetëm nga
order-service, s'kishte të dhëna që i duheshin dikujt tjetër dhe shtonte një hop rrjeti +
një pikë dështimi në rrugën kritike (porosi → pagesë → konfirmim hold).

## Vendimi
Tre shërbime:
1. **queue-service** — radha FIFO dhe pranimi (Redis).
2. **inventory-service** — inventari dhe holds (Postgres `inventory`).
3. **order-service** — porositë **dhe** pagesa e simuluar si modul i brendshëm (Postgres `orders`, tabela `payments`).

Pagesa mbetet modul i ndarë në kod (`payment/` me interfejs `PaymentProvider`) që të mund të nxirret si shërbim më vonë.

## Alternativat
- **4 shërbime (payment-service i veçantë)** — kufij "më të pastër" sipas emrit, por pa përfitim real: s'ka ngarkesë apo ekip të ndryshëm, shton latencë dhe kompleksitet (saga në 3 shërbime në vend të 2).
- **Monolit** — më i thjeshtë, por queue-service ka profil ngarkese krejt tjetër (5.000 join/60 s) dhe duhet shkallëzuar vetë; dhe invarianti i inventarit do të përzihej me kodin tjetër.
- **Radha brenda gateway-t** — më pak hop-e, por logjika FIFO dhe testimi i saj do të ishin në konfigurim gateway-i, jo në kod të testueshëm.

## Pasojat
- (+) Rruga kritike e porosisë: order → inventory (2 shërbime), më pak pika dështimi.
- (+) Secili shërbim ka një arsye të qartë për ekzistencë dhe pronar të të dhënave.
- (−) Nëse pagesa bëhet reale (Stripe etj.), duhet rishikuar; interfejsi `PaymentProvider` e lehtëson.
- (−) order-service ka dy përgjegjësi; i mbajmë në module të ndara.
