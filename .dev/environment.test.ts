import { describe, expect, test } from "bun:test";
import { DEV_REPO_URL, PRODUCTION_REPO_URL, resolveEnvironment } from "./environment.ts";

describe("resolveEnvironment (fail-closed)", () => {
    test("defaults to Production when unset", () => {
        expect(resolveEnvironment(undefined, undefined)).toEqual({
            environment: "Production",
            k8sRepoUrl: PRODUCTION_REPO_URL,
        });
    });

    test("recognizes production repo URL variants", () => {
        for (const url of [
            "https://github.com/kir-dev/k8s",
            "https://github.com/kir-dev/k8s.git",
            "https://github.com/kir-dev/k8s/",
            "https://github.com/Kir-Dev/k8s.git",
            "git@github.com:kir-dev/k8s.git",
            "ssh://git@github.com/kir-dev/k8s.git",
        ]) {
            expect(resolveEnvironment(url, undefined).environment).toBe("Production");
        }
    });

    test("recognizes in-cluster dev git-server URL", () => {
        expect(resolveEnvironment(DEV_REPO_URL, undefined).environment).toBe("Development");
        expect(resolveEnvironment("git://git-server.argocd.svc.cluster.local:9418/k8s", undefined).environment).toBe(
            "Development",
        );
    });

    test("fails closed on unrecognized repo URL without explicit KIRDEV_ENV", () => {
        expect(() => resolveEnvironment("https://github.com/kir-dev/k8s-typo", undefined)).toThrow(/fail-closed/i);
        expect(() => resolveEnvironment("https://github.com/someone/k8s.git", undefined)).toThrow(/fail-closed/i);
    });

    test("allows explicit KIRDEV_ENV for forks or unset repo URL", () => {
        expect(resolveEnvironment(undefined, "Development")).toEqual({
            environment: "Development",
            k8sRepoUrl: DEV_REPO_URL,
        });
        expect(resolveEnvironment("https://github.com/someone/k8s.git", "Development").environment).toBe("Development");
    });

    test("refuses conflicting KIRDEV_ENV overrides and invalid values", () => {
        expect(() => resolveEnvironment(PRODUCTION_REPO_URL, "Development")).toThrow(/Refusing/);
        expect(() => resolveEnvironment(DEV_REPO_URL, "Production")).toThrow(/Refusing/);
        expect(() => resolveEnvironment(undefined, "Staging")).toThrow(/Invalid KIRDEV_ENV/);
    });
});
