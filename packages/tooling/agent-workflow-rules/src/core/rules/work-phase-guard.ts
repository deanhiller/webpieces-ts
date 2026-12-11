import * as path from 'path';
import { gitCheckout, DETACHED_HEAD } from '@webpieces/tooling-common';
import { L0_FAULT_NONE, Option, StartWorkConfig, WP_FINISH_DESIGN, WP_REVIEW_DESIGN, WP_START_WORK } from '@webpieces/rules-config';
import {
    BranchIdentity, PHASE_DESIGN, PHASE_DESIGN_REVIEW, PHASE_IMPLEMENT, WorkRecord, WorkRecordReader,
} from '@webpieces/repo-workflow-core';

import type { FileContext, Violation } from '@webpieces/hook-runtime';
import { Violation as V } from '@webpieces/hook-runtime';
import { FileRuleBase, EmptyRuleConfig } from '@webpieces/hook-runtime';
import { FixHint } from '@webpieces/hook-runtime';
import { TargetTreeResolver } from '@webpieces/hook-runtime';
import { logGuardDecision, GuardDecision, Verdict, MATRIX_L2_UNROWED } from '../decision-log';

/** The rule name every work-phase refusal and log line carries. Keyless: there is no config entry. */
export const WORK_PHASE_GUARD = 'work-phase-guard';

/**
 * The DESIGN-phase lock (#1529): while a piece of work is in DESIGN or DESIGN_REVIEW, no code is written.
 *
 * ─── Inert unless the switch is ON ─────────────────────────────────────────────────────────────────
 * Constructed ONLY when `commands.start-work.maxDesignRounds ≥ 1` (loadKeylessFileRules returns [] at 0),
 * so with the feature OFF nothing is read, nothing is logged, and every hook report is byte-identical to
 * the release before it. KEYLESS, like whole-repo-build-guard: it has no webpieces.config.json entry, so
 * the config-sync check can never turn it into an upgrade outage, and the byte-locked rule schema is
 * untouched — the switch is the commands block.
 *
 * ─── Which work, and which phase ───────────────────────────────────────────────────────────────────
 * The OWNING tree of the target file (TargetTreeResolver — never `ctx.workspaceRoot`, which is #851),
 * its branch (a HEAD-file read), that branch's `wpTicket`, and that ticket's `phase` — all four read from
 * the filesystem through GitCheckout and WorkRecordReader, so this costs ZERO git processes
 * (hook-git-spawn-budget.spec.ts). A helper on another branch that JOINED the ticket is judged by the
 * ticket's phase, which is the point of keying the phase by ticket.
 *
 *   phase DESIGN / DESIGN_REVIEW      → refuse every governed path, naming the next design command
 *   phase IMPLEMENT                   → allow
 *   a feature branch with no record   → refuse, naming wp-start-work (it renames a harness branch, and
 *                                        --adopt records a branch that already has commits)
 *   main, detached HEAD, a foreign repo, a /hotfix/ branch, an unknown phase → not this guard's call
 *
 * ALWAYS OPEN, because a guard that blocks its own cure is the #1243/#1273 deadlock: everything under
 * `.webpieces/` (the design file and its `spike/` dir live there — filterByExcludedPaths drops every rule
 * for it), excludePaths, webpieces.config.json, the root manifests and the home config (the runner
 * returns before any rule), files outside the workspace (the scratchpad), and every read and every
 * `wp-*` bin (this is a file rule; Bash is the separate work-phase-bash-guard, which only refuses writes
 * of the record itself).
 *
 * Arbitrary shell writes (`sed -i`, `cat >`) are not file events and pass — an accepted v1 gap the audit
 * measures. NotebookEdit is not in the hook matcher, deliberately (#1529).
 */
export class WorkPhaseGuardRule extends FileRuleBase<EmptyRuleConfig> {
    constructor(
        private readonly startWork: StartWorkConfig,
        private readonly records: WorkRecordReader = new WorkRecordReader(),
    ) {
        // configKey === name, and is DELIBERATELY not a real webpieces.config.json key — see the class doc.
        super(new EmptyRuleConfig(), WORK_PHASE_GUARD, WORK_PHASE_GUARD);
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
            new Option(`No work recorded for this branch? \`${WP_START_WORK} --branch <this branch> --kind bug|feature\` (add --adopt when it already has commits).`),
        ],
    );

    check(ctx: FileContext): readonly Violation[] {
        if (!this.startWork.enabled) return [];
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

        const ticket = this.records.ticketOfBranch(root, branch);
        const record = ticket === null ? null : this.records.read(root, ticket);
        if (record === null) {
            const cache = `phase=none ticket=${ticket ?? '-'} judged=${root}`;
            return this.block(ctx, branch, 'no-work-record', this.noRecordMessage(branch, root), cache);
        }
        const cache = `phase=${record.phase} ticket=${record.ticket} judged=${root}`;
        if (record.phase === PHASE_IMPLEMENT) return this.decide(ctx, branch, 'ALLOW', 'phase-implement', cache);
        if (record.phase === PHASE_DESIGN) return this.block(ctx, branch, 'phase-design', this.designMessage(record), cache);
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
        return [
            `\`${branch}\` (${root}) has no recorded work, and this repo starts every piece of work with`,
            'pnpm wp-start-work (commands.start-work.maxDesignRounds ≥ 1). Record it:',
            `  ${WP_START_WORK} --branch ${branch} --kind bug|feature`,
            'It renames a fresh harness worktree-agent-* branch in place, and JOINS a ticket another branch already',
            'started (inheriting its phase). On a branch that already has commits, add --adopt to record it straight',
            'into IMPLEMENT.',
        ].join('\n');
    }

    private block(ctx: FileContext, branch: string, reason: string, message: string, cache: string): readonly Violation[] {
        this.log(ctx, branch, 'BLOCK_AI_CURE', reason, cache);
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
