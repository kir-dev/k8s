import { ApplicationSet, AppProject } from "../imports/argoproj.io";
import * as environment from "../.dev/environment.ts";
import { singletonApp } from "../.dev/cdk8s-utils.ts";

// Top-level directories that manage cluster-wide platform operators/infrastructure
// and therefore need cluster-scoped resources (CRDs, ClusterRoles, Webhooks, etc.).
const PLATFORM_APPS = [
    "application-set",
    "argocd",
    "cert-manager",
    "cnpg",
    "cnpg-barman-cloud-plugin",
    "garage-operator",
    "kube-prometheus-stack",
    "loki",
    "monitoring",
    "opentelemetry-collector",
    "tempo",
    "traefik",
    "volsync",
] as const;

const PLATFORM_NAMESPACES = [
    "argocd",
    "cert-manager",
    "cnpg-system",
    "garage-operator",
    "monitoring",
    "traefik",
    "volsync-system",
] as const;

const platformListExpr = PLATFORM_APPS.map((name) => `"${name}"`).join(" ");

export default singletonApp({ namespace: "argocd" }, (scope) => {
    // Scoped project for cluster platform components (operators, ingress, monitoring, Argo CD).
    new AppProject(scope, "platform-project", {
        metadata: { name: "platform" },
        spec: {
            description: "Cluster platform operators, ingress, monitoring, and GitOps controllers",
            sourceRepos: [environment.k8sRepoUrl],
            destinations: [
                // Applications in ApplicationSet omit `destination.namespace` (every manifest
                // declares its own namespace); Argo CD still validates each resource's namespace
                // against the explicit allowlist below.
                { name: "in-cluster", namespace: "" },
                ...PLATFORM_NAMESPACES.map((namespace) => ({ name: "in-cluster", namespace })),
                // kube-prometheus-stack manages Service/ks-coredns in kube-system.
                { name: "in-cluster", namespace: "kube-system" },
                // Helm subcharts without explicit metadata.namespace (e.g. loki-minio / volsync
                // under Kustomize helmCharts) may target the default namespace.
                { name: "in-cluster", namespace: "default" },
            ],
            clusterResourceWhitelist: [
                { group: "", kind: "Namespace" },
                { group: "apiextensions.k8s.io", kind: "CustomResourceDefinition" },
                { group: "rbac.authorization.k8s.io", kind: "ClusterRole" },
                { group: "rbac.authorization.k8s.io", kind: "ClusterRoleBinding" },
                { group: "admissionregistration.k8s.io", kind: "MutatingWebhookConfiguration" },
                { group: "admissionregistration.k8s.io", kind: "ValidatingWebhookConfiguration" },
                { group: "networking.k8s.io", kind: "IngressClass" },
                { group: "gateway.networking.k8s.io", kind: "GatewayClass" },
                { group: "cert-manager.io", kind: "ClusterIssuer" },
            ],
            namespaceResourceWhitelist: [{ group: "*", kind: "*" }],
        },
    });

    // Least-privilege project for Kir-Dev application workloads:
    // - Only our k8s repo as source.
    // - Cannot target system/platform namespaces.
    // - Only cluster-scoped resource allowed is Namespace.
    // - Cannot create Argo CD resources, RBAC Roles/RoleBindings, or tamper with Quotas/LimitRanges.
    new AppProject(scope, "apps-project", {
        metadata: { name: "apps" },
        spec: {
            description: "Kir-Dev application workloads",
            sourceRepos: [environment.k8sRepoUrl],
            destinations: [
                { name: "in-cluster", namespace: "!kube-system" },
                { name: "in-cluster", namespace: "!kube-public" },
                { name: "in-cluster", namespace: "!kube-node-lease" },
                { name: "in-cluster", namespace: "!default" },
                ...PLATFORM_NAMESPACES.map((namespace) => ({ name: "in-cluster", namespace: `!${namespace}` })),
                { name: "in-cluster", namespace: "*" },
            ],
            clusterResourceWhitelist: [{ group: "", kind: "Namespace" }],
            namespaceResourceBlacklist: [
                { group: "argoproj.io", kind: "*" },
                { group: "rbac.authorization.k8s.io", kind: "*" },
                { group: "", kind: "ResourceQuota" },
                { group: "", kind: "LimitRange" },
            ],
        },
    });

    new ApplicationSet(scope, "application-set", {
        metadata: {
            name: "apps",
        },
        spec: {
            goTemplate: true,
            goTemplateOptions: ["missingkey=error"],
            generators: [
                {
                    git: {
                        repoUrl: environment.k8sRepoUrl,
                        revision: environment.k8sRepoRevision ?? "HEAD",
                        directories: [
                            // include all directories
                            {
                                path: "*",
                            },
                            // exclude .directories
                            {
                                path: ".*",
                                exclude: true,
                            },
                        ],
                    },
                },
            ],
            template: {
                metadata: {
                    name: "{{.path.basename}}",
                    // Delete the resources created by an Application when it's deleted
                    // https://argo-cd.readthedocs.io/en/stable/user-guide/app_deletion/#about-the-deletion-finalizer
                    finalizers: ["resources-finalizer.argocd.argoproj.io"],
                },
                spec: {
                    project: `{{ if has .path.basename (list ${platformListExpr}) }}platform{{ else }}apps{{ end }}`,
                    source: {
                        repoUrl: environment.k8sRepoUrl,
                        targetRevision: environment.k8sRepoRevision,
                        path: "{{.path.path}}",
                    },
                    destination: { name: "in-cluster" },
                    syncPolicy: {
                        automated: {
                            prune: true,
                            selfHeal: true,
                        },
                        syncOptions: ["ServerSideApply=true", "CreateNamespace=true", "ApplyOutOfSyncOnly=true"],
                    },
                },
            },
        },
    });
});
