# Rreziqet — TicketRush

Shkalla: Gjasa / Pasoja = E ulët · Mesatare · E lartë

| # | Rreziku | Gjasa | Pasoja | Masa |
|---|---|---|---|---|
| R1 | **Mbishitje** nga race condition (dy kërkesa lexojnë `available=1` njëkohësisht) | Mesatare | E lartë | UPDATE atomik i kushtëzuar `WHERE available >= qty` + `CHECK (available >= 0)` në DB; test me 5.000 blerës ([ADR-0002](adr/0002-rezervimi-atomik-i-inventarit.md)) |
| R2 | **Redis bie** gjatë shitjes → humbet radha | E ulët | E lartë | Redis me AOF (`appendfsync everysec`) + replikë; health check; nëse bie, `join` kthen 503 (jo pranim pa radhë) |
| R3 | **Bote / skriptet** mbushin radhën ose bëjnë DDoS | E lartë | Mesatare | Rate limiting për IP në edge (NGINX `limit_req`), një token radhe për sesion, CAPTCHA/PoW në F-të e ardhshme, limit 2 bileta për porosi |
| R4 | **Holds të braktisura** bllokojnë biletat (blerësi s'paguan kurrë) | E lartë | Mesatare | Hold me TTL 5 min; job që liron holds të skaduara; biletat kthehen në `available` |
| R5 | **Pagesë e dyfishtë / retry** krijon dy porosi | Mesatare | Mesatare | Header `Idempotency-Key` i detyrueshëm në `POST /orders`; unique constraint në DB |
| R6 | **Cache i vjetër në edge** tregon "ka bileta" kur janë shitur | E lartë | E ulët | Faqja në cache s'ka numër live; disponueshmëria merret nga API me TTL 2 s; `stale-while-revalidate` vetëm për HTML |
| R7 | **HPA reagon vonë** — shitja zgjat 60 s, ndërsa scale-up ~30–60 s | E lartë | Mesatare | Pre-scaling (minReplicas më i lartë 10 min para shitjes); queue-service i lehtë (Redis vetëm) |
| R8 | **FIFO prishet** nga shumë replika (secila me numërues lokal) | Mesatare | E lartë | Një numërues global `INCR` në Redis; asnjë gjendje lokale; test FIFO automatik |
| R9 | **Inventory-service bëhet bottleneck** (rresht i vetëm "hot" në Postgres) | Mesatare | Mesatare | Pranim i kontrolluar nga radha (≈ 50/s), transaksione të shkurtra, connection pool |
| R10 | **Redis bie** pas `XADD` por para fsync (AOF everysec) → humbin ngjarjet e sekondës së fundit | E ulët | Mesatare | Job reconciliation: porositë `PAID` me hold ende `HELD` pas 1 min → ridërgo `order.paid` (konsumuesi është idempotent); ose `appendfsync always` ([ADR-0005](adr/0005-redis-streams-outbox.md)) |
| R11 | **Ngjarje e dyfishtë** nga relay-i (crash pas `XADD`, para `UPDATE published_at`) | Mesatare | E ulët | Konsumues idempotent: `processed_events(message_id)` në të njëjtin transaksion me efektin |
