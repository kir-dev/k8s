export type Environment = "Development" | "Production";

export const PRODUCTION_REPO_URL = "https://github.com/kir-dev/k8s";
export const DEV_REPO_URL = "git://git-server.argocd.svc.cluster.local:9418/k8s.git";

/** Canonicalize Git repo URLs so benign differences (`.git`, trailing `/`, case, SSH vs HTTPS) match reliably. */
function canonicalizeRepoUrl(url: string): string {
    const trimmed = url.trim().replace(/\/+$/, "").replace(/\.git$/i, "");
    const scpMatch = /^git@([^:]+):(.+)$/i.exec(trimmed);
    const normalized = scpMatch ? `ssh://git@${scpMatch[1]}/${scpMatch[2]}` : trimmed;
    try {
        const parsed = new URL(normalized);
        const auth = parsed.username ? `${parsed.username.toLowerCase()}@` : "";
        return `${parsed.protocol.toLowerCase()}//${auth}${parsed.host.toLowerCase()}${parsed.pathname.toLowerCase()}`;
    } catch {
        return normalized.toLowerCase();
    }
}

const PRODUCTION_REPO_CANONICAL = new Set([
    canonicalizeRepoUrl(PRODUCTION_REPO_URL),
    canonicalizeRepoUrl("ssh://git@github.com/kir-dev/k8s"),
]);

const DEV_REPO_CANONICAL = new Set([canonicalizeRepoUrl(DEV_REPO_URL)]);

export function resolveEnvironment(
    rawRepoUrl: string | undefined,
    rawOverride: string | undefined,
): { environment: Environment; k8sRepoUrl: string } {
    let explicitEnv: Environment | undefined;
    if (rawOverride !== undefined && rawOverride !== "") {
        if (rawOverride !== "Production" && rawOverride !== "Development") {
            throw new Error(`Invalid KIRDEV_ENV="${rawOverride}": expected "Production" or "Development".`);
        }
        explicitEnv = rawOverride;
    }

    // No repo URL (e.g. `bootstrap-prod` or local `cdk8s:synth`): fail closed to Production
    // unless `KIRDEV_ENV=Development` was explicitly requested.
    if (!rawRepoUrl) {
        const env: Environment = explicitEnv ?? "Production";
        return {
            environment: env,
            k8sRepoUrl: env === "Development" ? DEV_REPO_URL : PRODUCTION_REPO_URL,
        };
    }

    const canonical = canonicalizeRepoUrl(rawRepoUrl);
    if (PRODUCTION_REPO_CANONICAL.has(canonical)) {
        if (explicitEnv === "Development") {
            throw new Error(`Refusing to synthesize Development manifests for production repo URL "${rawRepoUrl}".`);
        }
        return { environment: "Production", k8sRepoUrl: rawRepoUrl };
    }

    if (DEV_REPO_CANONICAL.has(canonical)) {
        if (explicitEnv === "Production") {
            throw new Error(`Refusing to synthesize Production manifests for local dev repo URL "${rawRepoUrl}".`);
        }
        return { environment: "Development", k8sRepoUrl: rawRepoUrl };
    }

    // Unrecognized repo URL (e.g. typo or fork): never silently downgrade to Development.
    if (explicitEnv) {
        return { environment: explicitEnv, k8sRepoUrl: rawRepoUrl };
    }

    throw new Error(
        `Unrecognized ARGOCD_APP_SOURCE_REPO_URL="${rawRepoUrl}". ` +
            `Refusing to guess environment (fail-closed). Set KIRDEV_ENV=Development or KIRDEV_ENV=Production explicitly.`,
    );
}

// Determine target environment from Argo CD build env vars (plus optional explicit KIRDEV_ENV):
// https://argo-cd.readthedocs.io/en/stable/user-guide/build-environment/
const resolved = resolveEnvironment(process.env.ARGOCD_APP_SOURCE_REPO_URL, process.env.KIRDEV_ENV);

export const k8sRepoUrl: string = resolved.k8sRepoUrl;
export const environment: Environment = resolved.environment;
export const isProduction: boolean = environment === "Production";
export const isDevelopment: boolean = environment === "Development";
export const k8sRepoRevision = process.env.ARGOCD_APP_SOURCE_TARGET_REVISION || undefined;
