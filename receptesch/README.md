# Receptesch (`receptesch`)

> **Maintenance Rule:** Update this documentation whenever infrastructure, configuration, dependencies, or deployment workflows change.
> **Last Updated:** 2026-12-25 by [@albi005](https://github.com/albi005)

---

## 1. Overview & Public URLs

- **Repository:** [github.com/kir-dev/Receptesch](https://github.com/kir-dev/Receptesch)
- **Production URL(s):** [receptesch.sch.bme.hu](https://receptesch.sch.bme.hu) (`receptesch.kir-dev.hu` permanently redirects here)
- **Maintainer:** Bácsi Miklós
- **Personal & Private Info:** [Simonyi Wiki](https://wiki.simonyi.bme.hu) (TODO: link the Receptesch page once created)

Full-stack Hungarian recipe book application with interactive Mermaid cooking flowcharts, portion scaling, shopping list export, starring, forking, and AuthSCH authentication.

---

## 2. Deployment Documentation

### Services Used

| Component | Technology / Service | Purpose |
| :--- | :--- | :--- |
| **Frontend** | React 19 + Vite SPA served by `nginxinc/nginx-unprivileged:1.27-alpine` (2 replicas) | Static SPA UI (`receptesch.sch.bme.hu/`) |
| **Backend** | Spring Boot 4 (Kotlin, Java 25) | REST API (`/api/**`) and AuthSCH OIDC flow (`/oauth2/**`, `/login/oauth2/**`, `/logout`) |
| **Database** | PostgreSQL 17.5 (CloudNativePG, 2 instances in prod) | Primary data store; schema managed by Flyway (`V1`–`V3`) with Hibernate `ddl-auto=validate` |
| **File storage** | `receptesch-backend-uploads` PVC (`memory-ssd`, 2Gi) mounted at `/data/uploads` | Uploaded recipe cover photos served at `/api/uploads/**` |
| **Backups** | Backblaze B2 bucket `receptesch-backups` | Barman (`postgres/`) and VolSync/restic (`restic/receptesch-backend-uploads`) |
| **Auth** | AuthSCH (OAuth2/OIDC) | Sign-in and user provisioning |
| **DNS** | KSZK (`sch.bme.hu` zone) + Vercel DNS (`kir-dev.hu` zone) | `A` record `receptesch.sch.bme.hu` → `152.66.192.38` (plus `receptesch.kir-dev.hu` → `152.66.192.38` for permanent redirect) |
| **Ingress** | Traefik + cert-manager (Let's Encrypt) | Single-host TLS + path routing on `receptesch.sch.bme.hu` (`/actuator` stays internal), plus 301 redirect from `receptesch.kir-dev.hu` |
| **Container images** | `ghcr.io/kir-dev/receptesch-backend`, `ghcr.io/kir-dev/receptesch-frontend` | Built and published by the app repo's GitHub Actions |
| **Orchestration** | Kir-Dev Kubernetes (`vc2` vCluster) & Argo CD | Hosting & GitOps deployment |

### Hosting Environment

- **Host / Environment:** Kir-Dev Kubernetes cluster (`vc2` vCluster inside `vc-kirdev` at [KSZK](https://kszk.bme.hu), see the [repo README](../README.md#production-cluster)), namespace `receptesch`, [Argo CD Application](https://argocd.kir-dev.hu/applications/receptesch)
- **Hosted By:** Kir-Dev

### Configuration Files

- **Repository Configs:**
  - [`./app.ts`](./app.ts): CNPG Postgres cluster, backend & frontend Deployments, uploads PVC, backups, and path-based Ingress
  - [`./versions.ts`](./versions.ts): backend and frontend image tags; bumped automatically by Renovate PRs
  - [`./renovate.ts`](./renovate.ts): Renovate config triggered by the app repo's CI
  - App repo: [`backend/Dockerfile`](https://github.com/kir-dev/Receptesch/blob/main/backend/Dockerfile), [`frontend/Dockerfile`](https://github.com/kir-dev/Receptesch/blob/main/frontend/Dockerfile), [`application.properties`](https://github.com/kir-dev/Receptesch/blob/main/backend/src/main/resources/config/application.properties), [`application-env.properties`](https://github.com/kir-dev/Receptesch/blob/main/backend/src/main/resources/config/application-env.properties), [`.github/workflows/`](https://github.com/kir-dev/Receptesch/tree/main/.github/workflows)
- **Server / Runtime Config Location:** Non-secret env vars live in `app.ts` (rendered into `receptesch-backend-config` ConfigMap). Database credentials come from CNPG's generated `receptesch-db-app` Secret. All manual secrets are created empty by Argo CD and filled in by hand (values belong on the Simonyi Wiki):

  | Secret | Keys |
  | --- | --- |
  | `receptesch-secrets` | `RECEPTESCH_AUTHSCH_ID`, `RECEPTESCH_AUTHSCH_KEY` (required); `RECEPTESCH_ADMIN_IDS` (optional comma-separated AuthSCH UUIDs) |
  | `receptesch-db-backup-secrets` | `ACCESS_KEY_ID`, `ACCESS_SECRET_KEY` (Backblaze B2 application key) |
  | `receptesch-backend-uploads-backup-secrets` | `RESTIC_PASSWORD`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` (Backblaze B2 application key) |

- **GUI Platform Settings:**
  - **DNS:** KSZK (`sch.bme.hu` zone) — `A` record `receptesch.sch.bme.hu` → `152.66.192.38`; [Vercel DNS (`kir-dev.hu`)](https://vercel.com/kir-dev/~/domains/kir-dev.hu) — `A` record `receptesch` → `152.66.192.38` (301 redirect)
  - **AuthSCH:** [AuthSCH Developer Console](https://auth.sch.bme.hu/console) — redirect URI `https://receptesch.sch.bme.hu/login/oauth2/code/authsch`
  - **Backups:** Backblaze B2 (`receptesch-backups` bucket)
  - **CI/CD:** GitHub repository environment `production` secret `KIR_DEV_BOT_PAT` in [kir-dev/Receptesch](https://github.com/kir-dev/Receptesch)
  - **GitOps:** [Argo CD Application](https://argocd.kir-dev.hu/applications/receptesch)

### Step-by-Step Deployment Instructions

#### First-time setup

1. **Publish the initial container images** in [kir-dev/Receptesch](https://github.com/kir-dev/Receptesch) by pushing to `main` (or triggering `Deploy backend` and `Deploy frontend` via `workflow_dispatch`), and verify both GHCR packages are public (or accessible to the cluster). Keep the `@sha256:` digests in [`versions.ts`](./versions.ts): Renovate's regex manager cannot insert a digest into a reference that has none, so without it every Renovate update fails with `Error updating branch: update failure` (while the job still exits `0`).
2. **Create the Backblaze B2 bucket `receptesch-backups`** and an application key scoped to it.
3. **Register the AuthSCH OAuth client** in the [AuthSCH Console](https://auth.sch.bme.hu/console) with redirect URI `https://receptesch.sch.bme.hu/login/oauth2/code/authsch` and scopes `openid`, `profile`, `email`, `pek.sch.bme.hu:profile`.
4. **Request the DNS record from KSZK** for `sch.bme.hu`:
   - Type: `A`
   - Name: `receptesch.sch.bme.hu`
   - Value: `152.66.192.38` (Traefik LoadBalancer in `vc2`)
5. **Merge `receptesch/` into `kir-dev/k8s`.** Argo CD creates the `receptesch` namespace, an empty CNPG PostgreSQL 17 cluster (`receptesch-db`), PVCs, Services, Ingress, and empty Secrets.
6. **Populate the Secrets in `vc2`** (replace placeholders with values from the Simonyi Wiki):
   ```bash
   kubectl -n receptesch create secret generic receptesch-secrets \
     --from-literal=RECEPTESCH_AUTHSCH_ID='<authsch-client-id>' \
     --from-literal=RECEPTESCH_AUTHSCH_KEY='<authsch-client-secret>' \
     --from-literal=RECEPTESCH_ADMIN_IDS='<comma-separated-authsch-uuids>' \
     --dry-run=client -o yaml | kubectl apply -f -

   kubectl -n receptesch create secret generic receptesch-db-backup-secrets \
     --from-literal=ACCESS_KEY_ID='<b2-key-id>' \
     --from-literal=ACCESS_SECRET_KEY='<b2-app-key>' \
     --dry-run=client -o yaml | kubectl apply -f -

   kubectl -n receptesch patch secret receptesch-backend-uploads-backup-secrets \
     --type merge -p '{"stringData":{"RESTIC_PASSWORD":"<restic-pass>","AWS_ACCESS_KEY_ID":"<b2-key-id>","AWS_SECRET_ACCESS_KEY":"<b2-app-key>"}}'
   ```
7. **Wait for rollouts and TLS certificate, then verify:**
   ```bash
   kubectl -n receptesch rollout status deployment/receptesch-backend
   kubectl -n receptesch rollout status deployment/receptesch-frontend
   kubectl -n receptesch get certificate receptesch-tls-cert
   curl -fsS https://receptesch.sch.bme.hu/api/categories
   ```
   Flyway automatically applies `V1`–`V3` on first backend startup, leaving user/recipe tables empty with the default Hungarian categories and tags seeded.

#### Regular deployments

1. **Merge to `main` in [kir-dev/Receptesch](https://github.com/kir-dev/Receptesch).** Path-filtered workflows build and push `ghcr.io/kir-dev/receptesch-backend` and/or `ghcr.io/kir-dev/receptesch-frontend`, tag `v0.0.<run number>`, and run Renovate to open/update a PR bumping [`versions.ts`](./versions.ts).
2. **Merge the Renovate PR.** Argo CD syncs the new image(s). Because `receptesch-backend` mounts a `ReadWriteOnce` uploads PVC, it rolls out with the `Recreate` strategy (~30–60s brief API restart); `receptesch-frontend` rolls out with zero downtime across 2 replicas.
3. **Verify the rollout:**
   ```bash
   kubectl -n receptesch rollout status deployment/receptesch-backend
   kubectl -n receptesch rollout status deployment/receptesch-frontend
   curl -fsS -o /dev/null https://receptesch.sch.bme.hu/
   ```

---

## 3. Update & Upgrade Documentation

### Known Incompatibilities

- **Flyway schema validation (`ddl-auto=validate`):** Never modify already-applied migrations (`V1`–`V3`). Backward-incompatible schema changes must be rolled out as additive Flyway migrations (`V4__...sql`) before dropping old columns in a subsequent release.
- **ReadWriteOnce uploads volume:** Do not scale `receptesch-backend` above 1 replica without first migrating image uploads to shared object storage (e.g., Garage S3).

### Deliberate Version Pins

- **PostgreSQL (`ghcr.io/cloudnative-pg/postgresql:17.5`):** Pinned to match the cluster's PostgreSQL 17 CNPG image so Barman WAL backups remain restorable.
- **Java 25 (`eclipse-temurin:25-jre-alpine` / `gradle:jdk25`):** Required by the Gradle toolchain and Spring Boot 4.1.1 / Kotlin 2.4.20 backend.
- **Node.js 22 (`node:22-alpine`) & `nginxinc/nginx-unprivileged:1.27-alpine`:** Pinned in `frontend/Dockerfile` for reproducible Vite builds and non-root static serving.

### Order of Operations for Updates & Upgrades

1. **Database upgrades:** Take an on-demand CNPG backup before changing the PostgreSQL image version in `./app.ts`.
2. **Backend (`receptesch-backend`):** Deploy backend first when introducing new API fields or additive Flyway migrations, and wait for `/actuator/health/readiness` to go green.
3. **Frontend (`receptesch-frontend`):** Deploy frontend once the backend rollout succeeds and verify AuthSCH sign-in, recipe browsing, and image loading on `https://receptesch.sch.bme.hu`.
