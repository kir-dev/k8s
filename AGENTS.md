# AGENTS.md — `kir-dev/k8s`

GitOps repository for Kir-Dev's Kubernetes infrastructure and apps, deployed by Argo CD into nested vCluster `vc2` inside `vc-kirdev` at KSZK.

## Repo Layout & Key Pointers

> [!CAUTION]
> [`application-set/app.ts`](./application-set/app.ts) turns **every top-level directory not starting with `.`** into an Argo CD `Application`. Never create a non-dot top-level directory (like `docs/` or `scripts/`) unless it is an Argo CD app; keep repo-level docs at the root and tooling in `.dev/`.

- **Core docs:** [`README.md`](./README.md) (local dev + hidden KSZK/vCluster caveats), [`IAC_DEPLOYMENT_GUIDE.md`](./IAC_DEPLOYMENT_GUIDE.md) (GitOps deploy/ops runbook), [`DOCUMENTATION_SPEC.md`](./DOCUMENTATION_SPEC.md) (app doc rules), [`backup.md`](./backup.md) (VolSync/restic backup & DR), [`kir-dev-app.md`](./kir-dev-app.md) (DSL design notes).
- **TypeScript DSL & tooling (`.dev/`):**
  - [`.dev/kir-dev-app.ts`](./.dev/kir-dev-app.ts) — `createKirDevApp`, `addPostgres`, `addGarage`, `addDocker`, `createBackblaze`, `manualSecret`.
  - [`.dev/environment.ts`](./.dev/environment.ts) — detects `Production` vs `Development` from `ARGOCD_APP_SOURCE_REPO_URL`.
  - [`.dev/storageClass.ts`](./.dev/storageClass.ts) — maps prod StorageClasses (`memory-ssd`, `memory-ssd-rwx`, `memory-hdd`, `node-local-zfs`) to dev StorageClasses.
  - [`.dev/renovate-config.ts`](./.dev/renovate-config.ts) & [`.dev/renovate.ts`](./.dev/renovate.ts) — shared Renovate config (`appConfig`) and runner (`bunx renovate@...` under Node).
  - [`.dev/local-cluster.ts`](./.dev/local-cluster.ts) — local k3d + nested vCluster (`vc-kirdev` → `vc2`) + in-cluster git server.
  - [`.dev/bootstrap-prod.ts`](./.dev/bootstrap-prod.ts) — production bootstrap script (**NEVER run this**).
- **Cluster & vCluster configs:** [`.vclusters/vc-kirdev/vcluster.yaml`](./.vclusters/vc-kirdev/vcluster.yaml) (KSZK snapshot), [`.vclusters/vc2/vcluster.yaml`](./.vclusters/vc2/vcluster.yaml) (Kir-Dev managed).
- **Reference apps:** [`startsch/`](./startsch/) (Postgres + .NET + OTEL), [`ehk/`](./ehk/) & [`kir-dev.hu/`](./kir-dev.hu/) (Postgres + Garage S3 + Traefik middlewares), [`foodex/`](./foodex/) (multi-container), [`schpincer/`](./schpincer/) (PVC + VolSync + README), [`edenykolcsonzo/`](./edenykolcsonzo/) & [`impulzus/`](./impulzus/) (externally exposed Postgres via Cilium LB IPAM).
- **Infrastructure apps (Kustomize + Helm):** `argocd/`, `traefik/`, `cert-manager/`, `cnpg/`, `cnpg-barman-cloud-plugin/`, `garage-operator/`, `volsync/`, `kube-prometheus-stack/`, `loki/`, `tempo/`, `opentelemetry-collector/`, `monitoring/`.

## Conventions

- **New Kir-Dev apps:** Use cdk8s (`<app>/app.ts` default-exporting a cdk8s `App`, `<app>/versions.ts`, `<app>/renovate.ts`, and `<app>/README.md` referencing `../IAC_DEPLOYMENT_GUIDE.md` per `DOCUMENTATION_SPEC.md`).
- **Upstream charts / cluster infra:** Use `kustomization.yaml` with `helmCharts:` + `values.yaml` (Argo CD runs `kustomize --enable-helm`).
- **Manual secrets:** Use `manualSecret()` (creates an empty Secret with `argocd.argoproj.io/compare-options: IgnoreExtraneous`). Never commit real secrets.
- **Image pins in `versions.ts`:** Always keep `@sha256:<digest>` so Renovate's regex manager can update pinned digests.
- **PostgreSQL images:** Always pin the exact CNPG image tag (e.g., `ghcr.io/cloudnative-pg/postgresql:17.5`) so Barman backups remain restorable.
- **Renovate TypeScript files:** `.dev/renovate-config.ts` and `<app>/renovate.ts` are loaded by Node (via `bunx renovate@...`), so only use erasable TypeScript syntax (`import type`, no `enum`/`namespace`/parameter properties).
- **Formatting:** Prettier (`"trailingComma": "all"` in `package.json`).

## Commands

Enter `nix develop` if tools (`bun`, `k3d`, `kubectl`, `helm`, `vcluster`) aren't already on `PATH`.

```bash
# Setup (rerun cdk8s:import whenever cdk8s.yaml changes)
bun install --frozen-lockfile
bun run cdk8s:import

# Typecheck & formatting
bun run typecheck
bunx prettier --check <paths>

# Synthesize a cdk8s app (outputs to dist/<app>/)
bun run cdk8s:synth <app>
# Synthesize in Development mode (prod is default when ARGOCD_APP_SOURCE_REPO_URL is unset)
ARGOCD_APP_SOURCE_REPO_URL=git://local bun run cdk8s:synth <app>

# Render a Kustomize / Helm directory locally
kubectl kustomize --enable-helm <dir>/

# Local k3d + nested vCluster workflow (do NOT run if another agent owns k3d!)
bun run local-cluster:up
bun run local-cluster:sync   # pushes committed HEAD to in-cluster git-server and refreshes Argo CD
bun run local-cluster:down
```

## Critical Safety Rules

1. **NEVER touch production:** Never run `bun run bootstrap-prod`, never run mutating `kubectl`/`vcluster`/`helm` commands against `vc-kirdev` or `vc2` production contexts, and never merge PRs unless explicitly asked.
2. **Always set full resource requests AND limits on every container & initContainer:** Specify `cpu`, `memory`, and `ephemeral-storage` for both `requests` and `limits` (including inside Helm charts). Missing resources inherit `vc-kirdev`'s `1Gi` `ephemeral-storage` LimitRange default (burning quota) and cause Argo CD to panic in nested vClusters.
3. **Never add default-deny `NetworkPolicy` sets in `vc2`:** Cross-namespace peers break under nested vCluster translation (dropping DNS/ingress). Only add targeted ingress-allow `NetworkPolicy` objects for `LoadBalancer` Services (required to bypass KSZK's invisible default-deny ingress policy).
4. **Cilium LB IPAM for fixed IPs:** Use `lbipam.cilium.io/ips` + `lbipam.cilium.io/sharing-key` annotations, never `spec.loadBalancerIP` (`152.66.192.38` for Traefik, `152.66.192.36` for shared public Postgres).
5. **Respect `PodSecurityStandard: baseline`:** No privileged containers, `hostNetwork`, or `hostPath`.
