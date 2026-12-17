// https://github.com/kir-dev/impulzus
//
// https://impulzus.com
//
// The Impulzus Next.js app runs on Vercel; only its Postgres database lives
// here. The database is published on a fixed public IP because Vercel reaches
// it over the internet.

import * as kube from "../imports/k8s";
import * as environment from "../.dev/environment.ts";
import { POSTGRES_IMAGES, createBackblaze, createKirDevApp } from "../.dev/kir-dev-app.ts";

const production = environment.isProduction;

// Database backups live in their own Backblaze B2 bucket. The credentials are
// filled in manually in the generated `impulzus-backups-secrets` Secret
// (ACCESS_KEY_ID / ACCESS_SECRET_KEY).
const b2 = createBackblaze({
    endpoint: "https://s3.eu-central-003.backblazeb2.com",
    region: "eu-central-003",
    bucket: "impulzus-backups",
});

const app = createKirDevApp("impulzus", {
    namespace: "impulzus",
    createNamespace: true,
});

const db = app.addPostgres({
    image: POSTGRES_IMAGES.v18_6,
    // Keep the size of the old standalone PVC so the logical dump fits.
    size: "2Gi",
    // Exposed over the public internet to Vercel: reject plaintext connections server-side.
    requireTls: true,
    backup: production
        ? {
              provider: b2.withPrefix("postgres/"),
              schedule: "0 24 3 * * *",
              backblazeCredentialsSecret: "impulzus-backups-secrets",
          }
        : false,
});

// The host cluster applies a default-deny ingress policy to pods in the shared
// `vc2` namespace. Allow external TCP 5432 ONLY to the writable primary pod
// (matching the LoadBalancer Service selector): Vercel serverless functions do
// not have static egress IPs, so `from` cannot be CIDR-restricted; server-side
// TLS (`requireTls: true` -> `hostssl` + `hostnossl reject`) protects credentials
// and data in transit.
new kube.KubeNetworkPolicy(app.scope, "allow-postgres", {
    metadata: { name: "allow-postgres", labels: app.labels },
    spec: {
        podSelector: {
            matchLabels: {
                "cnpg.io/cluster": db.clusterName,
                "cnpg.io/instanceRole": "primary",
            },
        },
        policyTypes: ["Ingress"],
        ingress: [
            {
                ports: [
                    {
                        protocol: "TCP",
                        port: kube.IntOrString.fromNumber(5432),
                    },
                ],
            },
        ],
    },
});

// Allow internal CNPG cluster traffic (replication on 5432, operator API on
// 8000 from cnpg-system, Prometheus metrics on 9187 from monitoring) on all DB
// pods so selecting the cluster with NetworkPolicies never blocks management.
new kube.KubeNetworkPolicy(app.scope, "allow-postgres-internal", {
    metadata: { name: "allow-postgres-internal", labels: app.labels },
    spec: {
        podSelector: { matchLabels: { "cnpg.io/cluster": db.clusterName } },
        policyTypes: ["Ingress"],
        ingress: [
            {
                from: [{ podSelector: { matchLabels: { "cnpg.io/cluster": db.clusterName } } }],
                ports: [{ protocol: "TCP", port: kube.IntOrString.fromNumber(5432) }],
            },
            {
                from: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "cnpg-system" } } }],
                ports: [{ protocol: "TCP", port: kube.IntOrString.fromNumber(8000) }],
            },
            {
                from: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "monitoring" } } }],
                ports: [{ protocol: "TCP", port: kube.IntOrString.fromNumber(9187) }],
            },
        ],
    },
});

// CloudNativePG only creates ClusterIP Services. Expose the writable primary
// through a dedicated LoadBalancer Service: the external port stays 8085 (as
// with the old Helm release) while targeting Postgres on 5432.
//
// The IP is allocated by Cilium LB IPAM in the host cluster, so it must be
// requested through the annotation rather than `spec.loadBalancerIP`.
// `sharing-key` must match the old release's key so the address can be moved.
new kube.KubeService(app.scope, "impulzus-db-public", {
    metadata: {
        name: "impulzus-db",
        labels: {
            ...app.labels,
            "app.kubernetes.io/component": "database",
        },
        annotations: {
            "lbipam.cilium.io/ips": "152.66.192.36",
            "lbipam.cilium.io/sharing-key": "kir-sharing-key",
        },
    },
    spec: {
        type: "LoadBalancer",
        selector: {
            "cnpg.io/cluster": db.clusterName,
            "cnpg.io/instanceRole": "primary",
        },
        ports: [
            {
                name: "postgres",
                port: 8085,
                protocol: "TCP",
                targetPort: kube.IntOrString.fromNumber(5432),
            },
        ],
    },
});

export default app.build();
