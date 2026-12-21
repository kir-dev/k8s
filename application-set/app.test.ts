import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { RESOURCES_FINALIZER, buildFinalizerTemplatePatch, createApplicationSetApp } from "./app.ts";

interface RenderedApplicationSet {
    apiVersion: string;
    kind: string;
    metadata: { name: string; namespace: string };
    spec: {
        goTemplate?: boolean;
        goTemplateOptions?: string[];
        syncPolicy?: { preserveResourcesOnDeletion?: boolean };
        template: {
            metadata: { name: string; finalizers?: string[] };
        };
        templatePatch?: string;
    };
}

function synthApplicationSet(withoutFinalizer?: readonly string[]): RenderedApplicationSet {
    const app = createApplicationSetApp(withoutFinalizer);
    const yaml = app.synthYaml();
    return parse(yaml) as RenderedApplicationSet;
}

/**
 * Evaluate `templatePatch` using Helm's Go `text/template` + Sprig engine
 * (matching Argo CD's ApplicationSet renderer) and apply it to the base
 * rendered Application metadata.
 */
function renderAppFinalizers(appSet: RenderedApplicationSet, appName: string): string[] | undefined {
    // Mirror Argo CD's `RenderTemplateParams`: when `preserveResourcesOnDeletion`
    // is false/unset and template finalizers are empty, Argo CD auto-adds the finalizer.
    let finalizers = appSet.spec.template.metadata.finalizers
        ? [...appSet.spec.template.metadata.finalizers]
        : undefined;
    if (!appSet.spec.syncPolicy?.preserveResourcesOnDeletion && (!finalizers || finalizers.length === 0)) {
        finalizers = [RESOURCES_FINALIZER];
    }

    if (!appSet.spec.templatePatch) {
        return finalizers;
    }

    const dir = mkdtempSync(join(tmpdir(), "appset-patch-test-"));
    try {
        mkdirSync(join(dir, "templates"));
        writeFileSync(join(dir, "Chart.yaml"), "apiVersion: v2\nname: test\nversion: 0.1.0\n");
        writeFileSync(
            join(dir, "templates", "patch.yaml"),
            `{{- with .Values }}\n${appSet.spec.templatePatch}\n{{- end }}\n`,
        );

        const proc = Bun.spawnSync(["helm", "template", "test", dir, "--set", `path.basename=${appName}`]);
        if (proc.exitCode !== 0) {
            throw new Error(`helm template failed: ${proc.stderr.toString()}`);
        }

        const patch = (parse(proc.stdout.toString()) ?? {}) as {
            metadata?: { finalizers?: string[] | null };
        };
        if (patch.metadata && "finalizers" in patch.metadata) {
            if (patch.metadata.finalizers === null) {
                finalizers = undefined;
            } else if (Array.isArray(patch.metadata.finalizers)) {
                finalizers = [...new Set([...(finalizers ?? []), ...patch.metadata.finalizers])];
            }
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }

    return finalizers;
}

describe("application-set finalizer configuration", () => {
    test("default configuration adds resources-finalizer to all apps", () => {
        const appSet = synthApplicationSet([]);

        expect(appSet.apiVersion).toBe("argoproj.io/v1alpha1");
        expect(appSet.kind).toBe("ApplicationSet");
        expect(appSet.spec.goTemplate).toBe(true);
        expect(appSet.spec.goTemplateOptions).toContain("missingkey=error");
        expect(appSet.spec.syncPolicy?.preserveResourcesOnDeletion).toBe(true);
        expect(appSet.spec.template.metadata.finalizers).toBeUndefined();

        expect(renderAppFinalizers(appSet, "ehk")).toEqual([RESOURCES_FINALIZER]);
        expect(renderAppFinalizers(appSet, "argocd")).toEqual([RESOURCES_FINALIZER]);
    });

    test("opted-out apps omit resources-finalizer while normal apps keep it", () => {
        const appSet = synthApplicationSet(["argocd", "cnpg"]);

        expect(appSet.spec.syncPolicy?.preserveResourcesOnDeletion).toBe(true);
        expect(appSet.spec.template.metadata.finalizers).toBeUndefined();

        expect(renderAppFinalizers(appSet, "argocd")).toBeUndefined();
        expect(renderAppFinalizers(appSet, "cnpg")).toBeUndefined();
        expect(renderAppFinalizers(appSet, "ehk")).toEqual([RESOURCES_FINALIZER]);
        expect(renderAppFinalizers(appSet, "foodex")).toEqual([RESOURCES_FINALIZER]);
    });

    test("rejects invalid app directory names", () => {
        expect(() => buildFinalizerTemplatePatch(["bad name"])).toThrow();
        expect(() => buildFinalizerTemplatePatch(["../escape"])).toThrow();
        expect(() => buildFinalizerTemplatePatch([""])).toThrow();
    });
});
