# AGENTS.md — Rregullat për agjentin (AI) në këtë repo

## Konteksti
TicketRush është sistem flash-sale biletash: 5.000 blerës / 60 s / 500 bileta.
Invariantet kryesore: **0 mbishitje**, **radhë FIFO**, **hyrje në radhë ≤ 200 ms p95**.
Lexo `README.md`, `docs/architecture.md` dhe `docs/adr/` para çdo ndryshimi.

## Struktura (mos e ndrysho pa ADR)
- `services/<emri>-service/` — një shërbim për dosje: `server.js`, `package.json`, `Dockerfile`.
- `contracts/<emri>-service.openapi.yaml` — kontrata OpenAPI 3; **kontrata ndryshohet para kodit**.
- `docs/adr/NNNN-titulli.md` — çdo vendim arkitekturor i ri = ADR i ri (kontekst, vendim, alternativa, pasoja).
- `docs/journal/fN.md` — ditari i fazës.

## Stili
- Node.js (≥ 18), CommonJS, pa varësi të jashtme në skelet; varësi të reja vetëm me arsyetim në PR/ADR.
- Çdo shërbim: porta nga `PORT`, log në JSON në stdout, `GET /health` → `200 {"status":"ok","service":...}`.
- Emra në anglisht për kodin dhe API-n; dokumentacioni në shqip.
- Gabimet në API kthehen si `{"error": {"code": "...", "message": "..."}}`.
- Commit-et: Conventional Commits (`feat:`, `docs:`, `chore:`, `test:`).

## Çfarë NUK guxon të ndryshojë agjenti
1. **Pronësia e të dhënave**: asnjë shërbim nuk lexon/shkruan direkt në DB-në e një shërbimi tjetër. Vetëm përmes API-së.
2. **Logjika e rezervimit atomik** në `inventory-service` (UPDATE i kushtëzuar `available >= qty`) — nuk zëvendësohet me "lexo-pastaj-shkruaj".
3. **Rendi FIFO** në `queue-service` (numri sekuencial nga `INCR`) — nuk shtohen prioritete, shkurtore apo "VIP lane" pa ADR.
4. Portat (8081/8082/8083) dhe rruga `/health`.
5. Numrat e SLO-ve në `docs/slo.md` — nuk ulen për ta bërë testin të kalojë.
6. `kontrolli/` — skriptet e kontrollit të kursit nuk preken.
7. Nuk bën `git commit`, `git push` apo `git tag` — këto i bën zhvilluesi.

## Para se të përfundosh një detyrë
- `docker compose up -d --build && bash scripts/health.sh` kalon.
- Nëse ndryshove API-n: kontrata në `contracts/` është përditësuar.
- Nëse more vendim të ri: ka ADR.
