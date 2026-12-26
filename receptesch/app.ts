// https://github.com/kir-dev/Receptesch
//
// https://receptesch.sch.bme.hu
//
// Maintainer: Bácsi Miklós
//
// Spring Boot (Kotlin) backend (Postgres via CloudNativePG + Flyway, uploads
// on a persistent volume) + Vite/React SPA served by unprivileged Nginx.
// Both share `receptesch.sch.bme.hu` via path-based Traefik routing so session
// cookies stay same-origin and `/actuator` remains internal.

import * as traefik from "../imports/traefik.io.ts";
import * as environment from "../.dev/environment.ts";
import { createBackblaze, createKirDevApp, manualSecret } from "../.dev/kir-dev-app.ts";
import { versions } from "./versions.ts";

const production = environment.environment == "Production";

// Dedicated Backblaze B2 bucket: CNPG/Barman DB backups under `postgres/`,
// VolSync/restic backups of the uploads volume under `restic/`.
const b2 = createBackblaze({
    endpoint: "https://s3.eu-central-003.backblazeb2.com",
    region: "eu-central-003",
    bucket: "receptesch-backups",
});

const app = createKirDevApp("receptesch", {
    namespace: "receptesch",
    createNamespace: true,
});

const db = app.addPostgres({
    image: "ghcr.io/cloudnative-pg/postgresql:17.5",
    instances: production ? 2 : 1,
    backup: production
        ? {
              provider: b2.withPrefix("postgres/"),
              schedule: "0 40 3 * * *",
          }
        : false,
});

// AuthSCH credentials are filled in by hand in the generated `receptesch-secrets`
// Secret. `RECEPTESCH_ADMIN_IDS` (optional comma-separated AuthSCH UUIDs) can be
// set there too to bootstrap initial admins on first login.
const backend = app.addDocker({
    name: "receptesch-backend",
    labels: { ...app.labels, "app.kubernetes.io/component": "backend" },
    image: versions.backend,
    imagePullPolicy: "Always",
    env: {
        RECEPTESCH_AUTHSCH_ID: production ? manualSecret() : "local-development",
        RECEPTESCH_AUTHSCH_KEY: production ? manualSecret() : "local-development",
        RECEPTESCH_ADMIN_IDS: manualSecret({ optional: true }),
        RECEPTESCH_BASEURL: "https://receptesch.sch.bme.hu/",
        RECEPTESCH_FRONTEND_URL: "https://receptesch.sch.bme.hu",
        RECEPTESCH_DATA_SOURCE: db.jdbcUri,
        SPRING_DATASOURCE_USERNAME: db.user,
        SPRING_DATASOURCE_PASSWORD: db.password,
        RECEPTESCH_UPLOAD_DIR: "/data/uploads",
        SERVER_FORWARD_HEADERS_STRATEGY: "native",
    },
    volumes: [
        {
            // Cover images uploaded via `/api/recipes/{id}/image` and served from `/api/uploads/**`.
            name: "uploads",
            mountPath: "/data/uploads",
            size: "2Gi",
            backup: production
                ? {
                      provider: b2.withPrefix("restic/"),
                      schedule: "55 3 * * *",
                  }
                : false,
        },
    ],
    startupProbe: { path: "/actuator/health/readiness", periodSeconds: 5, timeoutSeconds: 3, failureThreshold: 60 },
    readinessProbe: { path: "/actuator/health/readiness", periodSeconds: 10, timeoutSeconds: 3, failureThreshold: 3 },
    livenessProbe: { periodSeconds: 20, timeoutSeconds: 3, failureThreshold: 6 },
    resources: {
        limits: { cpu: "1000m", memory: "1Gi", "ephemeral-storage": "500Mi" },
        requests: { cpu: "100m", memory: "512Mi", "ephemeral-storage": "0" },
    },
});

backend.port(8080);

const frontend = app.addDocker({
    name: "receptesch-frontend",
    labels: { ...app.labels, "app.kubernetes.io/component": "frontend" },
    image: versions.frontend,
    imagePullPolicy: "Always",
    replicas: production ? 2 : 1,
    startupProbe: { path: "/healthz", periodSeconds: 5, timeoutSeconds: 3, failureThreshold: 15 },
    readinessProbe: { path: "/healthz", periodSeconds: 10, timeoutSeconds: 3, failureThreshold: 3 },
    livenessProbe: { periodSeconds: 20, timeoutSeconds: 3, failureThreshold: 6 },
    resources: {
        limits: { cpu: "200m", memory: "128Mi", "ephemeral-storage": "100Mi" },
        requests: { cpu: "20m", memory: "32Mi", "ephemeral-storage": "0" },
    },
});

const frontendHttp = frontend.port(8080);

// Primary DNS entry (`receptesch.sch.bme.hu`, managed by KSZK -> 152.66.192.38).
// `/actuator` is intentionally omitted here so probes hit the pod directly while
// external traffic never reaches actuator endpoints.
app.publish("receptesch.sch.bme.hu", {
    paths: [
        { path: "/api", pathType: "Prefix", service: "receptesch-backend", port: "http" },
        { path: "/oauth2", pathType: "Prefix", service: "receptesch-backend", port: "http" },
        { path: "/login/oauth2", pathType: "Prefix", service: "receptesch-backend", port: "http" },
        { path: "/logout", pathType: "Prefix", service: "receptesch-backend", port: "http" },
        { path: "/", pathType: "Prefix", service: "receptesch-frontend", port: "http" },
    ],
});

// Permanent redirect from the old `receptesch.kir-dev.hu` domain to
// `https://receptesch.sch.bme.hu`. Uses its own Ingress + TLS secret so
// cert-manager issues its certificate independently of the primary cert.
new traefik.Middleware(app.scope, "redirect-to-primary", {
    metadata: { name: "redirect-to-primary", labels: app.labels },
    spec: {
        redirectRegex: {
            regex: "^https?://receptesch\\.kir-dev\\.hu(?::\\d+)?(.*)",
            replacement: "https://receptesch.sch.bme.hu${1}",
            permanent: true,
        },
    },
});

frontendHttp.publish("receptesch.kir-dev.hu", {
    name: "receptesch-kir-dev-hu",
    middlewares: ["receptesch-redirect-to-primary@kubernetescrd"],
});

export default app.build();
