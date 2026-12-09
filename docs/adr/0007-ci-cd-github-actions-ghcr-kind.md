# ADR-0007: CI/CD me GitHub Actions, imazhe në ghcr.io, deploy në kind brenda CI, smoke test dhe rollback

- **Statusi:** Pranuar
- **Data:** 2026-12-09

## Konteksti
F4 kërkon që çdo commit të testohet, ndërtohet dhe vendoset automatikisht, dhe që një gabim ta ndalë pipeline-in.
Gjatë një flash sale (5.000 blerës / 60 s) një version i prishur që arrin te blerësit kushton bileta të pashitura
ose, më keq, mbishitje. Duam që gabimi të kapet **para** se të arrijë në klaster, dhe nëse arrin, të kthehemi shpejt.

## Vendimi
1. **GitHub Actions**, një workflow `.github/workflows/ci.yml` me 3 jobe në varg: `test` → `build` → `deploy`.
   `needs:` siguron që një test i dështuar s'lejon build-in dhe deploy-in.
2. **Imazhet në ghcr.io**, një për shërbim, me tag = **SHA i commit-it** (i pandryshueshëm) + `main` për degën kryesore.
   Login me `GITHUB_TOKEN` (`permissions: packages: write`), pa sekrete të shkruara.
3. **Deploy në kind brenda CI** (`helm/kind-action`) me **të njëjtin** `scripts/kind-config.yaml` dhe të njëjtat
   manifeste `k8s/` si lokalisht; vetëm imazhi zëvendësohet me atë të commit-it.
4. **Smoke test** (`scripts/smoke.sh`) që kalon një rrugë të plotë: radha → pranimi → porosia → pagesa → outbox →
   Redis Streams → worker. Exit ≠ 0 ndal pipeline-in.
5. **Rollback** me `kubectl rollout undo` (ose `kubectl set image` te SHA-ja e mirë), i provuar me `scripts/rollback-demo.sh`.

## Alternativat
- **Jenkins / GitLab CI** — kërkojnë server ose migrim të repos; Actions është tashmë aty ku është kodi.
- **Docker Hub** — kufizime në pull dhe një llogari/sekret më shumë; ghcr.io punon me `GITHUB_TOKEN`.
- **Tag `latest` në vend të SHA** — rollback-u bëhet i paqartë ("cili latest?"); SHA tregon saktë cili commit po punon.
- **Build lokal në CI + `kind load` pa registry** — më i shpejtë, por s'provon që imazhi në registry është ai që vendoset.
- **Vetëm `/health` si smoke** — s'e kap një version Ready por të prishur (e provuam: `INVENTORY_URL` i gabuar kalon
  `/health` dhe `/ready`, por `POST /orders` kthen 503).
- **Argo CD / GitOps** — rollback me `git revert`, por për një klaster lokal në CI është shumë kompleksitet.

## Pasojat
- (+) Asnjë imazh s'ndërtohet nga kod me teste që dështojnë; çdo imazh në ghcr.io lidhet me një commit.
- (+) I njëjti `kind-config.yaml` dhe `k8s/` lokalisht dhe në CI: "punon te unë" = "punon në CI".
- (+) Rollback i matur: **12 s** nga `rollout undo` deri te 2 pod-a të mirë ([rollback.md](../rollback.md)).
- (−) Klasteri në CI zhduket pas çdo run-i: rollback-u provohet lokalisht, jo automatikisht në CI.
- (−) Pipeline-i i plotë zgjat disa minuta (krijimi i klasterit + Postgres); testet japin përgjigje brenda ~1 min.
- (−) Për repo private, mbrojtja e `main` me ruleset kërkon GitHub Pro; përndryshe rregulli zbatohet me PR (README).
