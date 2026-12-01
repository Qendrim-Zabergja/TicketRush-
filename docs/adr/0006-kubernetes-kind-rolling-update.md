# ADR-0006: Kubernetes lokal me kind, readiness ≠ liveness, rolling update pa ndërprerje

- **Statusi:** Pranuar
- **Data:** 2026-12-01

## Konteksti
F3 kërkon që sistemi të punojë në Kubernetes lokal dhe që përditësimi të bëhet **pa ndërprerje**.
Gjatë një flash sale nuk mund të ndalim shërbimet për deploy: 5.000 blerës në 60 s nuk presin.
Kemi 3 shërbime pa gjendje lokale, një worker dhe dy shërbime me gjendje (Redis, Postgres).

## Vendimi
1. **kind** (Kubernetes në Docker), node image i fiksuar **v1.31.4**. Docker Desktop këtu punon me cgroup v1, që versionet më të reja të Kubernetes s'e mbështesin.
2. Imazhet ngarkohen me `kind load docker-image`, pa registry. Tag i fiksuar `0.3.0`, `imagePullPolicy: IfNotPresent`.
3. **2 replika** për çdo shërbim HTTP, `RollingUpdate` me **`maxUnavailable: 0`, `maxSurge: 1`**.
4. Tre probe me role të ndara:
   - `startupProbe` → `/health`, deri në 120 s (Postgres mund të vonohet në nisje);
   - `readinessProbe` → **`/ready`** (kontrollon Postgres/Redis; 503 gjatë mbylljes);
   - `livenessProbe` → **`/health`** (vetëm procesi).
5. Mbyllje e butë: `preStop: sleep 5` + në app 3 s `Connection: close` + `server.close()`; `terminationGracePeriodSeconds: 30`.
6. Manifestet në `k8s/` **pa namespace**; NodePort-et (30081–30083) në `scripts/kind-nodeports.yaml`, jashtë `k8s/`.
7. Redis dhe Postgres si Deployment me `emptyDir`, **vetëm për klasterin lokal**.

## Alternativat
- **k3s / k3d** — po aq i mirë; kind zgjodhëm sepse punon brenda Docker Desktop që e kemi tashmë dhe e kërkon detyra.
- **Docker Desktop Kubernetes** — një klik, por s'mund ta krijojmë/fshijmë me skript dhe s'kontrollojmë versionin.
- **Readiness = liveness = `/health`** — më e thjeshtë, por atëherë një pod pa DB merr trafik dhe kthen 500; ose, nëse liveness kontrollon DB-në, një rënie e DB-së i rinis **të gjithë** pod-at njëkohësisht (restart storm).
- **`maxUnavailable: 1`** — rollout më i shpejtë, por me 2 replika lë vetëm 1 pod për trafikun dhe s'mbron nga një version që s'bëhet kurrë Ready.
- **Vetëm `server.close()` pa drain** — e matëm: 10 gabime rrjeti (ECONNRESET) gjatë rollout-it nga lidhjet keep-alive. Refuzuar.
- **StatefulSet + PVC për Postgres/Redis** — e saktë për prodhim; për demo lokale shton kompleksitet pa vlerë. Në prodhim: DB e menaxhuar.

## Pasojat
- (+) Matur: **0 × 5xx, 0 gabime rrjeti** në 243.901 kërkesa gjatë dy rolling update-eve ([rolling-update.md](../rolling-update.md)).
- (+) Një version që s'bëhet Ready **nuk merr trafik** dhe e ndal rollout-in vetë (demo-readiness).
- (+) Një rënie e Postgres i nxjerr pod-at nga trafiku pa i rinisur.
- (−) Çdo pod ndalet ~8 s më ngadalë (5 s preStop + 3 s drain): rollout-i zgjat ~10–15 s për shërbim.
- (−) `emptyDir`: nëse rinis pod-in e Postgres ose Redis, humbasin të dhënat (vetëm lokalisht).
- (−) Kubernetes 1.31 është më i vjetër se versioni i fundit; kur Docker Desktop të kalojë në cgroup v2, mund të përditësohet.
