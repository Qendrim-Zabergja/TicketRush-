# Rolling update i matur nën ngarkesë — TicketRush (F3)

**Qëllimi:** të përditësojmë një shërbim në Kubernetes **pa asnjë gabim** për përdoruesit që po bëjnë kërkesa në atë moment.

## Mjedisi
| | |
|---|---|
| Klasteri | **kind** (Kubernetes v1.31.4), 1 nyje, krijuar me `bash scripts/deploy-kind.sh` |
| Shërbimi i testuar | `inventory-service` (2 replika) dhe `queue-service` (2 replika) |
| Hyrja | NodePort `localhost:30082` → Service → vetëm pod-at **Ready** |
| Ngarkesa | `scripts/load.js`: **10 klientë paralelë**, pa pushim, për 60 s, me keep-alive (si një browser/gateway real) |
| Ndryshimi | `kubectl set env deployment/inventory-service APP_VERSION=<i ri>` pas 8 s → Kubernetes nis rollout-in |
| Komanda | `bash scripts/rolling-update-test.sh inventory-service 60 10` |

## Strategjia e rollout-it (`k8s/21-inventory-service.yaml`)
```yaml
replicas: 2
strategy:
  type: RollingUpdate
  rollingUpdate:
    maxUnavailable: 0   # asnjëherë më pak se 2 pod-a Ready
    maxSurge: 1         # nis 1 pod të ri, prit të jetë Ready, pastaj ndal 1 të vjetër
minReadySeconds: 3
readinessProbe: GET /ready   (Postgres SELECT 1; 503 gjatë mbylljes)
lifecycle.preStop: sleep 5   (kube-proxy e heq pod-in nga Service para SIGTERM)
terminationGracePeriodSeconds: 30
```
Në aplikacion (`services/*/http.js` → `shutdown()`): pas SIGTERM, `/ready` → 503, çdo përgjigje merr
`Connection: close` për **3 s** (klientët kalojnë te lidhje të reja), pastaj `server.close()` pret kërkesat në proces.

## Rezultatet

### Matja 1 — inventory-service (`GET /events/concert-2026/availability`, lexim nga Postgres)
| Metrika | Vlera |
|---|---|
| Kohëzgjatja | 60,1 s |
| **Kërkesa totale** | **127.107** (~2.117 req/s) |
| 200 OK | 127.107 |
| **Gabime 5xx** | **0** |
| Gabime rrjeti (reset/refused/timeout) | **0** |
| Shkalla e gabimeve | **0 %** |
| Latenca p50 / p95 / p99 / max | 2 / 11 / 51 / 285 ms |
| Versionet që u përgjigjën | `v1` nga 0,1 s deri 27,0 s · `v223012` nga 19,5 s deri 60 s |

Mbivendosja **19,5 s → 27,0 s** është vetë rolling update-i: për ~7,5 s u përgjigjën të dy versionet njëkohësisht.

### Matja 2 — queue-service (`GET /health`), 45 s
| Kërkesa totale | 200 OK | 5xx | Gabime rrjeti |
|---|---|---|---|
| **116.794** (~2.592 req/s) | 116.794 | **0** | **0** |

### Matja 0 — përpara rregullimit (e mbajmë si mësim)
Matja e parë, me vetëm `server.close()` në SIGTERM (pa `Connection: close`), dha **10 gabime rrjeti**
(`ECONNRESET` ×9, `UND_ERR_SOCKET` ×1) gjatë rollout-it, dhe **0** 5xx.
**Shkaku:** klientët ripërdorin lidhje keep-alive. Kur pod-i i vjetër mbyll lidhjet e lira, një kërkesë e dërguar
në po atë milisekondë mbi një lidhje "të lirë" merr reset. `server.close()` ndalon lidhjet e reja, por jo këtë garë.
**Rregullimi:** 3 s "drain" me `Connection: close` para `server.close()`. Pas rregullimit: **0 gabime** në dy matje (243.901 kërkesa).

## Readiness probe — çka ndodh kur një shërbim nuk është gati
`bash scripts/demo-readiness.sh`: vendos një version me `FORCE_NOT_READY=true` (`/health` = 200, `/ready` = 503).

| Çka pamë | Pse |
|---|---|
| Pod-i i ri: `0/1 Running` | procesi jeton (liveness OK), por readiness dështon |
| `Readiness probe failed: HTTP probe failed with statuscode: 503` | kubelet e pyet `/ready` çdo 2 s |
| `kubectl get endpoints` tregon vetëm **2 pod-at e vjetër** | Service-i i dërgon trafik vetëm pod-ave Ready |
| 10/10 kërkesa të përdoruesve → **200** | versioni i prishur nuk merr asnjë kërkesë |
| Rollout-i **ndalet** vetë | `maxUnavailable: 0`: s'ndalet asnjë pod i vjetër derisa i riu të jetë Ready |
| `kubectl rollout undo` → kthehet versioni i mirë | pa ndikim te përdoruesit |

Dallimi **readiness vs liveness**: readiness kontrollon edhe Postgres/Redis (pod-i del nga trafiku nëse DB s'përgjigjet),
ndërsa liveness kontrollon vetëm `/health` (procesi), që një rënie e DB-së **të mos** i rinisë të gjithë pod-at pa nevojë.

## Si ta përsërisësh
```bash
bash scripts/deploy-kind.sh
bash scripts/rolling-update-test.sh inventory-service 60 10
bash scripts/demo-readiness.sh
```
