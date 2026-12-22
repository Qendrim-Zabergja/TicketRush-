# ADR-0008: Rezilienca (retry, circuit breaker) dhe observabiliteti (Prometheus, Grafana, OpenTelemetry)

- **Statusi:** Pranuar
- **Data:** 2026-12-22

## Konteksti
`order-service` thërret dy shërbime sinkronisht. Deri në F4 kishte timeout dhe një retry të menjëhershëm, por kur
`inventory-service` ngrinte, çdo porosi priste gjithë timeout-et. Edhe ne s'e shihnim: kishte vetëm loge, pa metrika,
pa alarme dhe pa mënyrë për ta ndjekur një blerje nëpër shërbime.

## Vendimi
**Rezilienca** (`services/*/resilience.js`, kod yni pa varësi, me unit teste):
1. **Timeout** në çdo thirrje: queue 300 ms, inventory 500 ms, Postgres 2 s lidhja / 3 s query, Redis 2 s lidhja.
   Redis pa radhë offline: kur bie, komanda dështon menjëherë (503) në vend që të varet.
2. **Retry** deri në 2 herë, me backoff eksponencial + jitter (25–50 ms, 50–100 ms), dhe asnjë provë e re s'nis pas 1,5 s.
3. **Circuit breaker** për çdo varësi: 5 dështime radhazi → OPEN për 5 s → një provë (HALF_OPEN) → CLOSED.
   Vetëm timeout, gabim rrjeti dhe 5xx numërohen; 409 SOLD_OUT është përgjigje e shëndetshme.
   Rendi: `retry( breaker( thirrja me timeout ) )`, që breaker-i i hapur ta ndalë retry-n menjëherë.
4. **Retry të sigurta:** `orderId` rrjedh nga `Idempotency-Key`, `POST /holds` është idempotent sipas `orderId`,
   dhe `/admissions/verify` e lidh token-in me `Idempotency-Key`.

**Observabiliteti:**
5. **Metrika** me `prom-client` në `/metrics` (RED + breaker, outbox, vonesa e eventeve), Prometheus me 8 alarme
   nga `docs/slo.md`, dashboard Grafana i krijuar automatikisht.
6. **Gjurmë** me OpenTelemetry → OTLP → Jaeger. `traceparent` udhëton në HTTP dhe, për pjesën asinkrone, në kolonën
   `outbox.trace_context` dhe si fushë e mesazhit në stream, **jashtë** payload-it të kontratës `order.paid v1`.
7. **Loge JSON** me `request_id` në çdo rresht dhe `trace_id` brenda çdo kërkese ose eventi.

## Varësitë e reja (AGENTS.md kërkon arsyetim)
- **`prom-client`**: histogramet dhe formati i Prometheus-it janë të lehta për t'u gabuar me dorë.
- **`@opentelemetry/*`**: standardi i industrisë; instrumentimi automatik i http, fetch, pg dhe redis s'kërkon ndryshim kodi.
- Retry dhe breaker i shkruam vetë: janë ~100 rreshta dhe duhet t'i shpjegojmë dot rresht për rresht.

## Alternativat
- **`opossum`** për breaker-in — i njohur dhe i pjekur, por një varësi më shumë për pak kod dhe më pak kontroll mbi rendin me retry.
- **Service mesh (Istio/Linkerd)** — retry dhe breaker pa kod, por shumë i rëndë për një klaster lokal; s'e di çfarë është idempotente.
- **Pa retry fare** — më e thjeshtë, por çdo gabim kalimtar do t'i dukej blerësit.
- **Backoff pa jitter** — të gjithë klientët do të provonin në të njëjtin çast dhe do ta rrëzonin sërish shërbimin.
- **Vetëm loge** — s'japin p95 as alarme dhe s'e tregojnë rrugën nëpër shërbime.

## Pasojat
- (+) Kur inventory ngrin, p95 i `POST /orders` bie nga **1662 ms në 14 ms** ([eksperimenti](../chaos/2026-12-22-inventory-ngrirje-30s.md)).
- (+) Një blerje shihet si një gjurmë e vetme nëpër order, queue, inventory dhe worker.
- (−) Rikthimi pas prishjes është deri në 5 s më i ngadaltë (pritet prova e breaker-it).
- (−) Gjendja e breaker-it është për proces: me 2 kopje, secila e zbulon prishjen vetë.
- (−) Imazhet janë më të mëdha, dhe 3 containerë shtesë në compose. Në kind gjurmët janë të fikura (`OTEL_EXPORTER_OTLP_ENDPOINT` mungon).
- (−) Alarmet shihen në Prometheus dhe Grafana, por s'dërgohen askujt: Alertmanager s'është vendosur.
- Jaeger është i fiksuar në 2.19.0: versionet 2.21+ e heqin API-n `/api/*` që kërkon datasource-i i Grafana-s.
