import { injectable, bindingScopeValues } from 'inversify';
import {
    ChecklistResult,
    RequiredChecklist,
    ReviewJsonService,
    StartWorkConfig,
    VERDICT_ORANGE,
    VERDICT_RED,
    WP_REVIEW_DESIGN,
    loadAndValidate,
} from '@webpieces/rules-config';
import { PHASE_IMPLEMENT } from '@webpieces/repo-workflow-core';
import { InformAiError } from '@webpieces/tooling-common';

import { DesignDocReader } from '../workflow/design-doc';
import { DesignLocation, DesignLocator } from '../workflow/design-locator';
import { DesignPhase } from '../workflow/design-phase';
import { DesignReviewReport, DesignVerdict } from '../workflow/design-review-report';
import { ReviewRoundStateService, RoundSnapshot } from '../workflow/review-round-state';
import { ReviewStageReceiptService } from '../workflow/review-stage-receipt';
import {
    STANDING_REJECTED,
    VerdictProvenanceService,
    VerdictStanding,
} from '../workflow/verdict-provenance';
import { DesignCommandOptions } from './review-design-command';
import { ReviewPolicyGate } from '../workflow/review-policy-gate';
import { ReviewContractSelection } from '@webpieces/rules-config';

export const FINISH_DESIGN_COMMAND = 'wp-finish-design';

/**
 * `wp-finish-design` (#1529): the design phase's stage ③. It reads the round's verdicts — every one must
 * have come through `wp-write-review --stage design` (VerdictProvenanceService rejects a hand-written or
 * edited one) — and then:
 *   - a RED with rounds left refuses, naming the revise → record fixes → `wp-review-design` loop;
 *   - otherwise the design is done: design.md is rendered beside design.json, the work moves to
 *     IMPLEMENT, and the agent is told to copy design.md to its ticket. The final round has no red
 *     (`wp-write-review` refuses it there), so an ORANGE never deadlocks: it is carried into design.md
 *     and printed as a finding to apply while implementing.
 * Every outcome is a line in `work-phases.log`: DESIGN_VERDICTS for the round, then IMPLEMENT.
 */
@injectable(bindingScopeValues.Singleton)
export class FinishDesignCommand {
    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        private readonly locator: DesignLocator,
        private readonly docs: DesignDocReader,
        private readonly receipts: ReviewStageReceiptService,
        private readonly rounds: ReviewRoundStateService,
        private readonly reviewJson: ReviewJsonService,
        private readonly provenance: VerdictProvenanceService,
        private readonly phase: DesignPhase,
        private readonly report: DesignReviewReport,
    ) {}

    async run(options: DesignCommandOptions, write: (text: string) => void): Promise<void> {
        const startWork = loadAndValidate(options.cwd).commands.startWork;
        if (!startWork.enabled) {
            throw new InformAiError(
                `${FINISH_DESIGN_COMMAND}: commands.start-work is OFF (maxDesignRounds 0), so work has no design phase to finish.`,
            );
        }
        const loc = this.locator.forTicket(options.cwd, options.ticket, FINISH_DESIGN_COMMAND);
        if (loc.record.phase === PHASE_IMPLEMENT) {
            write(
                `${FINISH_DESIGN_COMMAND}: ${loc.record.ticket} is already in IMPLEMENT — code edits are allowed.\n`,
            );
            return;
        }
        const anchor = loc.designPath;
        const snap = this.rounds.snapshot(anchor, this.receipts.readIn(loc.designDir));
        if (snap.round < 1) {
            throw new InformAiError(
                `${FINISH_DESIGN_COMMAND}: no design review has been briefed for ${loc.record.ticket}. ` +
                    `Run ${WP_REVIEW_DESIGN.replace('<tracker> <number>', options.ticket.args)} first — it skips the review when none is needed.`,
            );
        }
        if (!snap.complete) {
            const owed = snap.roster.filter(
                (id: string): boolean => !this.rounds.hasVerdict(anchor, id, snap.round),
            );
            throw new InformAiError(
                `${FINISH_DESIGN_COMMAND}: design review round ${snap.round} still owes verdicts from ${owed.join(', ')}. ` +
                    'Wait on the reviewer subagents you spawned for it; each submits with pnpm wp-write-review --stage design.',
            );
        }
        const roundResults = this.results(startWork, anchor, snap.roster).filter(
            (r: ChecklistResult): boolean => r.round === snap.round,
        );
        this.assertSubmitted(anchor, roundResults);
        new ReviewPolicyGate().assert(anchor, loc.tree);
        this.assertIndependentAcceptance(anchor, roundResults);
        const reds = roundResults
            .filter((r: ChecklistResult): boolean => r.status === VERDICT_RED)
            .map((r: ChecklistResult): string => r.id);
        this.phase.log(
            loc,
            startWork,
            'DESIGN_VERDICTS',
            `round=${snap.round} ${roundResults.map((r: ChecklistResult): string => `${r.id}=${r.status}`).join(' ')}`,
        );
        const originalCap = this.receipts.readIn(loc.designDir)?.maxReviewerRounds ?? startWork.maxDesignRounds;
        if (reds.length > 0 && snap.round < originalCap) {
            throw new InformAiError(
                this.report.fixFirst(
                    loc,
                    options.ticket.args,
                    reds,
                    snap.round,
                    this.docs.hash(anchor) !== snap.headSha,
                ),
            );
        }
        await this.implement(loc, startWork, options.ticket.args, snap, write);
    }

    private assertIndependentAcceptance(anchor: string, roundResults: ChecklistResult[]): void {
        for (const result of roundResults)
            if (
                [VERDICT_ORANGE, VERDICT_RED].includes(result.status) &&
                new ReviewContractSelection().policy(anchor, result.id, result.round)
                    .repairAcceptance === 'independent'
            ) {
                const cap = Number(
                    new ReviewContractSelection().receipt(anchor, result.round)[
                        'maxReviewerRounds'
                    ],
                );
                throw new InformAiError(
                    `Incomplete independent visual acceptance: ${result.id}, round ${result.round} of ${cap}. ` +
                        (result.round >= cap
                            ? 'The frozen round budget is exhausted; no extra round is authorized. '
                            : 'A focused RED follow-up remains within the original budget. ') +
                        'Author fixes cannot close the required comparison; preserve original evidence.',
                );
            }
    }

    // eslint-disable-next-line @typescript-eslint/max-params
    private async implement(
        loc: DesignLocation,
        startWork: StartWorkConfig,
        ticketArgs: string,
        snap: RoundSnapshot,
        write: (text: string) => void,
    ): Promise<void> {
        const anchor = loc.designPath;
        const doc = this.docs.read(anchor);
        // Each checklist's LATEST verdict, across every round — what design.md records as the review.
        const latest = this.results(startWork, anchor, this.rounds.verdictChecklistIds(anchor));
        this.assertSubmitted(anchor, latest);
        const verdicts = latest.map(
            (r: ChecklistResult): DesignVerdict =>
                new DesignVerdict(r.id, r.round, r.status, r.output),
        );
        // A red on the final round cannot be submitted, but one carried from it is treated as an orange: the
        // last round never deadlocks.
        const mustApply = verdicts.filter(
            (v: DesignVerdict): boolean =>
                v.status === VERDICT_ORANGE ||
                (v.status === VERDICT_RED && snap.round >= startWork.maxDesignRounds),
        );
        const designMd = await this.phase.toImplement(
            loc,
            startWork,
            doc,
            verdicts,
            `review rounds=${snap.round}`,
        );
        write(this.report.implement(ticketArgs, designMd, mustApply));
    }

    private results(
        startWork: StartWorkConfig,
        anchor: string,
        ids: readonly string[],
    ): ChecklistResult[] {
        const required = ids.map((id: string): RequiredChecklist => {
            const result = new RequiredChecklist(id, startWork.reviewer, '', []);
            result.evidenceContract = startWork.checklists.find(
                (entry): boolean => entry.id === id,
            )?.evidenceContract;
            return result;
        });
        return this.reviewJson.loadChecklistResults(anchor, required);
    }

    /** Every verdict must have come through `wp-write-review --stage design`, unedited. */
    private assertSubmitted(anchor: string, results: readonly ChecklistResult[]): void {
        const problems = results.filter((r: ChecklistResult): boolean => r.problem !== '');
        if (problems.length > 0)
            throw new InformAiError(
                `${FINISH_DESIGN_COMMAND}: existing design review rejected:\n` +
                    problems
                        .map((r: ChecklistResult): string => `  • ${r.id}: ${r.problem}`)
                        .join('\n'),
            );
        const rejected = results
            .map((r: ChecklistResult): VerdictStanding => this.provenance.assess(anchor, r, ''))
            .filter((s: VerdictStanding): boolean => s.standing === STANDING_REJECTED);
        if (rejected.length === 0) return;
        throw new InformAiError(
            `${FINISH_DESIGN_COMMAND}: these design verdicts do not count:\n` +
                rejected
                    .map((s: VerdictStanding): string => `  • ${s.checklistId}: ${s.reason}`)
                    .join('\n') +
                '\nA verdict is submitted by the reviewer subagent itself with pnpm wp-write-review --checklist <id> --stage design.',
        );
    }
}
