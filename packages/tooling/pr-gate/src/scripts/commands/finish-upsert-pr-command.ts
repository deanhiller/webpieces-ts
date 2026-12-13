import { DesignPhaseGate } from '../workflow/design-phase';
import { WorkRecordReader, PHASE_DESIGN_DISABLED, PHASE_DESIGN_UX_DISABLED } from '@webpieces/repo-workflow-core';
import { gitCheckout } from '@webpieces/tooling-common';
import * as fs from 'fs';
import * as path from 'path';
import { loadAndValidate, prDirFor, summaryJsonPath, PrSummary, AddressedIssue, RequiredChecklist, ChecklistVerdict, writeTemplate, RepoRootFinder, ReviewJsonService, GateTokenService, VisualReviewContract, TICKET_ARGS } from '@webpieces/rules-config';
import { GitProcessApi, InformAiError, NativeProcessApi } from '@webpieces/tooling-common';
import { toError } from '@webpieces/tooling-common/to-error';
import { injectable, bindingScopeValues } from 'inversify';
import { AiBranchName } from '../workflow/git-readAiBranchName';
import { BranchNaming } from '../workflow/branch-naming';
import { ChecklistScan, ChecklistScanOptions, ChecklistScanner } from '../workflow/checklist-scanner';
import { ReviewPolicyGate } from '../workflow/review-policy-gate';
import { ReviewerVerdictGate } from '../workflow/reviewer-verdict-gate';
import { GitExec } from '../workflow/git-exec';
import { QueuePriority } from '../buildd/build-daemon-protocol';
import { BuildAffected, BuildGateOptions, QUEUE_PLACE_FIFO } from '../workflow/build-affected';
import { WorkTicket, WorkTicketArgs } from '../workflow/work-ticket';
import { BuildGateLog, FINISH_STAGE, REVIEW_STAGE } from '../workflow/build-gate-log';
import { MergeState } from '../workflow/merge-state';
import { ReviewStageReceiptService } from '../workflow/review-stage-receipt';
import { ReviewRoundStateService } from '../workflow/review-round-state';
import { StageOutputLog, FINISH_CONSOLE_LOG } from '../workflow/stage-output-log';
import { PrMerger, MergeIntent, MergeOutcome, MERGE_RESULT_FAILED } from '../workflow/pr-merger';
import { FinishBanner, FinishBannerInput } from '../workflow/finish-banner';
import { MergeBodyTempFile } from '../workflow/merge-body-temp-file';
import { GatedPrPublisher, PrBodyDraft } from '../workflow/gated-pr-publisher';
import { ProvenanceEnforcer, ProvenanceReport } from '../workflow/provenance-enforcer';
import { PrCommentRequest, PrCommentUpserter } from '../workflow/pr-comment-upserter';
import { SquashSettingsEnforcer } from '../workflow/squash-settings-enforcer';
import { TriggeredChecklist } from '../workflow/checklist-detector';
import { Dashboard, DashboardInput, ChecklistRow, DETAIL_COMMENT_MARKER } from '../../dashboard/dashboard';
import { ChecklistCommentRenderer, CHECKLIST_COMMENT_MARKER } from '../../dashboard/checklist-comment-renderer';
import { ChecklistCommentRow } from '../../dashboard/checklist-comment-row';
import { AuthorIdentityResolver } from '../../dashboard/author-identity';
import { IssueReferences } from '../../dashboard/issue-references';
import { HotfixRedirect } from '../workflow/hotfix-redirect';
import { PostedBranch, PostedPrArchive } from '../workflow/posted-pr-archive';

const SEP = '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n';

/**
 * The three inputs the PR COMMENTS are rendered from, bundled so `publishAll` takes one parameter for
 * them instead of three it only forwards. Data-only, per CLAUDE.md.
 */
class PrCommentSources {
    scan: ChecklistScan;
    review: PrSummary;
    provenance: ProvenanceReport;

    constructor(scan: ChecklistScan, review: PrSummary, provenance: ProvenanceReport) {
        this.scan = scan;
        this.review = review;
        this.provenance = provenance;
    }
}

/**
 * Everything the PR upsert needs. Data-only, per CLAUDE.md — it replaced a 5-positional-parameter method
 * once `tokenSuffix` had to travel too, so the body can be re-rendered with the PR's own URL after
 * `gh pr create` returns it (see the INVARIANT comment in upsertPr).
 */
class PrUpsertRequest {
    repoRoot = '';
    baseBranch = '';
    title = '';
    /** The description as first published — rendered with whatever URL was known at the time. */
    body = '';
    /**
     * The hidden gate-token marker exactly as appended to `body`, so a re-render can reproduce the same
     * bytes. Kept separate from `body` because Dashboard renders the human/git-log half and must not know
     * about HMACs.
     */
    tokenSuffix = '';
    input: DashboardInput;

    constructor(input: DashboardInput) {
        this.input = input;
    }
}

// A resolved PR's number + web URL. Both '' when the PR can't be resolved (e.g. create failed).
class PrRef {
    number: string;
    url: string;

    constructor(number: string, url: string) {
        this.number = number;
        this.url = url;
    }
}

// The outcome of the whole upsert: the PR number + web URL ('' each when unresolved) plus what actually
// happened to the merge, so the final summary reports the REAL result rather than assuming success. The
// URL is carried so the closing block can hand the AI a clickable link to relay to the user verbatim.
class UpsertResult {
    prNumber: string;
    prUrl: string;
    merge: MergeOutcome;

    constructor(prNumber: string, prUrl: string, merge: MergeOutcome) {
        this.prNumber = prNumber;
        this.prUrl = prUrl;
        this.merge = merge;
    }
}

// STAGE ③ — FINISH of the AI-first PR flow, and the ONLY command that posts PRs. Runs after
// `wp-review-upsert-pr` verified the branch and the AI spawned the reviewers + wrote summary.json.
//
// In order: (1) REFUSE on an unvalidated 3-point merge and REQUIRE stage ②'s receipt; (2) REQUIRE
// summary.json + every reviewer's verdict + provenance; (3) run the build gate UNLESS the receipt already
// covers this exact HEAD; (4) render the dashboard; (5) create/update the PR via `gh`.
//
// It no longer FINALIZES a merge — stage ② does. Two commands owning conflict-resolution validation is two
// implementations that drift, and finalizing here came too late to help anyway: the reviewers had already
// reviewed the pre-merge tree by then.
@injectable(bindingScopeValues.Singleton)
export class FinishUpsertPrCommand {
    constructor(
        private readonly repoRootFinder: RepoRootFinder,
        private readonly aiBranchName: AiBranchName,
        private readonly workTicketArgs: WorkTicketArgs,
        private readonly branchNaming: BranchNaming,
        private readonly gitExec: GitExec,
        private readonly buildAffected: BuildAffected,
        private readonly buildLog: BuildGateLog,
        private readonly mergeState: MergeState,
        private readonly prMerger: PrMerger,
        private readonly publisher: GatedPrPublisher,
        private readonly dashboard: Dashboard,
        private readonly authorIdentity: AuthorIdentityResolver,
        // The 2nd PR comment. Its own class because it is its own surface — see ChecklistCommentRenderer.
        private readonly checklistComment: ChecklistCommentRenderer,
        private readonly checklistScanner: ChecklistScanner,
        private readonly verdictGate: ReviewerVerdictGate,
        private readonly reviewJsonService: ReviewJsonService,
        private readonly gateTokenService: GateTokenService,
        // Owns the reviewer-provenance integrity check and its audit record — see ProvenanceEnforcer.
        private readonly provenanceEnforcer: ProvenanceEnforcer,
        // NOTE: ChecklistInstructionsService is deliberately NOT injected here any more. Its "You MUST run
        // these N reviewer subagent(s)" block is now rendered by ReviewerVerdictGate and ONLY for checklists
        // that genuinely never ran, so no other code path in this command can print it at a refusal.
        private readonly receipts: ReviewStageReceiptService,
        private readonly banner: FinishBanner,
        // `gh pr merge --body-file` takes a path, so the bytes just published as the PR description are
        // spilled to a throwaway file for the length of one `gh` call. Nothing durable — the PR holds it.
        private readonly mergeBodyFile: MergeBodyTempFile,
        // ONE marker-keyed upsert, shared by both PR comments (the full dashboard and the checklist).
        private readonly commentUpserter: PrCommentUpserter,
        // Pins the two GitHub repo settings that decide whether a UI merge writes the body we just
        // rendered. Server-side, so no config can express them — see SquashSettingsEnforcer.
        private readonly squashSettings: SquashSettingsEnforcer,
        private readonly stageConsole: StageOutputLog,
        private readonly hotfixRedirect: HotfixRedirect,
        private readonly rounds: ReviewRoundStateService,
        private readonly git: GitProcessApi,
        private readonly processes: NativeProcessApi,
        private readonly postedArchive: PostedPrArchive,
    ) {}

    /**
     * Runs with this stage's console CAPTURED to a file (see StageOutputLog). What still reaches the
     * terminal is what an agent must act on: the build heartbeat and result, and the closing banner with
     * the PR link and whatever is still owed. The dashboard computation, the gh round trips and the
     * comment upserts are in the file.
     */
    async run(ticket: WorkTicket, priority: QueuePriority): Promise<void> {
        // A /hotfix/ branch is published by wp-upsert-hotfix-pr, never by this stage (issue #1057).
        this.hotfixRedirect.assertNotHotfix('wp-finish-upsert-pr');
        const repoRoot = this.repoRootFinder.resolveRepoRoot(process.cwd());
        new DesignPhaseGate().root(process.cwd(), repoRoot);
        const posted = await this.stageConsole.withCapture(repoRoot, FINISH_CONSOLE_LOG, (): Promise<PostedBranch> => this.runStage(repoRoot, ticket, priority));
        // The LAST step, after the capture has closed so the stage's console log is complete before it
        // moves: carry a linked worktree's state into the primary clone (issue #1530). Only when a PR
        // went up — a run that died before publishing never reaches here, and stays re-runnable (#1114).
        process.stdout.write(this.postedArchive.archive(repoRoot, posted, 'wp-finish-upsert-pr'));
    }

    private async runStage(repoRoot: string, ticket: WorkTicket, priority: QueuePriority): Promise<PostedBranch> {
        // Refresh the AI-facing workflow doc so it's present + current for any failure message to cite.
        writeTemplate(repoRoot, 'webpieces.git-workflow.md');
        // 1. REQUIRE stage ② — see assertStageTwoRan. Returns true when its receipt covers THIS commit,
        //    which is what lets the build gate below be skipped rather than re-run for a foregone answer.
        const featureName = await this.aiBranchName.getFeatureName();
        const loaded = loadAndValidate(repoRoot);
        new DesignPhaseGate().assert(repoRoot, loaded.commands.startWork);
        const config = loaded.prGate;
        const buildAlreadyGreen = await this.assertStageTwoRan(repoRoot);

        // 2. REQUIRE the AI-authored summary.json (throws InformAiError with the schema if missing/invalid).
        //    Compute the consumer checklists this diff triggered FIRST so an unacknowledged BLOCK throws
        //    here — BEFORE any `gh pr create` — matching the guarantee buildCommand already provides.
        // The SAME scan wp-review-upsert-pr runs, with filterAlreadyReviewed:true so `outstanding` is exactly what
        // still owes a verdict (Z of N of X). Sharing the computation is the point: the command that REPORTS
        // and the command that GATES must not be able to disagree about what is owed. review-round<N>-<id>.json files
        // persist locally, so a re-run re-validates the EXISTING verdicts against the (possibly changed)
        // applicable set for free — an unchanged checklist needs no re-review, a newly-applicable one refuses
        // until its file is written.
        // The scan judges ONLY the checklists that were briefed (issue #1053) — never one a later commit newly
        // triggered — and it has already folded every recorded orange fix into its results.
        const scan = await this.checklistScanner.scan(repoRoot, config.checklists, new ChecklistScanOptions(config.maxReviewerRounds, true, 'stage3-finish'));
        const required = scan.applicable;
        // The applicable checklists that are supposed to HAVE a verdict — everything except the optional ones
        // nobody ran. Used for provenance and for the dashboard rows, both of which ask "who reviewed this?"
        // and would otherwise demand an answer from a review the human declined: provenance would refuse the
        // PR because a subagent that was never meant to run cannot be proven to have run, and the dashboard
        // would render a MISSING verdict for it.
        const verdicted = this.verdictedOf(scan);
        // FAIL FAST on an unclear checklist, BEFORE summary.json is parsed and before the build gate runs. A
        // missing reviewer is not a summary.json defect (folding it in made the AI fix the wrong thing), and
        // nobody should wait on a build to be told a reviewer never ran. ReviewerVerdictGate owns the
        // distinction between unreadable / ORANGE / REFUSED / never-ran.
        this.verdictGate.assertEveryReviewerRan(scan);
        new ReviewPolicyGate().assert(scan.summaryPath, repoRoot);
        const review = this.reviewJsonService.loadSummaryJson(summaryJsonPath(repoRoot, featureName), required, '', scan.orangeFixes);
        this.applyRoundAudits(review, scan, this.receipts.read(repoRoot, featureName)?.maxReviewerRounds || config.maxReviewerRounds);
        this.assertIssueReferences(ticket, review, summaryJsonPath(repoRoot, featureName));

        // 2c. For every verdicted checklist, VERIFY (from the harness's own artifacts) that a real reviewer
        //     SUBAGENT actually ran on this branch — the coding agent may not self-certify. Its NAME is not
        //     checked; see SubagentProvenanceService.isReviewerRun. Absent CLAUDE_CODE_SESSION_ID this skips with a warning (CI / plain terminal).
        const currentBranch = await this.gitExec.currentBranch(process.cwd());
        const provenance = await this.provenanceEnforcer.enforce(verdicted, currentBranch, repoRoot, config);

        // 2b. The build gate validates the WORKING TREE but we push HEAD — so they MUST be identical.
        await this.gitExec.assertCleanTree(repoRoot);

        // 3. Build gate, then post the gated body, then push (that ORDER — see GatedPrPublisher).
        await this.runOrSkipBuildGate(repoRoot, buildAlreadyGreen, ticket, priority);
        const base = this.branchNaming.baseBranchName(await this.gitExec.currentBranch(process.cwd()));

        process.stdout.write('\n' + SEP + '📋 Dashboard + PR\n' + SEP + '\n');
        const title = await this.prTitleFrom(review);
        const input = await this.computeDashboardInput(repoRoot, true, review, title, verdicted, scan);
        const result = await this.publishAll(repoRoot, base, input, new PrCommentSources(scan, review, provenance));
        this.snapshotPublishedReview(repoRoot, featureName, result);

        // The closing recap + the clickable-link directive, BOTH derived from the real merge outcome.
        // Nothing here may hard-code success: a stranded PR under a green checkmark is how PRs got
        // abandoned (see FinishBanner).
        // The addressesIssues URLs make the banner's "update your ticket" reminder concrete (issue #1453).
        const ticketUrls = review.addressesIssues.map((issue: AddressedIssue): string => issue.url);
        const bannerInput = new FinishBannerInput(result.prNumber, result.prUrl, title, base, result.merge, ticketUrls);
        // `say`: the PR link and what is still owed are the whole reason a caller ran this command, and a
        // not-done outcome carries the commands that fix it. Neither may end up only in a log file.
        this.stageConsole.say(this.banner.render(bannerInput));
        this.stageConsole.say(this.banner.linkDirective(bannerInput));
        return new PostedBranch(result.prNumber, base, featureName);
    }

    /**
     * Two FAIL-FAST checks on summary.json's issue references, before the build gate. The ticket this stage
     * was run for must be one summary.json says the PR addresses (#1491) — catches a mistyped number before
     * it names a build, or a PR, after the wrong ticket; not asked of `none`. Then a hand-written closing
     * reference in the summary (issue #1310): renderPrBody re-judges the final bytes; this only moves the
     * common case ahead of a slow build.
     */
    private assertIssueReferences(ticket: WorkTicket, review: PrSummary, summaryPath: string): void {
        if (!ticket.isNone() && !this.workTicketArgs.isAddressed(ticket, review.addressesIssues)) {
            throw this.workTicketArgs.notAddressed(ticket, review.addressesIssues, summaryPath);
        }
        new IssueReferences().assertNoStrayClosingReferences(review.summary, review.addressesIssues, `pnpm wp-finish-upsert-pr ${ticket.args}`);
    }

    private applyRoundAudits(review: PrSummary, scan: ChecklistScan, maxReviewerRounds: number): void {
        for (const result of review.results) {
            const trail = this.rounds.auditTrail(scan.summaryPath, result.id, maxReviewerRounds);
            const visual = new VisualReviewContract().publication(scan.summaryPath, result.id, result.round, result.visualEvidence, scan.basis.headSha);
            if (trail !== '') result.output = trail;
            result.output += visual;
            if (result.remediation !== '' && trail !== '') result.remediation = `${trail}\n\n#### Final state\n${result.remediation}`;
            if (result.remediation !== '') result.remediation += visual;
        }
    }

    // Validate + commit + finalize a 3-point merge the AI resolved, if one is in progress. Finalizing here
    // does NOT push (pushRemote=false): this command pushes exactly ONCE, from GatedPrPublisher, and only
    // after summary.json + every BLOCK checklist + the build gate pass and the gated PR body is written.
    /**
     * The build gate — SKIPPED when stage ②'s receipt already covers this exact HEAD.
     *
     * The gate is authoritative per-COMMIT, not per-command: re-running it on a tree that has not moved
     * since stage ② verified it buys nothing and costs a full `nx affected`. That skip is what makes the
     * three-stage flow cost ONE build rather than two, and it is why moving the gate earlier was affordable.
     */
    // eslint-disable-next-line @typescript-eslint/max-params
    private async runOrSkipBuildGate(
        repoRoot: string, alreadyGreen: boolean, ticket: WorkTicket, priority: QueuePriority,
    ): Promise<void> {
        if (alreadyGreen) {
            // `say`, for the same reason the gate's own two lines are: a caller watching for a build needs
            // to be told, live, that there is not going to be one.
            this.stageConsole.say('\n🛠️  Build gate: already green for this commit (stage ② receipt) — skipping the rebuild.\n' + await this.skippedBuildLogNote(repoRoot));
            return;
        }
        await this.buildAffected.runBuildGate(repoRoot, new BuildGateOptions('🛠️  Build gate (authoritative)', `pnpm wp-finish-upsert-pr ${ticket.args}`, 'Build failed — no PR created/updated.', FINISH_STAGE, QUEUE_PLACE_FIFO, ticket, priority));
    }

    /**
     * When the gate is SKIPPED and build-log capture is on, name STAGE ②'s log — the one build that
     * actually ran for this commit. Deliberately never names a finish-stage log: no finish build ran, and
     * pointing at a file this command did not write would claim a build that did not happen.
     *
     * The path is recomputed rather than stored, and that is sound precisely BECAUSE this branch is only
     * reached when the receipt covers the current HEAD: same worktree, same branch, same sha ⇒ the same
     * deterministic filename stage ② wrote. Empty string when the file is gone — a log that was reaped or
     * never written must not be named as though a reader could open it.
     */
    private async skippedBuildLogNote(repoRoot: string): Promise<string> {
        const log = await this.buildLog.existingLogFor(repoRoot, REVIEW_STAGE);
        return log === '' ? '' : `   Stage ②'s full build output: ${log}\n`;
    }

    /**
     * The two stage-② preconditions, together: no unvalidated merge, and a receipt proving stage ② ran.
     * Returns true when that receipt covers the CURRENT HEAD, i.e. the build gate can be skipped.
     */
    private async assertStageTwoRan(repoRoot: string): Promise<boolean> {
        await this.assertNoUnvalidatedMerge(repoRoot);
        return this.assertReviewStageRan(repoRoot, await this.aiBranchName.getFeatureName(), await this.gitOut(['rev-parse', 'HEAD']));
    }

    /**
     * REFUSE while a 3-point merge is still unvalidated — do not finalize it here.
     *
     * This command used to do the finalizing itself. Finalizing means validating a conflict resolution, and
     * two commands owning that means two implementations that can drift; `PrContextWriter`'s docstring
     * records this codebase already paying for exactly that once. It also came too late to matter: by the
     * time finish ran, the reviewers had already reviewed the pre-merge tree.
     *
     * So stage ② owns it, and finish only checks. Nothing is lost — the recovery is one command away, and
     * running it also builds the merged tree and re-briefs the reviewers against it, which finalizing here
     * never did.
     */
    private async assertNoUnvalidatedMerge(repoRoot: string): Promise<void> {
        const home = this.mergeState.mergeDirFor(repoRoot, await this.aiBranchName.getFeatureName());
        const activeDir = this.mergeState.findActiveMergeRunDir(home);
        const marker = activeDir ? this.mergeState.readMergeMarker(activeDir) : null;
        if (!activeDir || !marker || marker.validated) return;
        throw new InformAiError(
            '⛔ NO PR — a 3-point merge on this branch is still unvalidated, so nothing here has been\n' +
                'verified: the conflict resolution is unchecked, the merged tree was never built, and any\n' +
                'reviewer that ran judged the PRE-merge code.\n\n' +
                `Conflicted file(s): ${marker.conflictedFiles.join(', ')}\n\n` +
                'Resolve them (see .webpieces/instruct-ai/webpieces.mergeprocess.md), then run:\n' +
                `  pnpm wp-review-upsert-pr ${TICKET_ARGS}\n` +
                'It validates the resolution, commits it, builds it, and re-briefs the reviewers.',
        );
    }

    /**
     * REQUIRE stage ② (`wp-review-upsert-pr`) to have run, and report whether it ran on THIS commit.
     *
     * Returns true when the receipt matches the current HEAD — the caller then skips its own build, because
     * the receipt IS the gate for that sha and rebuilding an unchanged tree is a second full `nx affected`
     * run for a foregone answer.
     *
     * Without this check a repo with NO checklists has nothing forcing stage ②: `assertEveryReviewerRan`
     * is vacuous, and summary.json — the only other interlock — is a file the AI writes itself. It could
     * write it and come straight here, skipping the merge validation and the build entirely.
     */
    private assertReviewStageRan(repoRoot: string, featureName: string, headSha: string): boolean {
        const receipt = this.receipts.read(repoRoot, featureName);
        if (receipt === null) {
            throw new InformAiError(
                '⛔ NO PR — stage ② never ran on this branch. That means the 3-point merge is unvalidated,\n' +
                    'the build gate has not run, no diff was extracted, and no reviewer was briefed.\n\n' +
                    `Run:  pnpm wp-review-upsert-pr ${TICKET_ARGS}\n` +
                    '(then spawn the reviewers it names, write summary.json, and re-run this command)',
            );
        }
        if (receipt.buildHeadSha === headSha) return true;
        // Not fatal, and never a re-review (issue #1053): a green or yellow verdict stands whatever changed
        // since, and only a RED with a round left ever opens another round. Suggesting a re-review here
        // would be an instruction the gate itself refuses. It is never silent either: the build re-runs.
        process.stderr.write(
            `\n⚠️  HEAD moved since stage ② built (built ${receipt.buildHeadSha.slice(0, 8) || 'unknown'}, now ${headSha.slice(0, 8)}).\n` +
                '   The build gate will re-run. No further review runs for this: every verdict is carried forward\n' +
                '   from the reviewed tree, and the PR records that the reviewers judged an earlier commit.\n\n',
        );
        return false;
    }

    /**
     * Snapshot the published intent without consuming the active summary (issue #1114). A same-PR
     * update carries reviewer verdicts and can also carry unchanged intent. Stage ② requires the author
     * to refresh metadata that changed BEFORE reviewers read it. Snapshots never become active input.
     *
     * ONLY on a PR that actually went up. A run that died before publishing must stay re-runnable without
     * making the AI rewrite a review that was never used, and prNumber === '' is exactly that case.
     * Non-fatal: the PR is live by here, so an unwritable archive warns rather than failing the command.
     */
    private snapshotPublishedReview(
        repoRoot: string,
        featureName: string,
        result: UpsertResult,
    ): void {
        if (result.prNumber === '') return;
        // webpieces-disable no-unmanaged-exceptions -- chokepoint: the PR is already up; a failed archive must not fail the command
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            const snapshot = this.reviewJsonService.snapshotSummaryJson(
                summaryJsonPath(repoRoot, featureName),
            );
            process.stdout.write(
                `   saved published summary → ${snapshot} (audit only); active summary.json retained ✓\n`,
            );
            // Beside it, so an archived review keeps the transcript links belonging to the round that
            // produced it — a review whose provenance was overwritten by the NEXT round audits nothing.
            this.provenanceEnforcer.archiveRecord(prDirFor(repoRoot, featureName));
        } catch (err: unknown) {
            const error = toError(err);
            process.stderr.write(
                `⚠️  Could not snapshot summary.json (non-fatal — the PR is already up): ${error.message}\n`,
            );
        }
    }

    private async gitOut(args: string[]): Promise<string> {
        const result = await this.git.run(args);
        return result.ok ? result.stdout.trim() : '';
    }

    // The user-facing PR title: the AI-authored review.title, or — if omitted — a readable fallback
    // derived from the stable feature name (NEVER the internal `Squash merge of <branch>` commit subject).
    private async prTitleFrom(review: PrSummary): Promise<string> {
        if (review.title !== '') return review.title;
        return (await this.aiBranchName.getFeatureName()).replace(/[-/]+/g, ' ').trim();
    }

    // eslint-disable-next-line @typescript-eslint/max-params
    private async computeDashboardInput(
        repoRoot: string,
        buildPassed: boolean,
        review: PrSummary,
        title: string,
        required: readonly RequiredChecklist[],
        scan: ChecklistScan,
    ): Promise<DashboardInput> {
        const loaded = loadAndValidate(repoRoot);
        new DesignPhaseGate().assert(repoRoot, loaded.commands.startWork);
        const config = loaded.prGate;
        const forkPoint = await this.gitOut(['merge-base', 'origin/main', 'HEAD']);
        const featureHead = await this.gitOut(['rev-parse', 'HEAD']);
        const mainHead = await this.gitOut(['rev-parse', 'origin/main']);
        const range = `${forkPoint}..${featureHead}`;
        const changedFiles = (await this.gitOut(['diff', range, '--name-only']))
            .split('\n')
            .filter((f: string): boolean => f.trim() !== '');
        const patch = await this.gitOut(['diff', range]);

        const gateResults = this.dashboard.computeGateResults(config.gates, changedFiles);
        const disables = this.dashboard.countAddedDisables(patch);
        const rows = this.checklistRows(required, review);
        // buildCommand travels into the dashboard so the PR-body footer can NAME the command that vouched
        // for this commit. The footer used to assert "build ran via nx affected" on every repo, which was
        // simply false wherever buildCommand is not nx.
        // `scan.suppressed.length`, never `scan.reviewersDisabled` alone: the dashboard and the commit
        // body have to state HOW MANY reviewers were killed, because a suppressed 4 and an applicable 0
        // are different facts that both render as an empty `rows`. See DashboardInput.
        const input = new DashboardInput(title, gateResults, disables, buildPassed, forkPoint, featureHead, mainHead, review, rows, this.buildAffected.resolveBuildCommand(repoRoot), scan.suppressed.length, this.authorIdentity.resolve(review.model), false);
        input.experimentDisabledIds = [...scan.experimentDisabledIds];
        const workBranch = gitCheckout.branch(repoRoot);
        const work = workBranch === null ? null : new WorkRecordReader().forBranch(repoRoot, workBranch);
        if (work && [PHASE_DESIGN_DISABLED, PHASE_DESIGN_UX_DISABLED].includes(work.phase))
            input.experimentDisabledIds.push(work.phase === PHASE_DESIGN_DISABLED ? 'design experiment' : 'design UX experiment');
        input.reviewPools = this.receipts.read(
            repoRoot,
            await this.aiBranchName.getFeatureName(),
        )?.pools;
        input.notBriefed = scan.notBriefed.map((r: RequiredChecklist): string => r.id);
        return input;
    }

    /**
     * The applicable checklists MINUS the optional ones nobody ran.
     *
     * Not folded into `ChecklistScan` as yet another field: `applicable` (what matched) and `optionalNotRun`
     * (what was declined) are both facts about the scan, whereas this is one command's view of them, and the
     * roster comment deliberately wants the OTHER view — it lists the declined ones precisely so the PR does
     * not imply they passed.
     */
    private verdictedOf(scan: ChecklistScan): RequiredChecklist[] {
        const skipped = new Set(scan.optionalNotRun.map((r: RequiredChecklist): string => r.id));
        return scan.applicable.filter((r: RequiredChecklist): boolean => !skipped.has(r.id));
    }

    // Pair each matched checklist with its resolved verdict for the dashboard.
    //
    // A checklist reaching this point is always PASS, WARN or OVERRIDDEN, and the reason is ReviewerVerdictGate
    // — NOT loadSummaryJson. The gate runs one line earlier and throws on every other state (FAIL, MISSING,
    // BAD_FORMAT), so loadSummaryJson's own checklist validation can no longer be the thing that rejects them;
    // it re-validates the same set and finds it clean. This comment used to credit loadSummaryJson, which made
    // the ordering look deliberate while the gate's generic "no verdict yet" message masked every refusal.
    // WARN belongs in that list: yellow SHIPS, so it is not outstanding and reaches the dashboard.
    private checklistRows(required: readonly RequiredChecklist[], review: PrSummary): ChecklistRow[] {
        return required.map((req: RequiredChecklist): ChecklistRow => {
            const verdict = this.reviewJsonService.resolveVerdict(req, review.results);
            return new ChecklistRow(req.id, verdict.status, verdict.detail);
        });
    }

    /**
     * One comment row per DEFINED checklist — matched or not — pairing the roster's match evidence with the
     * resolved verdict. Built from `scan.roster` rather than from the applicable set: the skipped ones are
     * absent from `applicable` by construction, and their "why not" evidence (the configured globs and the
     * changed-file total) exists nowhere else without recomputing the diff a second way.
     */
    private commentRows(scan: ChecklistScan, review: PrSummary, provenance: ProvenanceReport): ChecklistCommentRow[] {
        // checklist id -> did its reviewer open the diff. Absent ⇒ not assessed, which prints nothing (see ChecklistCommentRow.diffRead).
        const readByChecklist = new Map<string, boolean>();
        for (const e of provenance.evidence) readByChecklist.set(e.checklistId, e.readDiff);
        const judged = new Set(scan.applicable.map((r: RequiredChecklist): string => r.id));
        const notBriefed = new Set(scan.notBriefed.map((r: RequiredChecklist): string => r.id));
        return scan.roster.entries.map((entry: TriggeredChecklist): ChecklistCommentRow => {
            // A briefed checklist is judged whether or not the final diff still matches it (the set is
            // frozen at the briefing, issue #1053); a newly-triggered one is shown, never judged.
            const ran = judged.has(entry.def.id) || entry.matchedFiles.length > 0;
            const req = new RequiredChecklist(entry.def.id, entry.def.reviewer, entry.def.doc, entry.matchedFiles, entry.matchedPatterns, entry.def.required);
            // A skipped checklist has no verdict to resolve — asking for one would report it as MISSING,
            // i.e. as an unreviewed obligation, when in fact it never had one.
            const verdict = ran && !notBriefed.has(entry.def.id) ? this.reviewJsonService.resolveVerdict(req, review.results) : new ChecklistVerdict(entry.def.id, '', '');
            const identity = review.results.find((result): boolean => result.id === entry.def.id);
            const row = new ChecklistCommentRow(identity?.agent ?? 'unknown', identity?.model ?? 'unknown', entry.def.id, verdict.status, verdict.detail, ran, entry.def.patterns, entry.matchedPatterns, entry.matchedFiles, scan.roster.changedFileCount);
            row.reviewerIdentity = provenance.evidence.find((e): boolean => e.checklistId === entry.def.id)?.contextIdentity ?? '';
            row.required = entry.def.required;
            row.notBriefed = notBriefed.has(entry.def.id);
            const read = readByChecklist.get(entry.def.id);
            row.diffRead = read === undefined ? '' : read ? 'yes' : 'no';
            return row;
        });
    }

    // Hidden HMAC gate-token marker (with a leading blank line) to append to the PR body, or '' when the
    // repo sets no gateSalt (byte-identical body to before this feature). Bound to the pushed HEAD sha.
    private gateTokenBody(gateSalt: string, headSha: string): string {
        const marker = this.gateTokenService.gateTokenMarker(gateSalt, headSha);
        return marker === '' ? '' : `\n\n${marker}\n`;
    }

    /**
     * Publish the roster + every reviewer's full `output` as ONE combined PR comment, idempotently (find the
     * marker comment → PATCH it, else POST). Never fatal: by here the PR is already created/updated, so a
     * `gh` failure only warns.
     *
     * Posted on EVERY run of a repo that defines checklists — including one where nothing matched, because
     * "all five were evaluated and none applied" is the good news the old comment could not deliver. The
     * guard is `scan.defined.length`, deliberately NOT the number of rows that ran: a repo with no
     * checklists configured must still see no comment at all (see ChecklistCommentRenderer).
     */
    // eslint-disable-next-line @typescript-eslint/max-params
    private async postChecklistComment(repoRoot: string, prNumber: string, scan: ChecklistScan, review: PrSummary, provenance: ProvenanceReport): Promise<void> {
        if (prNumber === '' || scan.defined.length === 0) return;
        if (!loadAndValidate(repoRoot).prGate.checklistComments) return;
        const request = new PrCommentRequest();
        request.prNumber = prNumber;
        request.marker = CHECKLIST_COMMENT_MARKER;
        request.body = this.checklistComment.render(this.commentRows(scan, review, provenance), provenance.verified, scan.roster.baseResolved, scan.suppressed.length, false);
        request.payloadDir = prDirFor(repoRoot, await this.aiBranchName.getFeatureName());
        request.payloadName = 'checklist-comment.json';
        request.label = 'checklist review comment';
        await this.commentUpserter.upsert(request);
    }

    // The PR, the remote branch, and the local branch all share the one stable feature name. Look up /
    // create / merge against `baseBranch` (baseBranchName tolerates a leftover `…wpN` mid-transition).
    // GatedPrPublisher owns the edit/push/create half and its ORDERING — the gated body goes up before
    // the push, so CI's `synchronize` read cannot see the previous run's token.
    private async upsertPr(request: PrUpsertRequest): Promise<UpsertResult> {
        const repoRoot = request.repoRoot;
        const baseBranch = request.baseBranch;
        const title = request.title;
        const input = request.input;
        const prDir = prDirFor(repoRoot, await this.aiBranchName.getFeatureName());
        fs.mkdirSync(prDir, { recursive: true });
        const bodyFile = path.join(prDir, 'pr-body.md');
        fs.writeFileSync(bodyFile, request.body + '\n');

        const render = (prUrl: string): string => this.dashboard.renderPrBody(input, prUrl) + request.tokenSuffix;
        const published = await this.publisher.publish(baseBranch, title, new PrBodyDraft(bodyFile, request.body, render));
        if (published.createFailed) {
            process.stderr.write('⚠️  gh pr create failed — create the PR manually with the body in:\n  ' + bodyFile + '\n');
            return new UpsertResult('', '', new MergeOutcome(false, false, '⚠️  did NOT merge — there is no PR to merge (gh pr create failed above)', MERGE_RESULT_FAILED));
        }
        const num = published.number;

        // Set the squash-merge SUBJECT to the PR title (+ the `(#N)` GitHub normally appends, which an
        // explicit --subject would otherwise drop) and the BODY to the compact commit summary, so main's
        // history carries the PR title + risk/flags/link — NOT the internal `Squash merge of <branch>`
        // subject GitHub would inherit from the single squash commit on the branch.
        const ref = await this.prRef(baseBranch);
        const subject = ref.number !== '' ? `${title} (#${ref.number})` : title;

        /*
         * THE INVARIANT: the merge body IS the PR description, byte for byte.
         *
         * That is what makes every landing route agree — the GitHub Merge button and a bare `gh pr merge`
         * copy the description via `squash_merge_commit_message: PR_BODY`, while `wp-land-pr` and finish's
         * own auto-merge pass these bytes with `--body-file`. If the two strings could differ, which route
         * landed the commit would change what history says, which is precisely the bug this whole change
         * exists to remove. `pr-body-is-merge-body.spec.ts` pins it.
         *
         * The one wrinkle is the self-link. A brand-new PR has no URL until `gh pr create` returns, so the
         * publisher rendered it with the PREDICTED URL (issue #1418) — or with `prUrl: ''` when the
         * prediction failed. Re-render with the REAL URL; when that differs from what went up (a wrong
         * guess, or no guess), push the corrected description back, so the two strings match and the
         * commit carries its own link. A correct guess needs no edit, so creating the PR fires one event.
         * On every later run the URL was already known before publishing and nothing is re-sent.
         */
        this.publisher.reportPredictedLink(published, ref.number);
        const finalBody = render(ref.url);
        if (finalBody !== published.body) await this.backfillPrBody(ref.number, bodyFile, finalBody);

        // The DURABLE copy of these bytes is the PR description published above; this is a throwaway
        // file because `--body-file` takes a path. `wp-land-pr` reads the description back from GitHub,
        // so nothing here has to survive the process (see decisions/0005).
        const mergeBodyFile = this.mergeBodyFile.write(finalBody + '\n');
        // PrMerger owns the direct-merge / auto-merge-fallback decision AND checks every gh status, so a
        // merge that did not happen is reported as such instead of being swallowed (see pr-merger.ts).
        // REQUIRED config — no default here on purpose. A missing value (an older published
        // rules-config that has no such field) reaches PrMerger as '' and is treated as "do not merge".
        const mergeMode = loadAndValidate(repoRoot).prGate.mergeMode ?? '';
        // `false`: this caller is POLICY-driven — only a config that really says AUTO merges here.
        const outcome = await this.prMerger.merge(baseBranch, subject, mergeBodyFile, new MergeIntent(mergeMode, false));
        return new UpsertResult(ref.number !== '' ? ref.number : num, ref.url, outcome);
    }

    /**
     * Everything the gated flow PUBLISHES, in the one order that is safe — the three surfaces plus the
     * merge, as a single unit.
     *
     *   1. the PR DESCRIPTION = the compact git-log body (+ the hidden gate token), written before the
     *      push so CI's `synchronize` read can never see the previous run's token,
     *   2. the 1st comment = the full dashboard,
     *   3. the 2nd comment = each reviewer's output.
     *
     * The token is bound to the LOCAL HEAD sha and minted here because we only reach this line after the
     * build gate and every BLOCK checklist passed, so minting is legitimate. Nothing about
     * HMAC(salt, HEAD) needs the remote to have the commit yet.
     *
     * Extracted from `run` when the two comments made it 82 lines against a hard 80-line rule — and it
     * earns its own name: these four steps have a REQUIRED order, and the comment explaining that order
     * belongs with them rather than inside a method that also loads config and runs a build gate.
     */
    private async publishAll(repoRoot: string, base: string, input: DashboardInput, sources: PrCommentSources): Promise<UpsertResult> {
        const gateSalt = loadAndValidate(repoRoot).prGate.gateSalt;
        const headSha = await this.gitOut(['rev-parse', 'HEAD']);
        const upsert = new PrUpsertRequest(input);
        upsert.repoRoot = repoRoot;
        upsert.baseBranch = base;
        upsert.title = input.title;
        upsert.tokenSuffix = this.gateTokenBody(gateSalt, headSha);
        // `existingPrUrl` is '' only for a brand-new PR — the publisher then re-renders the body with the
        // PREDICTED URL just before `gh pr create`, and upsertPr back-fills the real one on a miss.
        upsert.body = this.dashboard.renderPrBody(input, await this.existingPrUrl(base)) + upsert.tokenSuffix;
        // Rendering above already refused a stray closing reference; say out loud what merging WILL close.
        // `say`: a wrong closesIssue must be noticed BEFORE landing, so this may not end up only in the log.
        for (const warning of new IssueReferences().closeWarnings(input.review.addressesIssues)) this.stageConsole.say(`${warning}\n`);
        const result = await this.upsertPr(upsert);

        // In the order the PR body's pointer promises: full dashboard 1st, reviewer output 2nd. Both are
        // idempotent by hidden marker and both non-fatal — the PR is up by now, so a `gh` hiccup on a
        // comment must not turn a finished run into a failed one.
        await this.postDetailComment(repoRoot, result.prNumber, input);
        await this.postChecklistComment(repoRoot, result.prNumber, sources.scan, sources.review, sources.provenance);

        // Having just written the description AS the commit body, make sure GitHub will actually use it.
        // Here rather than anywhere earlier because it is about what happens to the artifact we just
        // published, and it must run on EVERY repo — including mergeMode=NONE ones that never reach
        // PrMerger, which are exactly the repos where a UI merge decides what main's history says.
        await this.squashSettings.ensure();
        return result;
    }

    /**
     * Re-publish the description now that the PR's own URL is known (create path only, and only when the
     * predicted URL was wrong or could not be predicted).
     *
     * Non-fatal on purpose. The PR exists, its body already carries a valid gate token for the pushed
     * head, and the code is up — the ONLY thing missing is the self-link on the first line. Aborting a
     * finished run over a cosmetic back-link would be a worse outcome than the missing link, and the very
     * next `wp-finish-upsert-pr` writes it (by then the URL is known before publishing, so it goes up with
     * the body). The merge body still gets the linked version regardless: it is filed from `finalBody`.
     */
    private async backfillPrBody(prNumber: string, bodyFile: string, finalBody: string): Promise<void> {
        if (prNumber === '') return;
        fs.writeFileSync(bodyFile, finalBody + '\n');
        const res = await this.processes.run('gh', ['pr', 'edit', prNumber, '--body-file', bodyFile]);
        if (!res.ok) {
            process.stderr.write("⚠️  Could not add the PR's own link to its description (non-fatal — the PR and the gate\n" + '    token are already up). The next wp-finish-upsert-pr writes it.\n');
            return;
        }
        process.stdout.write('   back-filled the PR description with its own link ✓\n');
    }

    /**
     * The PR's web URL if one is already open for this branch, else '' — read BEFORE publishing so the
     * description can carry its own link on the first render. Only a brand-new PR gets '' (the publisher
     * then predicts its URL, and {@link backfillPrBody} fixes a wrong or missing prediction afterwards).
     */
    private async existingPrUrl(baseBranch: string): Promise<string> {
        return (await this.prRef(baseBranch)).url;
    }

    /**
     * The 1st PR comment: the FULL dashboard — every row including the green ones, the whole summary, the
     * 3-point hash points. This is what the PR description used to be, and moving it here is the entire
     * point of the change: the description is now the git-log body, and a squash commit must not carry a
     * risk table.
     *
     * Posted unconditionally (any repo, checklists or not), because the description's last bullet PROMISES
     * a 1st comment holding the detail. A pointer to a comment that does not exist is worse than no
     * pointer. Non-fatal — the PR is already up, and the description alone is a complete, readable record.
     */
    private async postDetailComment(repoRoot: string, prNumber: string, input: DashboardInput): Promise<void> {
        if (prNumber === '') return;
        const request = new PrCommentRequest();
        request.prNumber = prNumber;
        request.marker = DETAIL_COMMENT_MARKER;
        const detail = this.dashboard.renderDetailComment(input);
        request.body = DETAIL_COMMENT_MARKER + '\n' + detail;
        request.payloadDir = prDirFor(repoRoot, await this.aiBranchName.getFeatureName());
        request.payloadName = 'detail-comment.json';
        request.label = 'full dashboard comment';
        await this.commentUpserter.upsert(request);
    }

    // The PR's number + web URL (for the merge subject `(#N)` and the commit-body back-link). Both ''
    // if it can't be resolved. Rendered via jq into one tab-separated line so no JSON parsing is needed.
    private async prRef(baseBranch: string): Promise<PrRef> {
        const result = await this.processes.run('gh', ['pr', 'view', baseBranch, '--json', 'number,url', '--jq', '"\\(.number)\\t\\(.url)"']);
        if (!result.ok) {
            return new PrRef('', '');
        }
        const parts = result.stdout.trim().split('\t');
        return new PrRef(parts[0] ?? '', parts[1] ?? '');
    }
}
