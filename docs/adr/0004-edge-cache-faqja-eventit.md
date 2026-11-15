# ADR-0004: NGINX si edge — cache i faqes së eventit dhe rate limiting

- **Statusi:** Pranuar
- **Data:** 2026-11-15

## Konteksti
Para hapjes së shitjes, mijëra blerës rifreskojnë faqen e eventit. Nëse çdo rifreskim arrin
te shërbimet, kjo ngarkesë e kotë konkurron me `POST /queue/join` dhe rrezikon SLO-në p95 ≤ 200 ms.
Faqja është pothuajse statike (emri, data, çmimi, ora e hapjes). Duam diçka që e nisim lokalisht
me docker-compose, jo një CDN me pagesë.

## Vendimi
Një kontejner **NGINX (`edge`, porta 8080)** para të gjitha shërbimeve:

| Rruga | Çfarë bën NGINX |
|---|---|
| `GET /` (faqja e eventit, HTML statik) | shërbehet direkt nga NGINX, `Cache-Control: public, max-age=60` |
| `GET /api/events/{id}` | `proxy_cache` 60 s → inventory-service (vetëm të dhëna statike të eventit) |
| `GET /api/events/{id}/availability` | `proxy_cache` 2 s (numri live s'duhet të jetë i vjetër) |
| `/api/queue/*`, `/api/orders/*` | pa cache; `limit_req` 5 req/s për IP, burst 10 → teprica `429` |

Header `X-Cache-Status` shtohet që të provojmë `HIT`/`MISS` me `curl -I`.
Në prodhim i njëjti rol do të luhej nga një CDN; konfigurimi i cache-it mbetet i njëjti.

## Alternativat
- **CDN real (Cloudflare etj.)** — më afër prodhimit, por s'mund ta nisim lokalisht dhe ta testojmë me k6.
- **Pa cache, vetëm HPA** — paguan për trafik të kotë dhe HPA reagon vonë (R7).
- **Rate limiting brenda çdo shërbimi** — duplikim kodi; kërkesat arrijnë gjithsesi te shërbimet.
- **Kong / Traefik si gateway** — më shumë veçori, por më shumë konfigurim; NGINX mjafton.

## Pasojat
- (+) Shumica e trafikut "lexo faqen" s'prek kurrë shërbimet.
- (+) Një vend i vetëm për cache, rate limit dhe routing; e provueshme me `curl`.
- (−) Ndryshimet e faqes vonohen deri 60 s (e pranueshme).
- (−) Rate limit për IP godet përdorues pas të njëjtit NAT; burst-i e zbut.
