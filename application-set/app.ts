import { ApplicationSet } from "../imports/argoproj.io";
import * as environment from "../.dev/environment.ts";
import { singletonApp } from "../.dev/cdk8s-utils.ts";

export const RESOURCES_FINALIZER = "resources-finalizer.argocd.argoproj.io";

/**
 * Top-level app directory names whose generated Argo CD `Application` should
 * omit `resources-finalizer.argocd.argoproj.io`.
 *
 * Deleting such an Application leaves its Kubernetes resources running instead
 * of cascading-deleting them.
 */
export const appsWithoutFinalizer: readonly string[] = [
    // e.g. "argocd", "cnpg"
];

/**
 * Build the ApplicationSet `templatePatch` that adds the cascading-deletion
 * finalizer to every app except those in `withoutFinalizer`.
 *
 * Paired with `spec.syncPolicy.preserveResourcesOnDeletion: true`, which stops
 * Argo CD from automatically re-adding `resources-finalizer.argocd.argoproj.io`
 * when `template.metadata.finalizers` is empty.
 */
export function buildFinalizerTemplatePatch(withoutFinalizer: readonly string[]): string {
    if (withoutFinalizer.length === 0) {
        return `metadata:\n  finalizers:\n    - ${RESOURCES_FINALIZER}\n`;
    }

    const quotedApps = withoutFinalizer.map((app) => {
        if (!/^[a-zA-Z0-9._-]+$/.test(app)) {
            throw new Error(`Invalid app directory name in appsWithoutFinalizer: ${JSON.stringify(app)}`);
        }
        return JSON.stringify(app);
    });

    return [
        `{{- if not (has .path.basename (list ${quotedApps.join(" ")})) }}`,
        `metadata:`,
        `  finalizers:`,
        `    - ${RESOURCES_FINALIZER}`,
        `{{- else }}`,
        `{}`,
        `{{- end }}`,
        "",
    ].join("\n");
}

export function createApplicationSetApp(withoutFinalizer: readonly string[] = appsWithoutFinalizer) {
    return singletonApp({ namespace: "argocd" }, (scope) => {
        new ApplicationSet(scope, "application-set", {
            metadata: {
                name: "apps",
            },
            spec: {
                goTemplate: true,
                goTemplateOptions: ["missingkey=error"],
                // Prevent Argo CD from auto-adding `resources-finalizer.argocd.argoproj.io`
                // so `templatePatch` controls finalizer presence per app.
                syncPolicy: {
                    preserveResourcesOnDeletion: true,
                },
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
                    },
                    spec: {
                        project: "default",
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
                // Delete the resources created by an Application when it's deleted,
                // unless the app is listed in `appsWithoutFinalizer`.
                // https://argo-cd.readthedocs.io/en/stable/user-guide/app_deletion/#about-the-deletion-finalizer
                // https://argo-cd.readthedocs.io/en/stable/operator-manual/applicationset/Template/#template-patch
                templatePatch: buildFinalizerTemplatePatch(withoutFinalizer),
            },
        });
    });
}

export default createApplicationSetApp();
