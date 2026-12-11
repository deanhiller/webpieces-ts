// The "commands" section of webpieces.config.json. It configures the gated command endpoints that
// the bash guards point agents toward (instead of running raw `gh pr create` / finishing a merge by
// hand), plus the pr-gate build dashboard. pr-gate lives here (not at the top level) because it
// configures the wp-start-upsert-pr / wp-finish-upsert-pr commands — the guards only POINT at them.
//
// Data-only (per CLAUDE.md, classes for data). Built + validated by loadAndValidate (load-config.ts).

import { PrGateConfig, buildPrGateConfig } from './pr-gate-config';
import { WP_FINISH_UPSERT_PR } from './sync-flow-guidance';
import { StartWorkConfig, buildStartWorkConfig } from './start-work-config';

// Canonical gated commands. Guards default their command hints to these so a project that renames a
// command edits it in ONE place (the commands section) and every guard message follows.
export const DEFAULT_UPSERT_PR_COMMAND = 'pnpm wp-start-upsert-pr';
export const DEFAULT_MERGE_COMPLETE_COMMAND = WP_FINISH_UPSERT_PR;

/**
 * `commands.push-dev` — what `wp-build-push-dev` runs before `wp-finish-push-dev` publishes a dev copy (#1397, #1403).
 *
 * `buildCommand` has NO default, deliberately (`.claude/rules/no-rule-defaults.md`): which build vouches
 * for a dev publish is the consumer's decision, and a default would run a build nobody chose. Absent ⇒
 * `undefined`, and the command that needs it refuses, naming the key and printing the entry to paste.
 * The section itself is optional at LOAD time because a repo that never publishes to a shared dev server
 * has nothing to configure here.
 */
export class PushDevConfig {
    /** The dev-scoped build, e.g. `pnpm nx affected -t build test --base=origin/dev --head=HEAD`. */
    buildCommand: string | undefined;

    constructor(buildCommand: string | undefined) {
        this.buildCommand = buildCommand;
    }
}

export class CommandsConfig {
    prGate: PrGateConfig;
    // `commands.push-dev` — the dev-scoped pre-publish build. See PushDevConfig.
    pushDev: PushDevConfig;
    // `commands.start-work` — the start-work flow's switch and settings (#1529). See StartWorkConfig.
    startWork: StartWorkConfig;
    // Command the pr-creation-or-push-guard tells agents to run instead of `gh pr create` or a manual push.
    // Sourced from commands.guardHints.prCreationOrPush.
    upsertPr: string;
    // Command the merge-in-progress-guard tells agents to run to finish a 3-point merge.
    // Sourced from commands.guardHints.mergeInProgress.
    mergeComplete: string;

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(prGate: PrGateConfig, pushDev: PushDevConfig, startWork: StartWorkConfig, upsertPr: string, mergeComplete: string) {
        this.prGate = prGate;
        this.pushDev = pushDev;
        this.startWork = startWork;
        this.upsertPr = upsertPr;
        this.mergeComplete = mergeComplete;
    }
}

// The `commands.guardHints` sub-object: the ONLY command strings the guards read (each maps to exactly
// one guard). Grouped under `guardHints` so the file makes plain these are guard hints — not pr-gate
// config, and not command behaviour. `prCreationOrPush` → pr-creation-or-push-guard;
// `mergeInProgress` → merge-in-progress-guard.
interface RawGuardHints {
    prCreationOrPush?: string;
    mergeInProgress?: string;
}

interface RawCommandsSection {
    // webpieces-disable no-any-unknown -- opaque pr-gate JSON, validated by validatePrGateSection
    'pr-gate'?: unknown;
    'push-dev'?: { buildCommand?: unknown };
    // webpieces-disable no-any-unknown -- opaque start-work JSON, validated by validateStartWorkSection
    'start-work'?: unknown;
    guardHints?: RawGuardHints;
}

/**
 * Build a CommandsConfig from the already-parsed `commands` section, falling back to the built-in default
 * for any field the consumer omits. Pure transform — the structural validation happens in loadAndValidate.
 *
 * ONE accepted source per field: commands.guardHints.<name>, else the built-in default. The retired flat
 * `commands.upsertPr` / `commands.mergeComplete` strings are NOT read — validateCommandsSection fails the
 * load with the move instruction instead. A resolution chain that quietly accepts the old key is exactly
 * what kept this repo's own config on the dead shape for releases; see retired-config-keys.ts.
 */
// webpieces-disable no-any-unknown -- `section` is opaque consumer JSON until narrowed here
// webpieces-disable no-function-outside-class -- module-level config transform, matches buildPrGateConfig in pr-gate-config.ts
export function buildCommandsConfig(section: unknown): CommandsConfig {
    const raw: RawCommandsSection = (typeof section === 'object' && section !== null)
        ? (section as RawCommandsSection)
        : {};
    const hints: RawGuardHints = (typeof raw.guardHints === 'object' && raw.guardHints !== null)
        ? raw.guardHints
        : {};
    const upsertPr = typeof hints.prCreationOrPush === 'string' && hints.prCreationOrPush.trim() !== ''
        ? hints.prCreationOrPush
        : DEFAULT_UPSERT_PR_COMMAND;
    const mergeComplete = typeof hints.mergeInProgress === 'string' && hints.mergeInProgress.trim() !== ''
        ? hints.mergeInProgress
        : DEFAULT_MERGE_COMPLETE_COMMAND;
    const pushDevRaw = raw['push-dev'];
    const devBuild = typeof pushDevRaw === 'object' && pushDevRaw !== null
        && typeof pushDevRaw.buildCommand === 'string' && pushDevRaw.buildCommand.trim() !== ''
        ? pushDevRaw.buildCommand
        : undefined;
    const prGate = buildPrGateConfig(raw['pr-gate']);
    const startWork = buildStartWorkConfig(raw['start-work'], prGate.reviewer.agentName);
    return new CommandsConfig(prGate, new PushDevConfig(devBuild), startWork, upsertPr, mergeComplete);
}
