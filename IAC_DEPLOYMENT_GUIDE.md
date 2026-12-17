# IaC / GitOps Deployment & Operations Guide

Common deployment and operations runbook for Kir-Dev applications managed via Infrastructure as Code (Argo CD GitOps) in this repository.

Apps deployed here **should link to this guide** instead of repeating generic Argo CD steps in their own `README.md` (see [`DOCUMENTATION_SPEC.md`](./DOCUMENTATION_SPEC.md)). Put only app-specific details—manual secrets, migrations, first-time cutover, maintenance, and quirks—in `<app>/README.md`.

---

## How deployments work

- The `main` branch of `kir-dev/k8s` is the single source of truth for the production cluster (`vc2` nested inside `vc-kirdev` at KSZK).
- [`application-set/app.ts`](./application-set/app.ts) automatically creates an Argo CD `Application` for every top-level directory whose name does not start with `.`, synced with `prune: true`, `selfHeal: true`, `ServerSideApply=true`, and `CreateNamespace=true`.
- Argo CD renders each directory based on its contents:
  - `app.ts` → synthesized with the `cdk8s` Config Management Plugin (`bun run cdk8s:synth <app>`).
  - `kustomization.yaml` → built with `kubectl kustomize --enable-helm`.
  - plain `.yaml` files → applied directly.

---

## Regular application releases (via Renovate)

1. Merge your changes to the application repository's default branch.
2. The app repo's GitHub Actions workflow builds and pushes the container image (typically `ghcr.io/kir-dev/<app>`) and runs `bun run renovate <app>` against this repo.
3. `kir-dev-bot` opens or updates a PR bumping `<app>/versions.ts` with the new image tag and `@sha256:...` digest.
4. Review and merge the Renovate PR. Argo CD automatically detects the commit on `main` and rolls out the new image.

> [!NOTE]
> Always keep the `@sha256:...` digest on image references in `versions.ts`. Renovate's regex manager requires an existing digest when `pinDigests: true` is enabled.

---

## Infrastructure & configuration changes

1. Edit `<app>/app.ts` (or Kustomize/YAML manifests).
2. Validate locally before opening a PR:
   ```bash
   bun install --frozen-lockfile
   bun run cdk8s:import
   bun run typecheck
   bun run cdk8s:synth <app>
   # For Kustomize/Helm directories:
   kubectl kustomize --enable-helm <app>/ > /dev/null
   ```
   To test end-to-end against a local k3d + nested vCluster stack, see [Running locally](./README.md#running-locally).
3. Open a PR, get it reviewed, and merge to `main`. Argo CD reconciles the change automatically.

---

## Connecting to the production cluster (`vc2`)

From a `kubectl` context pointing at `vc-kirdev`:

```bash
vcluster connect vc2 -n vc2
```

All commands below assume your active `kubectl` context is `vc2`.

---

## Managing manual secrets

Real secret values are **never** committed to Git; store them on the [Simonyi Wiki](https://wiki.simonyi.bme.hu).

- Secrets declared with `manualSecret()` (or empty `Secret` manifests) are created empty by Argo CD with `argocd.argoproj.io/compare-options: IgnoreExtraneous`, so Argo CD preserves keys populated out-of-band.
- On a first-time deploy, pods referencing required manual secrets remain in `CreateContainerConfigError` until the keys are filled in.
- Populate or rotate keys with `kubectl patch` (check `<app>/README.md` or `<app>/app.ts` for the exact secret and key names):
  ```bash
  kubectl -n <app> patch secret <secret-name> --type merge \
    -p '{"stringData":{"KEY_NAME":"value"}}'
  ```
- Restart affected Deployments so pods pick up updated environment variables:
  ```bash
  kubectl -n <app> rollout restart deployment/<deployment-name>
  ```

---

## Verifying rollouts & troubleshooting

```bash
# Check pod, ingress, and TLS certificate status
kubectl -n <app> get pods,ingress,certificate

# Watch a Deployment rollout
kubectl -n <app> rollout status deployment/<deployment-name>

# Stream application logs
kubectl -n <app> logs -f deployment/<deployment-name>

# Force Argo CD to re-read Git immediately (optional)
kubectl -n argocd annotate application <app> argocd.argoproj.io/refresh=normal --overwrite
```

---

## DNS & TLS

- Point the application's DNS `A` record to Traefik's public IP in `vc2`: **`152.66.192.38`**.
- `cert-manager` automatically issues and renews Let's Encrypt TLS certificates once DNS points to the cluster.
- To test HTTPS routing before switching DNS (use `-k` because the certificate cannot be issued until DNS resolves):
  ```bash
  curl -k --resolve <hostname>:443:152.66.192.38 https://<hostname>/
  ```

---

## Backups & disaster recovery

- **PostgreSQL (CloudNativePG + Barman → Backblaze B2):**
  - Check backup status:
    ```bash
    kubectl -n <app> get cluster,backups.postgresql.cnpg.io
    ```
  - Always pin the exact PostgreSQL image version in `app.ts`; Barman backups require the same major version to restore.
  - To restore from the latest backup, set `restore: "latest"` on `addPostgres(...)` when bootstrapping a fresh CNPG `Cluster` (recovery only runs on cluster creation; see `startsch/app.ts` for an example).
- **Persistent volumes & Garage S3 (VolSync + restic → Backblaze B2):**
  - Check sync status:
    ```bash
    kubectl -n <app> get replicationsource
    ```
  - Follow the backup/restore state machine and caveats in [`backup.md`](./backup.md).

---

## Rollbacks

- Revert the offending commit or Renovate PR on `main` (`git revert <sha>` or GitHub's **Revert** button). Argo CD automatically rolls back the manifests and image tag.
- **Database migrations are not reverted automatically.** Check the app's own `README.md` before rolling back across a schema change.
