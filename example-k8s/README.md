# Example (`example-k8s`)

> **Maintenance Rule:** Update this documentation whenever infrastructure, configuration, dependencies, or deployment workflows change.  
> **Last Updated:** 2026-11-20 by [@TGyAkos](https://github.com/tgyakos)

---

## 1. Overview & Public URLs

- **Repository:** [github.com/kir-dev/example](https://github.com/kir-dev/example)
- **Production URL(s):** [Frontend](https://example.sch.bme.hu), [Backend](https://api.example.sch.bme.hu)
- **Maintainer:** Tamáskovits Gyula Ákos
- **Personal & Private Info:** [Simonyi Wiki — Example](https://wiki.simonyi.bme.hu/kir-dev/projects/example)

<!-- If images are added to this documentation, upload them to Warp and reference the Warp URL (e.g., https://warp.sch.bme.hu/images/example-k8s-architecture.png). -->

---

## 2. Deployment Documentation

### Services Used

| Component | Technology / Service | Purpose |
| :--- | :--- | :--- |
| **Frontend** | React | Web UI (`example.sch.bme.hu`) |
| **Backend** | NestJS | REST API (`api.example.sch.bme.hu`) |
| **Database** | PostgreSQL 16 (CloudNativePG) | Primary data store |
| **Cache** | Redis 7 | Session & cache store |
| **Auth** | AuthSCH | Authentication (OAuth2) |
| **Orchestration** | Kir-Dev Kubernetes & ArgoCD | Hosting & GitOps deployment |

### Hosting Environment

- **Host / Environment:** Kir-Dev Kubernetes cluster, namespace `example-k8s` ([ArgoCD Application](https://argocd.kir-dev.hu/applications/example-k8s), [Grafana Logs & Metrics](https://grafana.kir-dev.hu/d/k8s-namespace?var-namespace=example-k8s))
- **Hosted By:** Kir-Dev

### Configuration Files

- **Repository Configs:** [`./app.ts`](./app.ts) (real Renovate-enabled apps also include `./versions.ts` and `./renovate.ts`)
- **Server / Runtime Config Location:** Non-secret env vars live in `app.ts`. Manual Secrets are created empty by Argo CD (`IgnoreExtraneous`) and populated out-of-band; unencrypted values are stored on the [Simonyi Wiki](https://wiki.simonyi.bme.hu/kir-dev/projects/example#secrets):

  | Secret | Keys |
  | :--- | :--- |
  | `example-secrets` | `AUTHSCH_CLIENT_ID`, `AUTHSCH_CLIENT_SECRET` |

- **GUI Platform Settings:** [ArgoCD Application Settings](https://argocd.kir-dev.hu/applications/example-k8s), [AuthSCH Developer Console](https://auth.sch.bme.hu/console)

### Deployment & App-Specific Operations

This project is deployed to Kir-Dev's Kubernetes cluster using Argo CD GitOps. Follow the common [`IAC_DEPLOYMENT_GUIDE.md`](../IAC_DEPLOYMENT_GUIDE.md) for standard releases, secret patching, DNS/TLS, backups, and rollbacks.

App-specific steps and quirks:

- **Database migrations:** Run Prisma migrations after a rollout if schema changes are not applied automatically on startup:
  ```bash
  kubectl exec -n example-k8s deploy/example-backend -- npx prisma migrate deploy
  ```
- **Health verification:**
  ```bash
  curl -fsSI https://api.example.sch.bme.hu
  curl -fsSI https://example.sch.bme.hu
  ```

---

## 3. Update & Upgrade Documentation

### Known Incompatibilities

- **Node.js 23+:** Native dependencies (`bcrypt` and the current Prisma query engine) fail to build on Node.js 23 and newer due to V8/N-API breaking changes. Do not upgrade past Node.js 22 until `prisma` is upgraded to `v6+`.
- **PostgreSQL 17:** Full-text search migration `20241103_search_idx` relies on `pg_trgm` behavior that changed in PostgreSQL 17 and must be rewritten before a major database upgrade.

### Deliberate Version Pins

- **Node.js (`22.10.x-alpine`):** Pinned in the Docker base image to avoid native module build regressions in newer releases.
- **PostgreSQL (`16.4`):** Pinned for CloudNativePG backup compatibility and full-text search index stability.
- **Redis (`7.2.x`):** Pinned to the last BSD-licensed release prior to the RSALv2/SSPL license change.

### Order of Operations for Updates & Upgrades

1. **Database Backup & Backing Services:** Take a PostgreSQL dump before upgrading PostgreSQL or Redis.
   ```bash
   kubectl exec -n example-k8s example-db-1 -- pg_dump -U postgres example > backup-$(date +%F).sql
   ```
2. **Database Migrations:** Apply backward-compatible Prisma migrations before deploying new application images.
3. **Backend (`api.example.sch.bme.hu`):** Update the backend image tag in `./app.ts`, wait for the Kubernetes rollout to finish, and verify `/health`.
4. **Frontend (`example.sch.bme.hu`):** Update the frontend image tag in `./app.ts` once the backend is healthy and verify AuthSCH login end-to-end.
