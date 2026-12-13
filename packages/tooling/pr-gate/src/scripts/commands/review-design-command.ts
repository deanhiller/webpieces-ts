import * as fs from 'fs';
import { ReviewPools, ReviewPoolContract } from '@webpieces/rules-config';
import { ReviewPoolPlanner } from '../workflow/review-pool-planner';
import * as path from 'path';
import { injectable, bindingScopeValues } from 'inversify';
import {
    PrGateConfig,
    RequiredChecklist,
    ReviewerBriefing,
    ReviewerInstructionsService,
    ReviewJsonService,
    StartWorkConfig,
    VERDICT_RED,
    loadAndValidate,
} from '@webpieces/rules-config';
import {
    PHASE_DESIGN_REVIEW,
    PHASE_IMPLEMENT,
    WorkRecordService,
} from '@webpieces/repo-workflow-core';
import { InformAiError } from '@webpieces/tooling-common';

import { ChecklistDetector } from '../workflow/checklist-detector';
import { DeclaredFile, DesignDoc, DesignDocReader } from '../workflow/design-doc';
import { DesignLocation, DesignLocator } from '../workflow/design-locator';
import { DesignPhase } from '../workflow/design-phase';
import { DesignReviewReport } from '../workflow/design-review-report';
import { DesignRevision } from '../workflow/design-revision';
import { ProjectPaths } from '../workflow/project-paths';
import { ReviewRoundStateService } from '../workflow/review-round-state';
import { ReviewStageReceipt, ReviewStageReceiptService } from '../workflow/review-stage-receipt';
import { ReviewerBriefingBuilder } from '../workflow/reviewer-briefing-builder';
import { WorkTicket } from '../workflow/work-ticket';
import { ReviewPolicyGate } from '../workflow/review-policy-gate';

export const REVIEW_DESIGN_COMMAND = 'wp-review-design';

/** `pnpm wp-review-design <tracker> <number>` / `pnpm wp-finish-design <tracker> <number>`. Data-only. */
export class DesignCommandOptions {
    constructor(
        readonly ticket: WorkTicket,
        readonly cwd: string,
    ) {}
}

/**
 * `wp-review-design` (#1529): the design phase's stage ②. It reads design.json, and either
 *   - SKIPS the review — fewer declared paths than `commands.start-work.designReviewMinFiles`, no design
 *     checklist matching them, or `reviewerAgents: 0` — and moves the work straight to IMPLEMENT; or
 *   - briefs the design checklists that match the DECLARED paths (a project counts as `<its dir>/**`),
 *     through the same briefing, instructions, receipt and verdict machinery as the PR flow's stage ②,
 *     with the design's content hash standing in for a commit, and moves the work to DESIGN_REVIEW.
 * Re-run after a round, it plans the next one exactly as stage ② does: wait for owed verdicts, ask for a
 * revised design and recorded fixes after a red, then re-brief ONLY the reds — up to `maxDesignRounds`.
 *
 * There is no "undeclared files" check anywhere: the design is best effort, and drift is fine (Dean, #1529).
 */
@injectable(bindingScopeValues.Singleton)
export class ReviewDesignCommand {
    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        private readonly locator: DesignLocator,
        private readonly docs: DesignDocReader,
        private readonly projectPaths: ProjectPaths,
        private readonly detector: ChecklistDetector,
        private readonly receipts: ReviewStageReceiptService,
        private readonly rounds: ReviewRoundStateService,
        private readonly briefingBuilder: ReviewerBriefingBuilder,
        private readonly reviewerInstructions: ReviewerInstructionsService,
        private readonly reviewJson: ReviewJsonService,
        private readonly records: WorkRecordService,
        private readonly phase: DesignPhase,
        private readonly report: DesignReviewReport,
    ) {}

    async run(options: DesignCommandOptions, write: (text: string) => void): Promise<void> {
        const loaded = loadAndValidate(options.cwd);
        const startWork = loaded.commands.startWork;
        if (!startWork.enabled) {
            throw new InformAiError(
                `${REVIEW_DESIGN_COMMAND}: commands.start-work is OFF (maxDesignRounds 0), so work has no design phase and there is nothing to review.`,
            );
        }
        const loc = this.locator.forTicket(options.cwd, options.ticket, REVIEW_DESIGN_COMMAND);
        if ((startWork.experiment !== undefined || startWork.uxReview !== undefined) &&
            this.locator.forBranch(options.cwd, REVIEW_DESIGN_COMMAND).record.ticket !== loc.record.ticket)
            throw new InformAiError('Experimental design command must run on the branch associated with its original work ticket.');
        if (loc.record.phase === PHASE_IMPLEMENT) {
            write(
                `${REVIEW_DESIGN_COMMAND}: ${loc.record.ticket} is already in IMPLEMENT — its design is done, and code edits are allowed.\n`,
            );
            return;
        }
        const doc = this.docs.read(loc.designPath);
        const declared = [
            ...doc.files.map((f: DeclaredFile): string => f.path),
            ...this.projectPaths.globs(loc.tree, doc.projects),
        ];
        const receipt = this.receipts.readIn(loc.designDir);
        if (receipt === null || receipt.round === 0) {
            await this.firstRound(
                loc,
                options.ticket,
                startWork,
                loaded.prGate,
                doc,
                declared,
                write,
            );
            return;
        }
        const originalStartWork = new StartWorkConfig(
            receipt.maxReviewerRounds,
            startWork.designReviewMinFiles,
            startWork.reviewer,
            startWork.checklists,
            startWork.prompts,
        );
        originalStartWork.experiment = startWork.experiment;
        originalStartWork.uxReview = startWork.uxReview;
        await this.nextRound(
            loc,
            options.ticket,
            originalStartWork,
            loaded.prGate,
            receipt,
            declared,
            write,
        );
    }

    // eslint-disable-next-line @typescript-eslint/max-params
    private async firstRound(
        loc: DesignLocation,
        ticket: WorkTicket,
        startWork: StartWorkConfig,
        prGate: PrGateConfig,
        doc: DesignDoc,
        declared: string[],
        write: (text: string) => void,
    ): Promise<void> {
        const required = this.requiredFor(startWork, declared);
        new ReviewPolicyGate().capacity(
            required,
            startWork.reviewer.maxAgents,
            `commands.start-work in ${path.join(loc.tree, 'webpieces.config.json')}; original branch ${startWork.uxReview?.originalBranch(loc.tree) ?? loc.branch}; engineering rounds ${startWork.maxDesignRounds}; UX rounds ${startWork.uxReview?.maxReviewerRounds ?? 'absent'}`,
        );
        const skip = this.skipReason(startWork, doc, required);
        if (skip !== '') {
            this.phase.log(
                loc,
                startWork,
                'DESIGN_SKIPPED',
                `declared=${doc.declaredCount()} reason=${skip.replace(/\s+/g, '_')}`,
            );
            const designMd = await this.phase.toImplement(loc, startWork, doc, [], 'skip');
            write(this.report.skipped(ticket.args, skip, designMd));
            return;
        }
        await this.brief(loc, ticket, startWork, prGate, required, 1, write);
    }

    // eslint-disable-next-line @typescript-eslint/max-params
    private async nextRound(
        loc: DesignLocation,
        ticket: WorkTicket,
        startWork: StartWorkConfig,
        prGate: PrGateConfig,
        receipt: ReviewStageReceipt,
        declared: string[],
        write: (text: string) => void,
    ): Promise<void> {
        const anchor = loc.designPath;
        const snap = this.rounds.snapshot(anchor, receipt);
        if (!snap.complete) {
            const owed = snap.roster.filter(
                (id: string): boolean => !this.rounds.hasVerdict(anchor, id, snap.round),
            );
            write(
                this.report.pending(loc, ticket.args, owed, snap.round, startWork.maxDesignRounds),
            );
            return;
        }
        const reds = this.rounds.checklistIdsWithStatus(anchor, snap, VERDICT_RED);
        if (
            reds.length === 0 ||
            (receipt.pools
                ? reds.some((id): boolean => {
                      const budget = new ReviewPoolContract().budget(
                          new ReviewPoolContract().read(receipt.pools)!,
                          id,
                      );
                      return budget.round >= budget.limit;
                  })
                : snap.round >= startWork.maxDesignRounds)
        ) {
            write(this.report.readyToFinish(ticket.args, snap.round));
            return;
        }
        const revised = this.docs.hash(anchor) !== snap.headSha;
        if (
            !revised ||
            (await this.rounds.validFixes(new DesignRevision(anchor, this.docs), anchor, snap)) ===
                null
        ) {
            write(this.report.fixFirst(loc, ticket.args, reds, snap.round, revised));
            return;
        }
        // A red checklist is re-briefed even if the revised design no longer matches it: its finding stands
        // until a reviewer says otherwise.
        const roster = this.detector
            .toRequired(this.detector.roster(startWork.checklists, declared))
            .filter((r: RequiredChecklist): boolean => reds.includes(r.id));
        new ReviewPolicyGate().applyHistorical(anchor, roster);
        await this.brief(loc, ticket, startWork, prGate, roster, snap.round + 1, write);
    }

    /** The design checklists the declared paths matched. Only REQUIRED ones are briefed (#1529). */
    private requiredFor(
        startWork: StartWorkConfig,
        declared: readonly string[],
    ): RequiredChecklist[] {
        return this.detector
            .toRequired(this.detector.detect(startWork.checklists, declared))
            .filter((r: RequiredChecklist): boolean => r.required);
    }

    private skipReason(
        startWork: StartWorkConfig,
        doc: DesignDoc,
        required: readonly RequiredChecklist[],
    ): string {
        if (doc.declaredCount() < startWork.designReviewMinFiles) {
            return `the design declares ${doc.declaredCount()} path(s), below commands.start-work.designReviewMinFiles (${startWork.designReviewMinFiles})`;
        }
        if (startWork.reviewer.maxAgents === 0 && !required.some((entry): boolean => entry.reviewerPool === 'ux'))
            return 'commands.start-work.reviewerAgents is 0';
        if (required.length === 0)
            return 'no required design checklist in commands.start-work.checklists matches the declared paths';
        return '';
    }

    // eslint-disable-next-line @typescript-eslint/max-params
    private async brief(
        loc: DesignLocation,
        ticket: WorkTicket,
        startWork: StartWorkConfig,
        prGate: PrGateConfig,
        checklists: readonly RequiredChecklist[],
        round: number,
        write: (text: string) => void,
    ): Promise<void> {
        const anchor = loc.designPath;
        const hash = this.docs.hash(anchor);
        const pools = new ReviewPoolPlanner().next(
            loc.tree,
            anchor,
            round,
            checklists,
            checklists.map((entry): string => entry.id),
        );
        const briefings = this.briefingBuilder.buildDesign(loc.tree, checklists, anchor, prGate);
        fs.rmSync(loc.instructionsDir, { recursive: true, force: true }); // stale instructions read as current are worse than none
        fs.mkdirSync(loc.instructionsDir, { recursive: true });
        this.writeInstructions(loc, briefings, round, startWork, pools);
        const ids = briefings.map((b: ReviewerBriefing): string => b.checklistId);
        const receipt = new ReviewStageReceipt(hash, true, '', '', ids);
        for (const id of ids) receipt.scopeHashes[id] = hash;
        receipt.evidenceContracts = {};
        for (const b of briefings)
            if (b.evidenceContract !== undefined)
                receipt.evidenceContracts[b.checklistId] = b.evidenceContract;
        receipt.pools = pools;
        receipt.designExperiment = startWork.experiment;
        receipt.round = round;
        receipt.maxReviewerRounds = startWork.maxDesignRounds;
        new ReviewPolicyGate().prepare(
            loc.tree,
            anchor,
            receipt,
            checklists,
            startWork.reviewer.maxAgents,
        );
        this.receipts.writeIn(loc.designDir, receipt);
        await this.records.setPhase(loc.tree, loc.record.ticket, PHASE_DESIGN_REVIEW);
        this.phase.log(
            loc,
            startWork,
            PHASE_DESIGN_REVIEW,
            `round=${round} briefed=${ids.join(',')} design=${hash.slice(0, 12)}`,
        );
        write(
            this.report.briefed(
                loc,
                ticket.args,
                briefings,
                startWork.reviewer,
                round,
                startWork.maxDesignRounds,
            ),
        );
    }
    private writeInstructions(
        loc: DesignLocation,
        briefings: ReviewerBriefing[],
        round: number,
        startWork: StartWorkConfig,
        pools: ReviewPools | undefined,
    ): void {
        for (const b of briefings) {
            b.round = round;
            b.maxRounds = startWork.maxDesignRounds;
            new ReviewPoolPlanner().bindBriefing(b, pools);
            b.verdictPath = this.reviewJson.checklistResultPath(loc.designPath, b.checklistId, round);
            fs.writeFileSync(
                path.join(
                    loc.instructionsDir,
                    this.reviewerInstructions.fileNameFor(b.checklistId),
                ),
                this.reviewerInstructions.render(b),
            );
        }
    }

}
