# Kir-Dev Kubernetes configuration and deployment documentation

This repo contains our Kubernetes configuration
deployed following GitOps principles using Argo CD,
and documentation for deploying our other projects.


## Documentation

- Documentation specification: [`DOCUMENTATION_SPEC.md`](./DOCUMENTATION_SPEC.md)
- Common IaC / GitOps deployment & operations guide: [`IAC_DEPLOYMENT_GUIDE.md`](./IAC_DEPLOYMENT_GUIDE.md)
- `createKirDevApp` DSL notes: [`kir-dev-app.md`](./kir-dev-app.md)
- VolSync / Garage backup & disaster recovery notes: [`backup.md`](./backup.md)
- AI / contributor quick reference: [`AGENTS.md`](./AGENTS.md)

## Running locally

This setup requires installing quite a few tools:
[docker](https://docs.docker.com/engine/install/),
[kubectl](https://kubernetes.io/docs/tasks/tools/#kubectl),
[bun](https://bun.com/docs/installation),
[k3d](https://k3d.io/stable/#installation),
[helm](https://helm.sh/docs/intro/install),
and [vcluster](https://www.vcluster.com/install).
The recommended way is to:
- [install the Nix package manager](https://nixos.org/download/#download-nix),
- [install Docker](https://docs.docker.com/engine/install/),
- then `nix develop` in the repo root to enter a shell with all the necessary tools:

```bash
git clone https://github.com/kir-dev/k8s
cd k8s

# enter the nix dev shell (if using nix)
nix develop

# install JS dependencies,
# rerun anytime dependencies in package.json change!
bun install

# install Kubernetes Custom Resource Definitions so that they are usable through TypeScript,
# rerun anytime cdk8s.yaml changes!
bun run cdk8s:import

# creates a k3d cluster very similar to prod
bun run local-cluster:up

# update the local config, commit!,
# then run this to push your changes to the local cluster
bun run local-cluster:sync

# delete the local k3d cluster
bun run local-cluster:down
```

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

KSZK has a Kubernetes cluster with 7 worker nodes. `vc-kirdev` is Kir-Dev's vCluster inside that. `vc2` is a nested vCluster inside `vc-kirdev`.

- A snapshot of `vc-kirdev`'s config is in [`./.vclusters/vc-kirdev/vcluster.yaml`](./.vclusters/vc-kirdev/vcluster.yaml). It might be outdated and differ from the live config.
- `vc2`'s config is [`./.vclusters/vc2/vcluster.yaml`](./.vclusters/vc2/vcluster.yaml). It is managed by Kir-Dev and is up to date.

#### Hidden host-cluster policies, limits, and nested-vCluster caveats

Several policies and defaults are enforced by the root KSZK cluster or `vc-kirdev` and are **not visible from inside `vc2`**:

- **Default cross-vCluster `NetworkPolicy` (invisible inside vCluster):**
  The root KSZK cluster restricts pods to only be reachable from inside their own vCluster by default (otherwise workloads would be reachable from the dormitory network). Any workload exposed externally via a `LoadBalancer` Service (e.g., Traefik or publicly exposed Postgres clusters such as `edenykolcsonzo` / `impulzus`) **must** define an ingress `NetworkPolicy` explicitly allowing traffic on its target port(s).
- **Cross-namespace `NetworkPolicy` translation caveat in nested vClusters:**
  Although both `vc-kirdev` and `vc2` enable `sync.toHost.networkPolicies`, workloads are synced through two nested vCluster layers (`-x-vc2-x-vc2-x-vc-kirdev`). Only rules whose peer is a `podSelector` in the **same namespace** reliably survive translation to the host cluster; rules targeting other namespaces (such as DNS in `kube-system`, Traefik ingress, or external egress under a default-deny policy) are lost or fail to match. **Do not** attach default-deny `NetworkPolicy` sets to apps in `vc2`—only use targeted ingress-allow `NetworkPolicy` objects for `LoadBalancer`-exposed services.
- **Hidden `LimitRange` (1GiB `ephemeral-storage` default) and mandatory resource requests/limits:**
  `vc-kirdev` enforces a `LimitRange` that injects default limits (`cpu: 1`, `memory: 1Gi`, **`ephemeral-storage: 1Gi`**) and default requests (`cpu: 100m`, `memory: 128Mi`, `ephemeral-storage: 40Mi`) on any container that omits them. Always set explicit `cpu`, `memory`, and `ephemeral-storage` **requests and limits** on every container and initContainer (including those generated by Helm charts!):
  1. The `1Gi` `ephemeral-storage` default quickly exhausts our `vc-kirdev` `ResourceQuota` (set `requests.ephemeral-storage: "0"` and an explicit `limits.ephemeral-storage` such as `200Mi`–`500Mi`).
  2. In nested vClusters, host-injected `LimitRange` defaults are not cleanly reflected back into `vc2`, causing Argo CD's controller to panic (`assignment to entry in nil map`) when reconciling containers with missing resource specs.
- **Hidden `ResourceQuota` and `PodSecurityStandard` (`baseline`):**
  `vc-kirdev` enforces a cluster-wide `ResourceQuota` (100 CPU, 80Gi RAM, 40Gi/100Gi ephemeral-storage, 1000Gi total PVC storage across `memory-ssd` 300Gi / `memory-ssd-rwx` 300Gi / `node-local-zfs` 200Gi / `memory-hdd` 500Gi, 200 pods, 16 LoadBalancers, 17 NodePorts, 400 Services/Secrets/ConfigMaps/Endpoints). `vc2`'s own `resourceQuota` is disabled, so quota rejections come from `vc-kirdev` and are not visible in `vc2`. Both `vc-kirdev` and `vc2` enforce `podSecurityStandard: baseline` (privileged containers, `hostNetwork`, `hostPath`, etc. are rejected).
- **LoadBalancer IP allocation (Cilium LB IPAM):**
  Fixed public IPs are allocated by Cilium LB IPAM on the host cluster via Service annotations—**not** `spec.loadBalancerIP`:
  - `lbipam.cilium.io/ips: "<ip>"`
  - `lbipam.cilium.io/sharing-key: "<key>"` (required when multiple Services share one IP, e.g., Traefik's TCP + UDP 443 Services for HTTP/3 or multiple public Postgres Services on distinct ports).
  - Current fixed IPs:
    - `152.66.192.38` (`sharing-key: traefik`) — Traefik HTTP/HTTPS/HTTP3 ingress.
    - `152.66.192.36` (`sharing-key: kir-sharing-key`) — shared IP for externally exposed Postgres databases (one TCP port per app).
- **Metrics-server & cluster monitoring caveats:**
  - `integrations.metricsServer.enabled: true` is enabled in both `vc-kirdev` and `vc2` (`vc2` routes its `APIService` through `default/kubernetes:443`), proxying metrics from the root cluster through two nested vCluster layers rather than running a standalone `metrics-server` inside `vc2`.
  - Host-level control-plane and node components (`node-exporter`, `kube-controller-manager`, `kube-etcd`, `kube-proxy`, `kube-scheduler`) do not exist inside `vc2` and are disabled in `kube-prometheus-stack` (enabling them also creates synced label values that can exceed Kubernetes's 63-character limit).
  - Syncing host `ingressClasses`, `runtimeClasses`, and `priorityClasses` is disabled in both vClusters; `storageClasses`, `volumeSnapshotClasses`, `nodes` (`clearImageStatus: true`), `events`, and `toHost` `networkPolicies` / `volumeSnapshots` / `volumeSnapshotContents` are synced.
- **Available StorageClasses (production):**
  - `memory-ssd`: Ceph RBD SSD network storage (default for most apps).
  - `memory-ssd-rwx`: Ceph RBD ReadWriteMany SSD network storage.
  - `memory-hdd`: Ceph RBD HDD network storage (cheaper, slower; e.g. Loki).
  - `node-local-zfs`: Node-local NVMe/SSD (fastest, but unavailable if that node goes down).
