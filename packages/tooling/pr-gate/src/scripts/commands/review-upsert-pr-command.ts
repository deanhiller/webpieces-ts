import { DesignPhaseGate } from '../workflow/design-phase';
import * as fs from 'fs';
import * as path from 'path';
import {
    loadAndValidate,
    writeTemplate,
    PrGateConfig,
    RepoRootFinder,
    RequiredChecklist,
    ReviewPoolContract,
    ReviewContractSelection,
    ReviewerBriefing,
    ReviewerInstructionsService,
    ReviewJsonService,
    summaryJsonSchemaHint,
} from '@webpieces/rules-config';
import { injectable, bindingScopeValues } from 'inversify';
import { ReviewPoolPlanner } from '../workflow/review-pool-planner';
import { ActiveHatch, ActiveHatchReport } from '../workflow/active-hatches';
import { AiBranchName } from '../workflow/git-readAiBranchName';
import { QueuePriority } from '../buildd/build-daemon-protocol';
import { BuildAffected, BuildGateOptions, QUEUE_PLACE_FIFO } from '../workflow/build-affected';
import { WorkTicket } from '../workflow/work-ticket';
import { REVIEW_STAGE } from '../workflow/build-gate-log';
import { BuildArtifactGate } from '../workflow/build-artifact-gate';
import {
    ChecklistScan,
    ChecklistScanOptions,
    ChecklistScanner,
} from '../workflow/checklist-scanner';
import { DiffMaterializer } from '../workflow/diff-materializer';
import { GitExec } from '../workflow/git-exec';
import { MergeContext } from '../workflow/merge-start';
import { MergeEnd, MergeEndOptions } from '../workflow/merge-end';
import { MergeState } from '../workflow/merge-state';
import { PrContextWriter } from '../workflow/pr-context-writer';
import { ReviewerBriefingBuilder } from '../workflow/reviewer-briefing-builder';
import { RefusedReviewer, ReviewReport, ReviewReportInput } from '../workflow/review-report';
import { ReviewStageReceipt, ReviewStageReceiptService } from '../workflow/review-stage-receipt';
import { StageOutputLog, REVIEW_CONSOLE_LOG } from '../workflow/stage-output-log';
import { HotfixRedirect } from '../workflow/hotfix-redirect';
import { ReviewPolicyGate } from '../workflow/review-policy-gate';
import { ReviewerSizer, ReviewerSizing, SizedRound } from '../workflow/reviewer-sizing';
import {
    ReviewRoundPlan,
    ReviewRoundStateService,
    ROUND_ACTION_REVIEW,
    ROUND_ACTION_RESUME,
} from '../workflow/review-round-state';

/** One briefed round: its reviewer briefings and, for tiered `reviewerAgents`, how it was sized. Data-only. */
class BriefedRound {
    constructor(
        readonly briefings: ReviewerBriefing[],
        readonly sizing: ReviewerSizing | undefined,
    ) {}
}

const SEP = '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n';

/**
 * `wp-review-upsert-pr` — STAGE ② of the three-stage PR flow, between `wp-start-upsert-pr` (sync from main)
 * and `wp-finish-upsert-pr` (post the PR).
 *
 * It exists because reviewing came before verifying. Under the old two-command flow the 3-point merge was
 * finalized and the build gate ran inside `wp-finish-upsert-pr` — i.e. AFTER the reviewers had already run.
 * A reviewer could therefore spend a full review on an unresolved merge, or on code that does not compile,
 * and only afterwards would the branch be checked. This command puts the verification first:
 *
 *   1. finalize + VALIDATE any in-progress 3-point merge  (moved here from finish)
 *   2. assert a clean tree                                 (meaningful now — step 1 committed the resolution)
 *   3. run the build gate                                  (on the merged, committed tree)
 *   4. scan the checklists, EXTRACT the diff, BRIEF the reviewers
 *   5. write the stage receipt, then print what to spawn + the summary.json schema
 *
 * Unlike the report-only command it replaces — which always exited 0, because reporting is not gating — this
 * command CAN FAIL, at steps 1, 2 and 3. That is the point: it fails BEFORE any reviewer is spawned, so a
 * branch with an unresolved merge or a broken build costs zero reviewer tokens.
 *
 * The ordering of 1 → 2 → 3 is load-bearing. MergeEnd stages and commits the conflict resolution, so the
 * tree is clean by the time the build runs; building first would either build a dirty tree (proving nothing
 * about what ships) or refuse a tree that is legitimately mid-resolution.
 */
@injectable(bindingScopeValues.Singleton)
export class ReviewUpsertPrCommand {
    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        private readonly repoRootFinder: RepoRootFinder,
        private readonly aiBranchName: AiBranchName,
        private readonly gitExec: GitExec,
        private readonly buildAffected: BuildAffected,
        private readonly buildArtifactGate: BuildArtifactGate,
        private readonly mergeState: MergeState,
        private readonly mergeEnd: MergeEnd,
        private readonly checklistScanner: ChecklistScanner,
        private readonly reviewReport: ReviewReport,
        private readonly materializer: DiffMaterializer,
        private readonly prContextWriter: PrContextWriter,
        private readonly briefingBuilder: ReviewerBriefingBuilder,
        private readonly reviewerInstructions: ReviewerInstructionsService,
        private readonly receipts: ReviewStageReceiptService,
        private readonly activeHatchReport: ActiveHatchReport,
        // Injected to RESOLVE + RENDER refusals (see refusals()) and to name each round's verdict file.
        private readonly reviewJsonService: ReviewJsonService,
        private readonly stageConsole: StageOutputLog,
        private readonly hotfixRedirect: HotfixRedirect,
        private readonly rounds: ReviewRoundStateService,
        private readonly sizer: ReviewerSizer,
    ) {}

    /**
     * Everything below runs with this stage's console CAPTURED to a file (see StageOutputLog). Only the
     * lines an agent must act on before it can do anything else reach the terminal — the build heartbeat
     * and result, and the closing instruction block. The merge validation, the hatch report, the checklist
     * scan and the diff extraction are all in the file, one `grep` away.
     *
     * This is the FIRST half of the fix for the piped-command watchdog kill: an agent pipes a command it
     * expects to flood, a pipe withholds every byte until exit, and the harness kills a command that has
     * printed nothing for 600 seconds — after a full build. Guarding the pipe without first shrinking the
     * output would only have traded that kill for a flooded context.
     */
    async run(ticket: WorkTicket, priority: QueuePriority): Promise<void> {
        // A /hotfix/ branch has no review stage — it publishes with wp-upsert-hotfix-pr (issue #1057).
        this.hotfixRedirect.assertNotHotfix('wp-review-upsert-pr');
        const repoRoot = this.repoRootFinder.resolveRepoRoot(process.cwd());
        new DesignPhaseGate().root(process.cwd(), repoRoot);
        await this.stageConsole.withCapture(
            repoRoot,
            REVIEW_CONSOLE_LOG,
            (): Promise<void> => this.runStage(repoRoot, ticket, priority),
        );
    }

    private async runStage(
        repoRoot: string,
        ticket: WorkTicket,
        priority: QueuePriority,
    ): Promise<void> {
        writeTemplate(repoRoot, 'webpieces.git-workflow.md');
        writeTemplate(repoRoot, 'webpieces.review-checklists.md');
        const featureName = await this.aiBranchName.getFeatureName();
        const config = new DesignPhaseGate().load(repoRoot);

        const capturedAuthors = await this.preflightPolicy(repoRoot, featureName, config);

        const mergeValidated = await this.finalizeAnyInProgressMerge(repoRoot);
        await this.gitExec.assertCleanTree(repoRoot);
        const buildPassedAt = await this.runBuildGate(repoRoot, ticket, priority);

        const scan = await this.checklistScanner.scan(
            repoRoot,
            config.checklists,
            new ChecklistScanOptions(config.maxReviewerRounds, false, ''),
        ); // '' — THIS command writes the context itself, after materializing
        const previousReceipt = this.receipts.read(repoRoot, featureName);
        new ReviewPolicyGate().applyHistorical(scan.summaryPath, scan.applicable);
        const budget = previousReceipt?.maxReviewerRounds || config.maxReviewerRounds;
        const plan = await this.rounds.plan(
            repoRoot,
            scan.summaryPath,
            previousReceipt,
            budget,
            scan.basis,
        );
        if (plan.action === ROUND_ACTION_RESUME && previousReceipt !== null) {
            this.resumeRound(
                repoRoot,
                featureName,
                scan,
                previousReceipt,
                mergeValidated,
                buildPassedAt,
                ticket,
            );
            this.reportActiveHatches(repoRoot);
            if (scan.reviewersDisabled)
                this.report(repoRoot, featureName, scan, [], plan, config, ticket);
            return;
        }
        const shouldBrief = plan.action === ROUND_ACTION_REVIEW;
        this.preparePoolCounters(repoRoot, scan, plan, shouldBrief);
        const round = shouldBrief
            ? await this.briefRound(repoRoot, featureName, scan, config, plan, previousReceipt)
            : new BriefedRound([], undefined);
        const briefings = round.briefings;
        if (shouldBrief) {
            const receipt = new ReviewStageReceipt(
                scan.basis.headSha,
                mergeValidated,
                this.buildAffected.resolveBuildCommand(repoRoot),
                buildPassedAt,
            );
            receipt.authorIdentities = capturedAuthors ?? [];
            receipt.reviewerAgentCap = config.reviewer.maxAgents;
            receipt.reviewerSizing = round.sizing;
            this.recordBriefing(repoRoot, scan, briefings, plan, receipt);
            this.receipts.write(repoRoot, featureName, receipt);
        } else if (previousReceipt !== null) {
            this.refreshBuildReceipt(repoRoot, featureName, scan, previousReceipt, mergeValidated, buildPassedAt);
        }
        this.reportActiveHatches(repoRoot);
        this.report(repoRoot, featureName, scan, briefings, plan, config, ticket, round.sizing);
    }

    /** Size the round (tiers only), brief its reviewers, then split the owed required checklists into bundles. */
    // eslint-disable-next-line @typescript-eslint/max-params
    private async briefRound(
        repoRoot: string,
        featureName: string,
        scan: ChecklistScan,
        config: PrGateConfig,
        plan: ReviewRoundPlan,
        previousReceipt: ReviewStageReceipt | null,
    ): Promise<BriefedRound> {
        const sized = await this.sizeRound(repoRoot, scan, plan, config, previousReceipt);
        const briefings = await this.briefReviewers(repoRoot, featureName, scan, config, plan);
        if (sized === undefined) return new BriefedRound(briefings, undefined);
        sized.sizing.bundles = this.sizer.bundleBriefings(repoRoot, briefings, sized.sizing.agents, sized.size);
        return new BriefedRound(briefings, sized.sizing);
    }

    /**
     * Tiered `reviewerAgents` (issue #1579): measure THIS round's diff, pick the first tier it fits, and make
     * that the round's cap before anything reads it. A follow-up round is measured on its own remediation diff
     * and never exceeds the cap round 1 froze. The number form, and a round run under the UX pool experiment
     * (which stages its own per-pool roster), return undefined and behave exactly as before.
     */
    // eslint-disable-next-line @typescript-eslint/max-params
    private async sizeRound(
        repoRoot: string,
        scan: ChecklistScan,
        plan: ReviewRoundPlan,
        config: PrGateConfig,
        previousReceipt: ReviewStageReceipt | null,
    ): Promise<SizedRound | undefined> {
        const tiers = config.reviewer.tiers;
        if (tiers.length === 0 || plan.pools !== undefined || plan.basis.unresolved || scan.reviewersDisabled)
            return undefined;
        const changedFiles = plan.round > 1 ? plan.changedFiles : scan.changedFiles;
        const size = await this.sizer.measure(repoRoot, plan.basis, changedFiles, config);
        const tierIndex = this.sizer.chooseTier(tiers, size);
        const frozen = plan.round > 1 && previousReceipt !== null ? previousReceipt.reviewerAgentCap : 0;
        const agents = frozen > 0 ? Math.min(frozen, tiers[tierIndex].agents) : tiers[tierIndex].agents;
        config.reviewer.maxAgents = agents;
        new ReviewPolicyGate().capacity(
            scan.applicable,
            agents,
            `commands.pr-gate.reviewerAgents tier ${tierIndex + 1} in ${path.join(repoRoot, 'webpieces.config.json')} (${size.changedLines} changed lines over ${size.changedFiles} files)`,
        );
        return new SizedRound(size, new ReviewerSizing(size, tierIndex, tiers[tierIndex].agents, agents));
    }

    private preparePoolCounters(repoRoot: string, scan: ChecklistScan, plan: ReviewRoundPlan, shouldBrief: boolean): void {
        if (!shouldBrief) return;
        const active = scan.applicable
        .filter((entry): boolean =>
            plan.round > 1
                ? plan.redChecklistIds.includes(entry.id)
                : !scan.reviewed.some((done): boolean => done.id === entry.id),
        );
        plan.pools = new ReviewPoolPlanner().next(
            repoRoot,
            scan.summaryPath,
            plan.round,
            scan.applicable,
            active.map((entry): string => entry.id),
        );
    }

    // eslint-disable-next-line @typescript-eslint/max-params
    private refreshBuildReceipt(repoRoot: string, featureName: string, scan: ChecklistScan, previousReceipt: ReviewStageReceipt, mergeValidated: boolean, buildPassedAt: string): void {
        previousReceipt.buildHeadSha = scan.basis.headSha;
        previousReceipt.mergeValidated = mergeValidated;
        previousReceipt.buildCommand = this.buildAffected.resolveBuildCommand(repoRoot);
        previousReceipt.buildPassedAt = buildPassedAt;
        this.receipts.write(repoRoot, featureName, previousReceipt);
    }

    private async preflightPolicy(
        repoRoot: string,
        featureName: string,
        config: PrGateConfig,
    ): Promise<string[] | undefined> {
        const historical = this.receipts.read(repoRoot, featureName);
        if (historical && historical.round > 0) {
            const anchor = path.join(this.reviewJsonService.prDirFor(repoRoot, featureName), 'summary.json');
            for (const id of historical.reviewersBriefed)
                new ReviewContractSelection().selected(anchor, id, historical.round);
        }
        if (
            config.checklists.some((entry): boolean => entry.reviewerAssignment !== undefined) ||
            Object.keys(historical?.reviewPolicies ?? {}).length > 0
        ) {
            const early = await this.checklistScanner.scan(
                repoRoot,
                config.checklists,
                new ChecklistScanOptions(config.maxReviewerRounds, false, ''),
            );
            new ReviewPolicyGate().applyHistorical(early.summaryPath, early.applicable);
            const originalPools = new ReviewPoolContract().read(historical?.pools);
            new ReviewPolicyGate().capacity(
                early.applicable,
                originalPools ? originalPools.engineering.agents : historical?.reviewerAgentCap || config.reviewer.maxAgents,
                `commands.pr-gate in ${path.join(repoRoot, 'webpieces.config.json')}; original branch ${originalPools?.originalBranch ?? config.uxReview?.originalBranch(repoRoot) ?? 'ordinary'}; engineering rounds ${originalPools?.engineering.limit ?? config.maxReviewerRounds}; UX rounds ${originalPools?.ux.limit ?? config.uxReview?.maxReviewerRounds ?? 'absent'}`,
            );
            if (early.applicable.some((entry): boolean => entry.reviewerAssignment !== undefined))
                return new ReviewPolicyGate().author(repoRoot);
        }

        return undefined;
    }

    private recordBriefing(
        repoRoot: string,
        scan: ChecklistScan,
        briefings: readonly ReviewerBriefing[],
        plan: ReviewRoundPlan,
        receipt: ReviewStageReceipt,
    ): void {
        receipt.pools = plan.pools;
        receipt.reviewersBriefed = briefings.map((b): string => b.checklistId);
        receipt.scopeHashes = scan.scopeHashes;
        receipt.optionalBriefed = briefings
            .filter((b): boolean => !b.required)
            .map((b): string => b.checklistId);
        receipt.round = receipt.reviewersBriefed.length === 0 ? 0 : plan.round;
        receipt.evidenceContracts = {};
        for (const req of scan.applicable)
            if (req.evidenceContract !== undefined)
                receipt.evidenceContracts[req.id] = req.evidenceContract;
        receipt.maxReviewerRounds = plan.maxRounds;
        new ReviewPolicyGate().prepare(
            repoRoot,
            scan.summaryPath,
            receipt,
            scan.applicable,
            receipt.reviewerAgentCap,
            receipt.authorIdentities.length > 0 ? receipt.authorIdentities : undefined,
        );
    }

    /** Keep the original briefing, diff, roster and provenance intact while refreshing build evidence. */
    // eslint-disable-next-line @typescript-eslint/max-params
    private resumeRound(
        repoRoot: string,
        featureName: string,
        scan: ChecklistScan,
        receipt: ReviewStageReceipt,
        mergeValidated: boolean,
        buildPassedAt: string,
        ticket: WorkTicket,
    ): void {
        receipt.buildHeadSha = scan.basis.headSha;
        receipt.mergeValidated = mergeValidated;
        receipt.buildCommand = this.buildAffected.resolveBuildCommand(repoRoot);
        receipt.buildPassedAt = buildPassedAt;
        this.receipts.write(repoRoot, featureName, receipt);
        // The scanner owns reviewer suppression. Keep the historical roster for later recovery, but
        // never instruct it to run while the existing opt-out is active.
        if (scan.reviewersDisabled) return;
        const pending = receipt.reviewersBriefed.filter(
            (id: string): boolean =>
                !receipt.optionalBriefed.includes(id) &&
                !this.rounds.hasVerdict(scan.summaryPath, id, receipt.round),
        );
        this.stageConsole.say(
            `\nResume the existing reviewer roster: ${receipt.pools ? `event ${receipt.round}; engineering ${receipt.pools.engineering.round}/${receipt.pools.engineering.limit}; UX ${receipt.pools.ux.round}/${receipt.pools.ux.limit}` : `round ${receipt.round} of ${receipt.maxReviewerRounds}`}.\n` +
                `Build passed at ${receipt.buildHeadSha}; reviewers retain their briefing at ${receipt.headSha}.\n` +
                'Continue the existing reviewer agents; do not respawn them for a SHA or fork-point change.\n' +
                pending
                    .map(
                        (id: string): string =>
                            `  REQUIRED ${id}${this.assignedAgent(receipt, id)}: ${this.reviewerInstructions.pathFor(repoRoot, featureName, id)}\n` +
                            `    Submit with: pnpm wp-write-review --checklist ${id} --file '<verdict JSON file>'\n`,
                    )
                    .join('') +
                `\nBefore reviewers read it, write ${scan.summaryPath}, or keep its unchanged same-PR metadata.\n` +
                'Explicitly refresh it when intent, issue, title or risk changes.\n' +
                `${summaryJsonSchemaHint(scan.summaryPath)}\n` +
                `Then run: pnpm wp-review-upsert-pr ${ticket.args} (to plan any RED follow-up), followed by ` +
                `pnpm wp-finish-upsert-pr ${ticket.args}.\n`,
        );
    }

    // The bundle a tiered round assigned `id` to (issue #1579) — only that agent may submit its verdict.
    private assignedAgent(receipt: ReviewStageReceipt, id: string): string {
        const bundles = receipt.reviewerSizing?.bundles ?? [];
        const bundle = bundles.find((b): boolean => b.checklistIds.includes(id));
        return bundle === undefined ? '' : ` (reviewer agent ${bundle.agent} of ${bundles.length})`;
    }

    /**
     * List every rule that is currently switched off in webpieces.config.json. NON-BLOCKING and printed
     * before the instruction block, because it is context for the review rather than a step in it.
     *
     * A hatch is the one config change that makes the build QUIETER, so no gate, reviewer or red check
     * will ever mention it — which is how a repo ends up with rules off for weeks that nobody chose to
     * leave off. This is the only place in the flow that says so out loud.
     */
    private reportActiveHatches(repoRoot: string): void {
        const hatches: ActiveHatch[] = this.activeHatchReport.scan(repoRoot);
        process.stdout.write(this.activeHatchReport.render(hatches));
    }

    /**
     * Validate + commit + finalize a conflict resolution, if one is in flight. MOVED here from
     * `wp-finish-upsert-pr` so that exactly one command owns merge finalization — two owners is the drift
     * failure `PrContextWriter`'s own docstring records having already happened once in this codebase.
     *
     * MergeEnd's three checks are what "did the AI do the 3-point merge right?" means concretely: no
     * conflict markers left in the scoped files, `git diff --diff-filter=U` empty, and a non-empty
     * merge-explanation.md beside every conflicted file.
     *
     * Returns true when a merge was finalized OR there was none to finalize; it throws rather than returning
     * false when validation fails, so the receipt can never record an unvalidated merge as validated.
     */
    private async finalizeAnyInProgressMerge(repoRoot: string): Promise<boolean> {
        const home = this.mergeState.mergeDirFor(
            repoRoot,
            await this.aiBranchName.getFeatureName(),
        );
        const activeDir = this.mergeState.findActiveMergeRunDir(home);
        const marker = activeDir ? this.mergeState.readMergeMarker(activeDir) : null;
        if (!activeDir || !marker || marker.validated) return true;
        process.stdout.write('\n' + SEP + '① Validating your 3-point merge\n' + SEP + '\n');
        // pushRemote:false — finish still owns the single push.
        await this.mergeEnd.mergeEnd(
            repoRoot,
            'wp-review-upsert-pr',
            activeDir,
            new MergeContext(
                marker.currentBranch,
                marker.squashBranch,
                marker.backupBranch,
                marker.prNumber,
            ),
            new MergeEndOptions(marker.conflictedFiles, false),
        );
        return true;
    }

    /**
     * The build gate, run BEFORE any reviewer is briefed. Returns the ISO time it passed, for the receipt —
     * which is what lets `wp-finish-upsert-pr` skip its own gate when HEAD has not moved, so moving the gate
     * earlier did not turn one build into two.
     */
    private async runBuildGate(
        repoRoot: string,
        ticket: WorkTicket,
        priority: QueuePriority,
    ): Promise<string> {
        await this.buildAffected.runBuildGate(
            repoRoot,
            new BuildGateOptions(
                '🛠️  Build gate',
                `pnpm wp-review-upsert-pr ${ticket.args}`,
                'Build failed — NO reviewer was briefed and no diff was extracted. Fix it, then re-run.',
                REVIEW_STAGE,
                QUEUE_PLACE_FIFO,
                ticket,
                priority,
            ),
        );
        // Repo-wide: the build must not have left anything uncommitted AND unstaged. Runs HERE, not in
        // finish, because this is the stage that ran buildCommand and is therefore holding the dirty
        // tree at the exact moment the question is answerable. Replaces the per-project
        // validate-di-graph-unchanged nx target — see BuildArtifactGate for why that one had to go.
        await this.buildArtifactGate.assertBuildLeftNothingUncommitted(repoRoot);
        return new Date().toISOString();
    }

    /**
     * Extract the diff once, then write one instructions file per reviewer.
     *
     * The changed-file set and the basis both come off the SCAN rather than being recomputed, so the diff a
     * reviewer reads covers exactly the files its checklist matched against.
     */
    // Write pr-context.json ONCE, here — after materializing, so `diffDir` is populated on the first
    // write. The scan deliberately did not write it (ChecklistScanOptions.contextStage === ''); it used
    // to, which meant this command wrote the same file twice, the first time with an empty diffDir.
    // `scan.changedFiles` is passed through so the context is not recomputed from a second git call.
    private async briefReviewers(
        repoRoot: string,
        featureName: string,
        scan: ChecklistScan,
        config: PrGateConfig,
        plan: ReviewRoundPlan,
    ): Promise<ReviewerBriefing[]> {
        if (plan.basis.unresolved) return [];
        const changedFiles = plan.round > 1 ? plan.changedFiles : scan.changedFiles;
        const manifest = await this.materializer.materialize(
            repoRoot,
            featureName,
            plan.basis,
            changedFiles,
            config.reviewDiffExclude,
        );
        const diffDir = this.materializer.diffDirFor(repoRoot, featureName);
        scan.context = await this.prContextWriter.ensure(
            repoRoot,
            featureName,
            plan.basis,
            'stage2-review',
            changedFiles,
            diffDir,
        );
        // ONLY the checklists still owed a verdict (issue #863). A green or yellow CARRIES whatever changed
        // since (issue #1053) — the scan left it in `reviewed` — so briefing it again would pay a reviewer to
        // re-read code it already judged. A later round re-briefs exactly the previous round's REDS.
        const reviewedIds = new Set(scan.reviewed.map((r: RequiredChecklist): string => r.id));
        const owed = scan.applicable.filter((r: RequiredChecklist): boolean =>
            plan.round > 1 ? plan.redChecklistIds.includes(r.id) : !reviewedIds.has(r.id),
        );
        const briefings = this.briefingBuilder.build(
            repoRoot,
            scan,
            owed,
            manifest,
            diffDir,
            config,
        );
        const dir = this.reviewerInstructions.instructionsDirFor(repoRoot, featureName);
        fs.rmSync(dir, { recursive: true, force: true }); // stale instructions read as current are worse than none
        fs.mkdirSync(dir, { recursive: true });
        for (const b of briefings) {
            b.round = plan.round;
            b.maxRounds = plan.maxRounds;
            new ReviewPoolPlanner().bindBriefing(b, plan.pools);
            b.verdictPath = this.reviewJsonService.checklistResultPath(
                scan.summaryPath,
                b.checklistId,
                plan.round,
            );
            b.remediationOnly = plan.round > 1;
            if (b.remediationOnly) {
                b.previousVerdictPath = this.reviewJsonService.checklistResultPath(
                    scan.summaryPath,
                    b.checklistId,
                    plan.round - 1,
                );
                b.remediationPath = this.rounds.fixesPath(scan.summaryPath, plan.round - 1);
            }
            fs.writeFileSync(
                this.reviewerInstructions.pathFor(repoRoot, featureName, b.checklistId),
                this.reviewerInstructions.render(b),
            );
        }
        return briefings;
    }

    /**
     * What the AI must do next — rendered by `ReviewReport`, which owns the ordering.
     *
     * The rendering moved OUT of this command so the ordering could be asserted on as a string. It had a
     * real bug: the zero-checklist notice signed off with "Carry on and run: pnpm wp-finish-upsert-pr"
     * while the block right beneath it said to write summary.json first. An agent that reads top to bottom
     * obeyed the first line and posted a PR with no review at all.
     */
    // eslint-disable-next-line @typescript-eslint/max-params
    private report(
        repoRoot: string,
        featureName: string,
        scan: ChecklistScan,
        briefings: readonly ReviewerBriefing[],
        plan: ReviewRoundPlan,
        config: PrGateConfig,
        ticket: WorkTicket,
        sizing?: ReviewerSizing,
    ): void {
        const input = new ReviewReportInput(repoRoot, featureName, scan.summaryPath, ticket.args);
        input.sizing = sizing;
        input.tiers = sizing === undefined ? [] : config.reviewer.tiers.slice();
        input.definedCount = scan.defined.length;
        input.applicableCount = scan.applicable.length;
        input.reviewed = scan.reviewed.slice();
        input.formatErrors = scan.formatErrors.slice();
        input.briefings = briefings.slice();
        input.independentChecklistIds = scan.applicable
            .filter((r): boolean => r.repairAcceptance === 'independent')
            .map((r): string => r.id);
        input.dedicatedChecklistIds = scan.applicable
            .filter((r): boolean => r.reviewerAssignment === 'dedicated')
            .map((r): string => r.id);
        input.refused = this.refusals(scan);
        input.reviewer = config.reviewer;
        // Straight off the SCAN — the one place reviewer suppression (`reviewerAgents: 0`) is decided. This
        // command deliberately does NOT decide it again: a second read is a second answer, and the
        // command that lists and the command that blocks would be free to disagree about whether a branch
        // was reviewed. See ChecklistScanner.
        input.reviewersSuppressed = scan.reviewersDisabled;
        input.suppressed = scan.suppressed.slice();
        input.pools = plan.pools ?? this.receipts.read(repoRoot, featureName)?.pools;
        input.round = plan.round;
        input.maxReviewerRounds = plan.maxRounds;
        input.roundAction = plan.action;
        input.redChecklistIds = plan.redChecklistIds.slice();
        input.orangeChecklistIds = plan.orangeChecklistIds.slice();
        input.notBriefed = scan.notBriefed.slice();
        input.standings = scan.standings.slice();
        // `say`: this block IS the next action — which reviewers to spawn, where summary.json goes, and
        // the command after that. Capturing it into the log would leave the terminal with a pointer and
        // no instruction, which is the one thing this stage may never do.
        this.stageConsole.say(this.reviewReport.render(input));
    }

    /**
     * The applicable checklists that ALREADY ANSWERED and refused, each with its refusal rendered by the ONE
     * renderer `wp-finish-upsert-pr` also uses.
     *
     * Stage ② had the identical defect finish did: a refused checklist has no passing verdict, so it is not
     * in `scan.reviewed`, so it was printed as an ordinary owed reviewer and re-instructed word for word —
     * and an agent that obeys spawns it against unchanged code, gets the same refusal, and loops one stage
     * earlier than the loop that was reported.
     *
     * Nothing is moved: a red verdict stays on disk as its round's record, and the next round's verdict is a
     * new file (issue #1053). The review path IS passed, because the ship-anyway route the refusal prints is a
     * command that writes `override-<id>.json` beside it.
     */
    private refusals(scan: ChecklistScan): RefusedReviewer[] {
        const refused = this.reviewJsonService.refusedChecklists(scan.applicable, scan.results);
        return refused.map(
            (req: RequiredChecklist): RefusedReviewer =>
                new RefusedReviewer(
                    req.id,
                    this.reviewJsonService.refusalError(
                        req,
                        this.reviewJsonService.resolveVerdict(req, scan.results),
                        scan.summaryPath,
                    ),
                ),
        );
    }
}
