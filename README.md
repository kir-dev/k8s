# Kir-Dev Kubernetes configuration and deployment documetation

This repo contains our Kubernetes configuration
deployed following GitOps principles using Argo CD,
and documentation for deploying our other projects.


## Documentation specification

The documentation specification can be found in [`DOCUMENTATION_SPEC.md`](https://github.com/kir-dev/k8s/blob/main/DOCUMENTATION_SPEC.md)

## Running locally

This repository is Nix-first: `flake.nix` pins the full toolchain (`kubectl`, `helm`, `k3d`, `vcluster`, `bun`, `nodejs`, `typescript`, `kubeconform`, `argocd`, `k9s`, `yq`, `jq`, etc.) so local machines and GitHub Actions CI never drift.

Prerequisites:
- [Nix](https://nixos.org/download/#download-nix) (with flakes enabled)
- [Docker](https://docs.docker.com/engine/install/) (only needed when running the local `k3d` cluster)

```bash
git clone https://github.com/kir-dev/k8s
cd k8s

# Option A: run tasks directly via Nix apps (no manual shell setup needed)
nix flake check               # fast offline checks (Nix lint/fmt, YAML, repo structure, TS syntax)
nix run .#validate            # full validation (typecheck, cdk8s synth, resource limits, kubeconform, kustomize/helm)
nix run .#validate -- --fast  # skip Kustomize/Helm rendering for faster iteration
nix run .#local-up            # create a local k3d + nested vCluster + ArgoCD setup
nix run .#local-sync          # push committed HEAD to the local cluster and refresh ArgoCD
nix run .#local-down          # delete the local k3d cluster

# Option B: enter the Nix dev shell (or run `direnv allow` to auto-load via .envrc)
nix develop

# install JS dependencies (rerun anytime package.json changes)
bun install

# generate Kubernetes CRD TypeScript bindings (rerun anytime cdk8s.yaml changes)
bun run cdk8s:import

# typecheck / synthesize / manage the local cluster
bun run typecheck
bun run cdk8s:synth <app-name>
bun run local-cluster:up
bun run local-cluster:sync
bun run local-cluster:down
```

Available Nix commands (`nix flake show` lists all of them):
- `nix develop` — shell with all Kubernetes, cdk8s, YAML, and Nix tools
- `nix flake check` — pure offline checks (Nix formatting/linting, GitHub Actions lint, YAML lint, repo structure, TypeScript syntax)
- `nix fmt` — format `flake.nix` with `nixfmt`
- `nix run .#import` — `bun install --frozen-lockfile` + `bun run cdk8s:import`
- `nix run .#synth [app ...]` — synthesize one or all cdk8s apps into `dist/`
- `nix run .#typecheck` — install deps/imports and run `tsc --noEmit`
- `nix run .#validate [-- --fast]` — run the same full validation pipeline as CI
- `nix run .#local-up` / `.#local-sync` / `.#local-down` — manage the local k3d cluster
- `nix run .#bootstrap-prod` — bootstrap production `vc2`, ArgoCD, and `ApplicationSet`
- `nix run .#renovate -- <app-name>` — run Renovate for a single app

If you encounter any issues, [open a GitHub issue](https://github.com/kir-dev/k8s/issues/new),
so that others won't have to run into them again.

## Adding a new app

Create a new directory containing

- a cdk8s app:
  - `app.ts`:
    ```ts
    import { versions } from "./versions.ts";
    import * as kube from "../imports/k8s";
    import * as environment from "../.dev/environment.ts";
    import * as cnpg from "../imports/postgresql.cnpg.io.ts";
    class MyApp extends Chart {
        constructor(scope: Construct, id: string) {
            super(scope, id);
            new cnpg.Cluster(this, /*...*/);
            new kube.KubeDeployment(this, /*...*/);
            /*...*/
        }
    }
    const app = new App();
    new MyApp(app, "myapp");
    export default app;
    // or use singletonApp()
    // TODO
    ```
  - `renovate.ts`:
    ```ts
    import { appConfig } from "../.dev/renovate-config.ts";
    export default appConfig("myapp");
    ```
  - `versions.ts`:
    ```ts
    export const versions = {
        image: "ghcr.io/kir-dev/myapp:0.0.1@sha256:aaaaaaaaaaaaaa",
    };
    ```
- or `.yaml` files defining Kubernetes resources,
- or a `kustomization.yaml`.
    - You can use
      [`helmCharts:`](https://kubectl.docs.kubernetes.io/references/kustomize/builtins/#_helmchartinflationgenerator_)
      to install Helm charts. Set values either using `valuesInline:` or by creating a `values.yaml` and referencing it
      using `valuesFile:`.

ArgoCD checks each top-level directory except the ones starting with a `.`. If it sees `kustomization.yaml`, it
`kubectl apply --kustomize`s it, otherwise it applies `.yaml` files using `kubectl apply`.

> [!IMPORTANT]
> Ensure that every single deployment/pod has CPU/memory/ephemeral-storage requests/limits specified (even for resources created by a Helm chart!).
> Missing it anywhere causes ArgoCD to crash due to a bug with nested vClusters.

## Notes

- Some Helm charts put CRDs into `templates/` instead `crds/` so `includeCRDs: true/false` in `kustomization.yaml` has
  no effect
- Some Helm charts include a schema for `values.yaml`. https://artifacthub.io shows whether there is one.
    - To get code completion, put a
      ```yaml
      # yaml-language-server: $schema=https://.../values.schema.json
      ```
      at the top of the `values.yaml`. Find the `values.schema.json` file in the chart's GitHub repository, then press
      the *Raw* button to get a link.
- Set `resources.{limits,requests}.ephemeral-storage`, as the default (1GiB) uses up too much of our quota.
- Always specify the Postgres image version for CNPG `Cluster`s, otherwise backups can't be restored due to the version
  mismatch
- Don't forget `database`/`owner` fields when restoring a CNPG DB from a backup

## Documentation links

- ArgoCD `Application` resource reference: https://argo-cd.readthedocs.io/en/stable/user-guide/application-specification/
- Manage Argo CD Using Argo CD:
  https://argo-cd.readthedocs.io/en/stable/operator-manual/declarative-setup/#manage-argo-cd-using-argo-cd
- `kustomization.yaml` documentation: https://kubectl.docs.kubernetes.io/references/kustomize/kustomization/
- KSZK vCluster docs: https://git.sch.bme.hu/kszk/sysadmin/k8s/vcluster-docs

## Production cluster

`vc-kirdev` vCluster at [KSZK](https://kszk.bme.hu). This repo is deployed into a `vc2` vCluster inside `vc-kirdev`.

### Bootstrapping the production cluster

Given `kubectl config current-context` == `vc-kirdev`, the following installs the inner vCluster, Argo CD, and the ApplicationSet.

```bash
bun install
bun run bootstrap-prod
```

### Updating the `vc2` vCluster

```sh
vcluster create --upgrade vc2 -n vc2 -f .vclusters/vc2/vcluster.yaml
```

### Production cluster notes

KSZK has a Kubernetes cluster with 7 worker nodes. `vc-kirdev` is Kir-Dev's vCluster inside that. `vc2` is a vCluster inside `vc-kirdev`.

A snapshot of `vc-kirdev`'s config is in `./.vclusters/vc-kirdev/vcluster.yaml`. It might be outdated and differ from the live config.

`vc2`'s config is `./.vclusters/vc-kirdev/vcluster.yaml`. It is managed by Kir-Dev and is up to date.

The root KSZK cluster has some defaults that can cause problems:
- There is a NetworkPolicy that limits resources to only be reachable inside their own vCluster by default.
  This is needed, otherwise all resources would be reachable from anyone on the dormitory's network.
  This policy is not visible from inside the vCluster.
