// `commands.start-work` (#1529): how a piece of work STARTS — `pnpm wp-start-work` — and, from a later
// release, whether its design is reviewed before any code is written. Data-only (CLAUDE.md rule 1).
//
// Built + validated by loadAndValidate (load-config.ts) through validateStartWorkSection.

import { BranchExperiment, BranchExperimentConfig, UxReviewConfig } from './branch-experiment';
import {
    ChecklistDefinition, DEFAULT_REVIEWER_AGENT_NAME, RawChecklistItem, REVIEWER_AGENTS_PLACEHOLDER,
    ReviewerAgentPolicy, toChecklist,
} from './checklist-config';

/** `commands.start-work.prompts` — what `wp-start-work` prints: `common`, then the one for `--kind`. */
export class StartWorkPrompts {
    readonly common: string;
    readonly bug: string;
    readonly feature: string;

    constructor(common: string, bug: string, feature: string) {
        this.common = common;
        this.bug = bug;
        this.feature = feature;
    }
}

/**
 * The validated `commands.start-work` block.
 *
 * `maxDesignRounds` is THE switch. `0` = the feature is OFF: no new guard is constructed, every guard cure
 * prints exactly what it printed before this block existed, and `wp-start-work` only records the work.
 * `≥ 1` = ON: branches are created by `wp-start-work` alone, a ticket is required, and at most that many
 * design-review rounds run (the review itself ships in a later release of #1529).
 *
 * There is no code-path default for any of it (`.claude/rules/no-rule-defaults.md`): the block is
 * REQUIRED and a missing one fails the config load with a copy-paste entry seeded `"maxDesignRounds": 0`.
 * The one exception is {@link START_WORK_NOT_CONFIGURED}, the value a repo with NO webpieces.config.json
 * at all carries — no file means no rule runs, so there is nothing for a default to switch on.
 */
export class StartWorkConfig {
    experiment?: BranchExperiment;
    uxReview?: UxReviewConfig;
    experimentActive = true;
    private allChecklists?: ChecklistDefinition[];

    selectBranch(root: string, branch?: string): void {
        this.experimentActive = this.experiment?.active(root, branch) ?? true;
        this.allChecklists ??= this.checklists;
        this.checklists = this.allChecklists.filter(
            (entry): boolean =>
                entry.reviewerPool !== 'ux' || this.uxReview?.active(root, branch) === true,
        );
        for (const entry of this.checklists)
            if (entry.reviewerPool === 'ux' && this.uxReview)
                entry.reviewer = new ReviewerAgentPolicy(
                    this.reviewer.agentName,
                    this.uxReview.reviewerAgents,
                );
    }

    /** `0` = OFF; `≥ 1` = ON, and the design-review round ceiling. */
    readonly maxDesignRounds: number;
    /** Declaring this many files or more triggers a design review. Meaningful only when ON. */
    readonly designReviewMinFiles: number;
    /** Which agent reviews a design, and how many may run per round — the same policy shape as pr-gate's. */
    readonly reviewer: ReviewerAgentPolicy;
    /** Design checklists; patterns match the DECLARED file list (#1529). [] = none. */
    checklists: ChecklistDefinition[];
    readonly prompts: StartWorkPrompts;

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        maxDesignRounds: number,
        designReviewMinFiles: number,
        reviewer: ReviewerAgentPolicy,
        checklists: ChecklistDefinition[],
        prompts: StartWorkPrompts,
    ) {
        this.maxDesignRounds = maxDesignRounds;
        this.designReviewMinFiles = designReviewMinFiles;
        this.reviewer = reviewer;
        this.checklists = checklists;
        this.prompts = prompts;
    }

    /** ON when `maxDesignRounds ≥ 1`. Derived, never configured: one switch, one spelling. */
    get enabled(): boolean {
        return this.experimentActive && this.maxDesignRounds >= 1;
    }

    /** `rounds:1,minFiles:4,agents:1` — the `cfg=` stamp every work-phases.log line carries. */
    stamp(): string {
        const ordinary = `rounds:${this.maxDesignRounds},minFiles:${this.designReviewMinFiles},agents:${this.reviewer.maxAgents}`;
        if (this.experiment === undefined && this.uxReview === undefined) return ordinary;
        return `${ordinary},experiment:${this.experiment?.mode ?? 'absent'},selector:${String(this.experiment?.onWhileOnBranch)},uxMode:${this.uxReview?.mode ?? 'absent'},uxAgents:${this.uxReview?.reviewerAgents ?? 0},uxRounds:${this.uxReview?.maxReviewerRounds ?? 0}`;
    }
}

/** A repo with no webpieces.config.json at all. OFF, because no rule runs without a config file. */
export const START_WORK_NOT_CONFIGURED = new StartWorkConfig(
    0, 0, new ReviewerAgentPolicy(DEFAULT_REVIEWER_AGENT_NAME, 0), [], new StartWorkPrompts('', '', ''));

// The block straight from JSON, before it is narrowed into classes.
interface RawStartWorkSection {
    // webpieces-disable no-any-unknown -- opaque optional client experiment JSON, validated before its transform
    experiment?: unknown;
    // webpieces-disable no-any-unknown -- opaque optional client pool JSON, validated before its transform
    uxReview?: unknown;
    // webpieces-disable no-any-unknown -- opaque consumer JSON, narrowed by buildStartWorkConfig
    maxDesignRounds?: unknown;
    // webpieces-disable no-any-unknown -- opaque consumer JSON, narrowed by buildStartWorkConfig
    designReviewMinFiles?: unknown;
    // webpieces-disable no-any-unknown -- opaque consumer JSON, narrowed by buildStartWorkConfig
    reviewerAgents?: unknown;
    // webpieces-disable no-any-unknown -- opaque consumer JSON, narrowed by buildStartWorkConfig
    prompts?: { common?: unknown; bug?: unknown; feature?: unknown };
    checklists?: RawChecklistItem[];
}

/**
 * Build the StartWorkConfig from the already-VALIDATED `commands.start-work` section. Pure transform:
 * validateStartWorkSection has rejected every missing or wrong-typed key that matters for the state the
 * block is in, so the narrowing below only keeps the result well-typed — it chooses nothing. A key that is
 * legitimately absent (everything but `maxDesignRounds` while OFF) is carried as the inert zero / empty
 * value, which nothing reads while the feature is OFF.
 *
 * `agentName` is the repo's ONE reviewer agent (pr-gate's): a design reviewer is the same generic agent
 * handed a different checklist doc, so there is no second agent-name key to keep in step.
 */
// webpieces-disable no-any-unknown -- `section` is opaque consumer JSON until narrowed here
// webpieces-disable no-function-outside-class -- module-level config transform, matches buildPrGateConfig in pr-gate-config.ts
export function buildStartWorkConfig(section: unknown, agentName: string): StartWorkConfig {
    if (typeof section !== 'object' || section === null) return START_WORK_NOT_CONFIGURED;
    const raw = section as RawStartWorkSection;
    const prompts = typeof raw.prompts === 'object' && raw.prompts !== null ? raw.prompts : {};
    const reviewer = new ReviewerAgentPolicy(
        agentName, typeof raw.reviewerAgents === 'number' ? raw.reviewerAgents : REVIEWER_AGENTS_PLACEHOLDER);
    const checklists = Array.isArray(raw.checklists)
        ? raw.checklists.map((item: RawChecklistItem): ChecklistDefinition => toChecklist(item, reviewer))
        : [];
    const result = new StartWorkConfig(
        typeof raw.maxDesignRounds === 'number' ? raw.maxDesignRounds : 0,
        typeof raw.designReviewMinFiles === 'number' ? raw.designReviewMinFiles : 0,
        reviewer,
        checklists,
        new StartWorkPrompts(text(prompts.common), text(prompts.bug), text(prompts.feature)),
    );
    result.experiment = new BranchExperimentConfig().build(raw.experiment);
    result.uxReview = new BranchExperimentConfig().build(raw.uxReview, true) as
        | UxReviewConfig
        | undefined;
    return result;
}

// webpieces-disable no-any-unknown -- one opaque prompt value from consumer JSON
// webpieces-disable no-function-outside-class -- private helper of buildStartWorkConfig above
function text(value: unknown): string {
    return typeof value === 'string' ? value : '';
}
