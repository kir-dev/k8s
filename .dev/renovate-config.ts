import type { AllConfig } from "renovate/dist/config/types";

export interface RenovateAppOptions {
    /** Repository that holds the ArgoCD Applications. */
    repository?: string;
    /** Bot identity used for commits/PRs. */
    gitAuthor?: string;
    /**
     * GitHub username that triggered the Renovate run (defaults to `process.env.GITHUB_ACTOR`).
     * Pass `null` or `""` to omit the trigger note explicitly.
     */
    triggerActor?: string | null;
}

const GITHUB_USERNAME_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9]|-(?=[a-zA-Z0-9])){0,38}$/;
const IGNORED_ACTORS = new Set(["kir-dev-bot"]);
const TRIGGER_ACTOR_MARKER_RE = /<!--\s*kir-dev:renovate-trigger-actor=([^\s>]+)\s*-->/;

/**
 * Validates a GitHub actor username for PR assignment/review, skipping bots
 * (`*[bot]`, `kir-dev-bot`) and malformed usernames.
 */
export function resolveTriggerActor(actor?: string | null): string | undefined {
    if (!actor) return undefined;
    const trimmed = actor.trim();
    if (!trimmed) return undefined;
    const lower = trimmed.toLowerCase();
    if (lower.endsWith("[bot]") || IGNORED_ACTORS.has(lower)) return undefined;
    if (!GITHUB_USERNAME_RE.test(trimmed)) return undefined;
    return trimmed;
}

/**
 * Builds the `prBodyNotes` entry embedded in Renovate PR bodies so the
 * `renovate-assign-trigger` workflow can assign and request a review from the
 * triggering user without extra PAT permissions on `kir-dev-bot`.
 */
export function formatTriggerActorNote(actor: string): string {
    return `Triggered by @${actor} <!-- kir-dev:renovate-trigger-actor=${actor} -->`;
}

/**
 * Extracts and validates the triggering GitHub username from a Renovate PR body.
 */
export function parseTriggerActorFromBody(body?: string | null): string | undefined {
    if (!body) return undefined;
    const match = body.match(TRIGGER_ACTOR_MARKER_RE);
    if (!match) return undefined;
    return resolveTriggerActor(match[1]);
}

// Renovate config that configures it to only look for Docker image references in the specified app's versions.ts
// in the specified repo, then to open/update a GitHub PR.
export function appConfig(app: string, options: RenovateAppOptions = {}): AllConfig {
    const repository = options.repository ?? "kir-dev/k8s";
    const gitAuthor = options.gitAuthor ?? "Kir-Dev Bot <258595904+kir-dev-bot@users.noreply.github.com>";
    const rawActor = options.triggerActor !== undefined ? options.triggerActor : process.env.GITHUB_ACTOR;
    const triggerActor = resolveTriggerActor(rawActor);

    return {
        platform: "github",
        onboarding: false,
        requireConfig: "optional",
        gitAuthor,
        token: process.env.RENOVATE_TOKEN,
        // Enables fork mode: branches are pushed to the PAT owner's fork and
        // PRs opened on kir-dev/k8s, since the bot cannot push to the repo directly.
        forkToken: process.env.RENOVATE_TOKEN,
        repositories: [
            {
                repository,
                ...(triggerActor ? { prBodyNotes: [formatTriggerActorNote(triggerActor)] } : {}),
                enabledManagers: ["custom.regex"],
                customManagers: [
                    {
                        customType: "regex",
                        managerFilePatterns: [`/^${app}\\/versions\\.ts$/`],
                        matchStrings: [
                            // docker image ref looking strings surrounded by "", examples:
                            // nginx:1.21.6
                            // node:18-alpine@sha256:d48d085dfb2c8a2b535d4d3d191afdbff8efd23be578bc40bfed5242d50e82be
                            // ghcr.io/username/repo:v1.0.0
                            `['"](?<depName>[^@'"\\s]+):(?<currentValue>[^@'"\\s]+)(?:@(?<currentDigest>sha256:[a-f0-9]{64}))?['"]`,
                        ],
                        datasourceTemplate: "docker",
                        versioningTemplate: "docker",
                    },
                ],
                packageRules: [
                    {
                        matchManagers: ["custom.regex"],
                        groupName: `${app} images`,
                        pinDigests: true,
                    },
                ],
            },
        ],
    };
}
