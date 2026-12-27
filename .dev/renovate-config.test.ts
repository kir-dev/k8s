import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import {
    appConfig,
    formatTriggerActorNote,
    parseTriggerActorFromBody,
    resolveTriggerActor,
} from "./renovate-config.ts";

const originalGithubActor = process.env.GITHUB_ACTOR;

afterEach(() => {
    if (originalGithubActor === undefined) {
        delete process.env.GITHUB_ACTOR;
    } else {
        process.env.GITHUB_ACTOR = originalGithubActor;
    }
});

describe("resolveTriggerActor", () => {
    test("accepts valid GitHub usernames and trims whitespace", () => {
        expect(resolveTriggerActor("albi005")).toBe("albi005");
        expect(resolveTriggerActor("  a  ")).toBe("a");
        expect(resolveTriggerActor("kir-dev-member")).toBe("kir-dev-member");
        expect(resolveTriggerActor("a".repeat(39))).toBe("a".repeat(39));
    });

    test("filters out bot accounts", () => {
        expect(resolveTriggerActor("kir-dev-bot")).toBeUndefined();
        expect(resolveTriggerActor("KIR-DEV-BOT")).toBeUndefined();
        expect(resolveTriggerActor("github-actions[bot]")).toBeUndefined();
        expect(resolveTriggerActor("dependabot[bot]")).toBeUndefined();
        expect(resolveTriggerActor("renovate[bot]")).toBeUndefined();
        expect(resolveTriggerActor("CustomApp[BOT]")).toBeUndefined();
    });

    test("rejects missing and invalid GitHub usernames", () => {
        expect(resolveTriggerActor(undefined)).toBeUndefined();
        expect(resolveTriggerActor(null)).toBeUndefined();
        expect(resolveTriggerActor("")).toBeUndefined();
        expect(resolveTriggerActor("   ")).toBeUndefined();
        expect(resolveTriggerActor("-leading")).toBeUndefined();
        expect(resolveTriggerActor("trailing-")).toBeUndefined();
        expect(resolveTriggerActor("double--hyphen")).toBeUndefined();
        expect(resolveTriggerActor("has space")).toBeUndefined();
        expect(resolveTriggerActor("has_underscore")).toBeUndefined();
        expect(resolveTriggerActor("a".repeat(40))).toBeUndefined();
        expect(resolveTriggerActor("albi005-->injected")).toBeUndefined();
    });
});

describe("trigger actor PR body note", () => {
    test("formats visible attribution and machine-readable comment", () => {
        expect(formatTriggerActorNote("albi005")).toBe(
            "Triggered by @albi005 <!-- kir-dev:renovate-trigger-actor=albi005 -->",
        );
    });

    test("parses trigger actor from a realistic Renovate PR body", () => {
        const body = [
            "This PR contains the following updates:",
            "",
            "| Package | Update | Change |",
            "|---|---|---|",
            "| ghcr.io/kir-dev/startsch | patch | `v0.0.141` -> `v0.0.142` |",
            "",
            formatTriggerActorNote("albi005"),
            "",
            "---",
            "<!--renovate-debug:eyJjcmVhdGVkSW5WZXIiOiI0NC4xMDMuMCJ9-->",
        ].join("\n");

        expect(parseTriggerActorFromBody(body)).toBe("albi005");
    });

    test("returns undefined when marker is absent, invalid, or a bot", () => {
        expect(parseTriggerActorFromBody("")).toBeUndefined();
        expect(parseTriggerActorFromBody(undefined)).toBeUndefined();
        expect(parseTriggerActorFromBody("Triggered by @albi005")).toBeUndefined();
        expect(parseTriggerActorFromBody("<!-- kir-dev:renovate-trigger-actor=kir-dev-bot -->")).toBeUndefined();
        expect(parseTriggerActorFromBody("<!-- kir-dev:renovate-trigger-actor=dependabot[bot] -->")).toBeUndefined();
        expect(parseTriggerActorFromBody("<!-- kir-dev:renovate-trigger-actor=bad_user -->")).toBeUndefined();
    });
});

describe("appConfig", () => {
    test("embeds prBodyNotes from GITHUB_ACTOR when triggered by a human user", () => {
        process.env.GITHUB_ACTOR = "albi005";
        const config = appConfig("startsch");
        const repoConfig = (config.repositories as Record<string, unknown>[])[0];

        expect(repoConfig.repository).toBe("kir-dev/k8s");
        expect(repoConfig.prBodyNotes).toEqual([formatTriggerActorNote("albi005")]);
        expect(repoConfig.enabledManagers).toEqual(["custom.regex"]);
    });

    test("omits prBodyNotes when GITHUB_ACTOR is unset or a bot", () => {
        delete process.env.GITHUB_ACTOR;
        const unsetRepo = (appConfig("startsch").repositories as Record<string, unknown>[])[0];
        expect(unsetRepo.prBodyNotes).toBeUndefined();

        process.env.GITHUB_ACTOR = "github-actions[bot]";
        const botRepo = (appConfig("startsch").repositories as Record<string, unknown>[])[0];
        expect(botRepo.prBodyNotes).toBeUndefined();

        process.env.GITHUB_ACTOR = "kir-dev-bot";
        const selfBotRepo = (appConfig("startsch").repositories as Record<string, unknown>[])[0];
        expect(selfBotRepo.prBodyNotes).toBeUndefined();
    });

    test("allows explicit triggerActor override and explicit opt-out", () => {
        process.env.GITHUB_ACTOR = "albi005";

        const overridden = (
            appConfig("ehk", { triggerActor: "MiklosBacsi" }).repositories as Record<string, unknown>[]
        )[0];
        expect(overridden.prBodyNotes).toEqual([formatTriggerActorNote("MiklosBacsi")]);

        const optedOut = (appConfig("ehk", { triggerActor: null }).repositories as Record<string, unknown>[])[0];
        expect(optedOut.prBodyNotes).toBeUndefined();
    });
});

describe("renovate-assign-trigger workflow", () => {
    test("is valid YAML, strictly gated on kir-dev-bot, has no checkout, and matches note format", () => {
        const workflowPath = resolve(import.meta.dir, "..", ".github/workflows/renovate-assign-trigger.yml");
        const raw = readFileSync(workflowPath, "utf8");
        const workflow = parseYaml(raw) as {
            on: { pull_request_target: { types: string[] } };
            permissions: Record<string, string>;
            jobs: {
                "assign-trigger-user": {
                    if: string;
                    permissions: Record<string, string>;
                    steps: Array<{ uses?: string; with?: { script?: string } }>;
                };
            };
        };

        expect(workflow.on.pull_request_target.types).toEqual(["opened", "edited"]);
        expect(workflow.permissions).toEqual({});

        const job = workflow.jobs["assign-trigger-user"];
        expect(job.if).toContain("github.event.pull_request.user.login == 'kir-dev-bot'");
        expect(job.if).toContain("github.actor == 'kir-dev-bot'");
        expect(job.permissions).toEqual({
            issues: "write",
            "pull-requests": "write",
        });

        expect(job.steps.some((step) => step.uses?.startsWith("actions/checkout"))).toBe(false);

        const script = job.steps[0]?.with?.script ?? "";
        // Verify workflow script never uses unsafe GitHub expression interpolation on PR body.
        expect(script).not.toContain("${{");

        // Verify the workflow's marker regex matches our emitted note verbatim.
        const markerReMatch = script.match(/const markerRe = \/(.+)\/;/);
        expect(markerReMatch).not.toBeNull();
        const workflowRe = new RegExp(markerReMatch![1]);
        expect(formatTriggerActorNote("albi005").match(workflowRe)?.[1]).toBe("albi005");
    });

    test("workflow script assigns and requests review, skips duplicates, and handles ineligible users", async () => {
        const workflowPath = resolve(import.meta.dir, "..", ".github/workflows/renovate-assign-trigger.yml");
        const workflow = parseYaml(readFileSync(workflowPath, "utf8")) as {
            jobs: {
                "assign-trigger-user": {
                    steps: Array<{ with?: { script?: string } }>;
                };
            };
        };
        const script = workflow.jobs["assign-trigger-user"].steps[0]!.with!.script!;
        const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
            ...args: string[]
        ) => (
            github: unknown,
            context: unknown,
            core: { info: (msg: string) => void; warning: (msg: string) => void },
        ) => Promise<void>;
        const runScript = new AsyncFunction("github", "context", "core", script);

        // 1. Happy path: assigns and requests review
        const assigned: unknown[] = [];
        const reviewed: unknown[] = [];
        const warnings: string[] = [];
        await runScript(
            {
                rest: {
                    issues: {
                        addAssignees: async (params: unknown) => {
                            assigned.push(params);
                        },
                    },
                    pulls: {
                        requestReviewers: async (params: unknown) => {
                            reviewed.push(params);
                        },
                    },
                },
            },
            {
                repo: { owner: "kir-dev", repo: "k8s" },
                payload: {
                    pull_request: {
                        number: 120,
                        user: { login: "kir-dev-bot" },
                        body: `Updates\n\n${formatTriggerActorNote("albi005")}`,
                        assignees: [],
                        requested_reviewers: [],
                    },
                },
            },
            { info: () => {}, warning: (msg) => warnings.push(msg) },
        );
        expect(assigned).toEqual([{ owner: "kir-dev", repo: "k8s", issue_number: 120, assignees: ["albi005"] }]);
        expect(reviewed).toEqual([{ owner: "kir-dev", repo: "k8s", pull_number: 120, reviewers: ["albi005"] }]);
        expect(warnings).toEqual([]);

        // 2. Already assigned & requested: no duplicate API calls
        assigned.length = 0;
        reviewed.length = 0;
        await runScript(
            {
                rest: {
                    issues: {
                        addAssignees: async (params: unknown) => {
                            assigned.push(params);
                        },
                    },
                    pulls: {
                        requestReviewers: async (params: unknown) => {
                            reviewed.push(params);
                        },
                    },
                },
            },
            {
                repo: { owner: "kir-dev", repo: "k8s" },
                payload: {
                    pull_request: {
                        number: 120,
                        user: { login: "kir-dev-bot" },
                        body: formatTriggerActorNote("Albi005"),
                        assignees: [{ login: "albi005" }],
                        requested_reviewers: [{ login: "albi005" }],
                    },
                },
            },
            { info: () => {}, warning: (msg) => warnings.push(msg) },
        );
        expect(assigned).toEqual([]);
        expect(reviewed).toEqual([]);

        // 3. Ineligible user (422): logs warnings gracefully without throwing
        await runScript(
            {
                rest: {
                    issues: {
                        addAssignees: async () => {
                            throw new Error("Validation Failed (422)");
                        },
                    },
                    pulls: {
                        requestReviewers: async () => {
                            throw new Error("Reviews may only be requested from collaborators (422)");
                        },
                    },
                },
            },
            {
                repo: { owner: "kir-dev", repo: "k8s" },
                payload: {
                    pull_request: {
                        number: 121,
                        user: { login: "kir-dev-bot" },
                        body: formatTriggerActorNote("external-contributor"),
                        assignees: [],
                        requested_reviewers: [],
                    },
                },
            },
            { info: () => {}, warning: (msg) => warnings.push(msg) },
        );
        expect(warnings).toHaveLength(2);
        expect(warnings[0]).toContain("Could not assign @external-contributor");
        expect(warnings[1]).toContain("Could not request review from @external-contributor");

        // 4. Bot or missing marker: makes zero API calls
        await runScript(
            {
                rest: {
                    issues: {
                        addAssignees: async () => {
                            throw new Error("should not be called");
                        },
                    },
                    pulls: {
                        requestReviewers: async () => {
                            throw new Error("should not be called");
                        },
                    },
                },
            },
            {
                repo: { owner: "kir-dev", repo: "k8s" },
                payload: {
                    pull_request: {
                        number: 122,
                        user: { login: "kir-dev-bot" },
                        body: "<!-- kir-dev:renovate-trigger-actor=dependabot[bot] -->",
                        assignees: [],
                        requested_reviewers: [],
                    },
                },
            },
            { info: () => {}, warning: () => {} },
        );
    });
});
