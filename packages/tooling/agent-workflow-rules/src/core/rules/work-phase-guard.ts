import * as path from 'path';
import { WorkPhaseGuardConfig } from '../../configs/rule-configs';
import { gitCheckout, DETACHED_HEAD } from '@webpieces/tooling-common';
import { L0_FAULT_NONE, Option, StartWorkConfig, WP_FINISH_DESIGN, WP_REVIEW_DESIGN, WP_START_WORK } from '@webpieces/rules-config';
import {
    MergeWorkAssociation, BranchIdentity, PHASE_DESIGN, PHASE_DESIGN_REVIEW, PHASE_DESIGN_DISABLED, PHASE_DESIGN_UX_DISABLED, PHASE_IMPLEMENT, WorkRecord, WorkRecordReader,
} from '@webpieces/repo-workflow-core';

import type { FileContext, Violation } from '@webpieces/hook-runtime';
import { Violation as V } from '@webpieces/hook-runtime';
import { FileRuleBase } from '@webpieces/hook-runtime';
import { FixHint } from '@webpieces/hook-runtime';
import { TargetTreeResolver } from '@webpieces/hook-runtime';
import { logGuardDecision, GuardDecision, Verdict, MATRIX_L2_UNROWED } from '../decision-log';

/** Independent client-owned phase lock. Never infers association from a reserved suffix. */
export const WORK_PHASE_GUARD = 'work-phase-guard';

export class WorkPhaseGuardRule extends FileRuleBase<WorkPhaseGuardConfig> {
    constructor(
        config: WorkPhaseGuardConfig,
        private readonly startWork: StartWorkConfig,
        private readonly records: WorkRecordReader = new WorkRecordReader(),
    ) {
        super(config, WORK_PHASE_GUARD, WORK_PHASE_GUARD);
    }

    private readonly branches = new BranchIdentity();

    readonly description = 'While a piece of work is in its DESIGN phase (commands.start-work.maxDesignRounds ≥ 1), refuse code edits until the design is reviewed.';
    override readonly files = ['**/*'];
    readonly fixHint = new FixHint(
        'This work is still in its DESIGN phase, so code edits are refused.',
        'Finish the design first — the design file under .webpieces/design-review/ is always writable:',
        [
            new Option(`Write design.json, then run \`${WP_REVIEW_DESIGN}\` (it moves the work to IMPLEMENT, or briefs design reviewers).`, true),
            new Option(`Reviewers already briefed? Spawn them, then run \`${WP_FINISH_DESIGN}\`.`),
            new Option('For missing work association, follow the branch-specific diagnosis below. Rollout and recovery are explicit work-phase-guard choices in its owner file.'),
        ],
    );

    check(ctx: FileContext): readonly Violation[] {
        if (!this.startWork.enabled || !this.shouldRun()) return [];
        if (ctx.relativePath.startsWith('..')) return [];
        const target = new TargetTreeResolver().resolve(ctx.filePath, ctx.workspaceRoot);
        if (target.kind === 'foreign') return this.decide(ctx, '-', 'ALLOW_FAIL_OPEN', 'target-tree-foreign', '-');
        const root = target.root;
        const branch = gitCheckout.branch(root);
        if (branch === null || branch === DETACHED_HEAD || branch === 'HEAD') {
            return this.decide(ctx, branch ?? 'unknown', 'ALLOW_FAIL_OPEN', 'no-branch', `judged=${root}`);
        }
        // `main` is feature-branch-guard's (L2 row 5); a hotfix is cut by hand from production (#1371).
        if (branch === 'main') return this.decide(ctx, branch, 'ALLOW_EXEMPT', 'on-main (feature-branch-guard owns it)', `judged=${root}`);
        if (this.branches.isHotfix(branch)) return this.decide(ctx, branch, 'ALLOW_EXEMPT', 'hotfix-branch', `judged=${root}`);

        const ticket = this.records.ticketOfBranch(root, branch) ?? new MergeWorkAssociation().ticket(root, branch);
        const record = ticket === null ? null : this.records.read(root, ticket);
        if (record === null) {
            if (ticket === null && !/(?:Squash|PreMerge\d*|wp\d+)$/.test(branch) && this.config.unregisteredWork === 'ALLOW') {
                return this.decide(ctx, branch, 'ALLOW_EXEMPT', 'unregistered-work-allowed-by-client', `judged=${root}`);
            }
            const cache = `phase=none ticket=${ticket ?? '-'} judged=${root}`;
            return this.block(ctx, branch, 'no-work-record', this.noRecordMessage(branch, root), cache);
        }
        const cache = `phase=${record.phase} ticket=${record.ticket} judged=${root}`;
        if (record.phase === PHASE_IMPLEMENT) return this.decide(ctx, branch, 'ALLOW', 'phase-implement', cache);
        if (record.phase === PHASE_DESIGN) return this.block(ctx, branch, 'phase-design', this.designMessage(record), cache);
        if (record.phase === PHASE_DESIGN_UX_DISABLED && this.startWork.uxReview?.mode === 'OFF')
            return this.decide(ctx, branch, 'ALLOW', 'design-ux-disabled-incomplete', cache);
        if (record.phase === PHASE_DESIGN_UX_DISABLED)
            return this.block(ctx, branch, 'design-ux-resumed-incomplete', this.reviewMessage(record), cache);
        if (record.phase === PHASE_DESIGN_DISABLED)
            return this.block(
                ctx,
                branch,
                'experiment-resumed-incomplete',
                this.reviewMessage(record),
                cache,
            );
        if (record.phase === PHASE_DESIGN_REVIEW) return this.block(ctx, branch, 'phase-design-review', this.reviewMessage(record), cache);
        return this.decide(ctx, branch, 'ALLOW_FAIL_OPEN', `unknown-phase ${record.phase}`, cache);
    }

    private designMessage(record: WorkRecord): string {
        const args = record.ticketArgs();
        return [
            `This work (${record.ticket}) is in the DESIGN phase: say WHAT you will change before changing it.`,
            `Write ${record.designPath()}`,
            `(experiments that settle the design go under ${path.join(record.designDir, 'spike')}${path.sep} — never shipped),`,
            `then run \`pnpm wp-review-design ${args}\`. It moves the work to IMPLEMENT — directly when the design`,
            'declares fewer files than commands.start-work.designReviewMinFiles, otherwise after a design review.',
        ].join('\n');
    }

    private reviewMessage(record: WorkRecord): string {
        const args = record.ticketArgs();
        return [
            `Design review of ${record.ticket} is open, so code edits are refused until its verdicts are in.`,
            `Spawn the reviewers \`pnpm wp-review-design ${args}\` printed (re-run it to print them again), then run`,
            `\`pnpm wp-finish-design ${args}\`. A design fix goes in ${record.designPath()}, which stays writable.`,
        ].join('\n');
    }

    private noRecordMessage(branch: string, root: string): string {
        const policy = 'Edit the agent-workflow-rules owner file declared in rulePacks (always writable): ' +
            'set work-phase-guard.mode to OFF for recovery, or unregisteredWork to ALLOW for prospective rollout. ' +
            'Keep commands.start-work and commands.pr-gate enabled; existing records and reviews stay intact.';
        if (/(?:Squash|PreMerge\d*|wp\d+)$/.test(branch)) return [
            `Temporary branch \`${branch}\` (${root}) has no trusted work association.`,
            'Do not adopt this reserved branch or write a work record by hand.',
            policy,
            'Finish the existing sanctioned merge using its recorded finish command, then restore mode ON.',
        ].join('\n');
        return [
            `\`${branch}\` (${root}) has no recorded work (or its associated record is missing).`,
            'On this original feature branch, record authorized in-flight work:',
            `  ${WP_START_WORK} --branch ${branch} --kind bug|feature --adopt`,
            'Use the real ticket and kind. Adoption preserves any existing ticket phase; it never replays design or PR reviews.',
            policy,
        ].join('\n');
    }

    private block(ctx: FileContext, branch: string, reason: string, message: string, cache: string): readonly Violation[] {
        this.log(ctx, branch, 'BLOCK_AI_CURE', reason, cache);
        if (this.startWork.experiment !== undefined || this.startWork.uxReview !== undefined) {
            const root = new TargetTreeResolver().resolve(ctx.filePath, ctx.workspaceRoot).root;
            const original = (this.startWork.experiment ?? this.startWork.uxReview)?.originalBranch(root) ?? branch;
            message += `\nConfig: ${path.join(root, 'webpieces.config.json')}\nOriginal branch: ${original}\nConfigured engineering/UX limits: ${this.startWork.stamp()}`;
        }
        return [new V(1, ctx.relativePath, message)];
    }

    // eslint-disable-next-line @typescript-eslint/max-params
    private decide(ctx: FileContext, branch: string, verdict: Verdict, reason: string, cache: string): readonly Violation[] {
        this.log(ctx, branch, verdict, reason, cache);
        return [];
    }

    // eslint-disable-next-line @typescript-eslint/max-params
    private log(ctx: FileContext, branch: string, verdict: Verdict, reason: string, cache: string): void {
        logGuardDecision(
            ctx.workspaceRoot,
            new GuardDecision(WORK_PHASE_GUARD, ctx.tool, ctx.relativePath, branch, verdict, reason, cache, L0_FAULT_NONE, MATRIX_L2_UNROWED),
        );
    }
}
