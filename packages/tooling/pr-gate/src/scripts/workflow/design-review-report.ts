import * as path from 'path';
import { injectable, bindingScopeValues } from 'inversify';
import {
    ChecklistInstructionsService,
    DESIGN_STAGE_FLAG,
    ReviewerAgentPolicy,
    ReviewerBriefing,
    RequiredChecklist,
    ReviewerInstructionsService,
    VERDICT_ORANGE,
    VERDICT_RED,
    WP_FINISH_DESIGN,
    WP_REVIEW_DESIGN,
} from '@webpieces/rules-config';
import { WRITE_REVIEW_BIN } from '@webpieces/repo-workflow-core';
import { DesignDoc, DeclaredFile, DeclaredProject } from './design-doc';
import { DesignLocation } from './design-locator';

/** The file a finished design is rendered to, beside design.json. */
export const DESIGN_MD = 'design.md';

/** One checklist's final verdict on a design, as design.md records it. Data-only. */
export class DesignVerdict {
    constructor(
        readonly checklistId: string,
        readonly round: number,
        readonly status: string,
        readonly output: string,
    ) {}
}

/**
 * Everything `wp-review-design` and `wp-finish-design` print at an agent (#1529), in one place so the
 * no-turn-ending spec can render every variant. Like the PR flow's ReviewReport it names the efficient way
 * to wait (on the subagents you spawned) and the wasteful one (status checks), and says nothing about when
 * to end a turn.
 *
 * Tracker-agnostic by decision (Dean, #1529): webpieces never calls a ticketing system. The design reaches
 * the ticket through ONE printed instruction, {@link ticketUpdate}.
 *
 * `@injectable(bindingScopeValues.Singleton)` so it is injected by type and drawn in the DI design.
 */
@injectable(bindingScopeValues.Singleton)
export class DesignReviewReport {
    constructor(
        private readonly reviewerInstructions: ReviewerInstructionsService,
        private readonly checklistInstructions: ChecklistInstructionsService,
    ) {}

    /** The ONE line that carries the design to the ticket. */
    ticketUpdate(ticketArgs: string, designMd: string): string {
        return `Update your ticket \`${ticketArgs}\` in your ticketing system (for example GitHub Issues, Jira) with the design in ${designMd}.`;
    }

    /** The review was not needed: the design moved straight to IMPLEMENT. */
    skipped(ticketArgs: string, why: string, designMd: string): string {
        return [
            `wp-review-design: no design review needed — ${why}.`,
            'This work is now in IMPLEMENT: code edits are allowed.',
            '',
            this.ticketUpdate(ticketArgs, designMd),
            '',
        ].join('\n');
    }

    /** Round `round` was briefed: who to spawn, and what comes after. */
    // eslint-disable-next-line @typescript-eslint/max-params
    briefed(
        loc: DesignLocation,
        ticketArgs: string,
        briefings: readonly ReviewerBriefing[],
        reviewer: ReviewerAgentPolicy,
        round: number,
        maxRounds: number,
    ): string {
        const pools = briefings.some((entry): boolean => entry.reviewPool !== undefined);
        const pooled = briefings.map((entry): RequiredChecklist => {
            const result = new RequiredChecklist(
                entry.checklistId,
                new ReviewerAgentPolicy(entry.agentName, entry.poolAgents ?? reviewer.maxAgents),
                '',
                [],
            );
            result.reviewerPool = entry.reviewPool === 'ux' ? 'ux' : undefined;
            result.reviewerAssignment = entry.reviewerAssignment;
            return result;
        });
        const cap = Math.min(reviewer.maxAgents, briefings.length);
        const final =
            !pools && round >= maxRounds
                ? ` This is the FINAL design round: reviewers mark must-fix findings ${VERDICT_ORANGE}, never ${VERDICT_RED}, and there is no re-review.`
                : '';
        return [
            `wp-review-design: design review ${pools ? `event ${round}` : `round ${round} of ${maxRounds}`} for ${loc.record.ticket}.${final}`,
            `Design: ${loc.designPath}`,
            'Code edits stay refused until this review is finished.',
            '',
            ...(pools
                ? this.checklistInstructions.spawnRule(pooled)
                : [
                      `STEP 1 — review these ${briefings.length} design checklist(s) with AT MOST ${cap} subagent(s) of type \`${reviewer.agentName}\``,
            `         (commands.start-work.reviewerAgents = ${reviewer.maxAgents}). ${this.checklistInstructions.groupingHint(
                briefings.length,
                cap,
                briefings
                    .filter((b): boolean => b.reviewerAssignment === 'dedicated')
                    .map((b): string => b.checklistId),
            )}`,
                  ]),
            ...briefings
                    .filter((entry): boolean => entry.reviewPool !== undefined)
                .map(
                    (entry): string =>
                        `${entry.checklistId}: ${entry.reviewPool} round ${entry.poolRound}/${entry.poolLimit}; capacity ${entry.poolAgents}; event ${entry.round}.`,
                ),
            '         Spawn each one as:',
            `             subagent_type: ${reviewer.agentName}`,
            '             prompt:        Read EACH instructions file below FIRST and follow it exactly. Submit ONE verdict',
            `                            per checklist with pnpm ${WRITE_REVIEW_BIN} --checklist <id> ${DESIGN_STAGE_FLAG}.`,
            '                            <then list the instructions file of every checklist this subagent covers>',
            "         You may NOT review your own design, and you may NOT submit a verdict on a reviewer's behalf.",
            '',
            ...briefings.map(
                (b: ReviewerBriefing): string =>
                    `  ▶ ${b.checklistId}\n      instructions:  ${path.join(loc.instructionsDir, this.reviewerInstructions.fileNameFor(b.checklistId))}`,
            ),
            '',
            '         Then wait on the subagents you spawned. Be efficient with tokens: do NOT send status checks',
            '         every few seconds, and do NOT run `echo` to keep your turn alive.',
            '',
            `STEP 2 — once every verdict is in: ${WP_FINISH_DESIGN.replace('<tracker> <number>', ticketArgs)}`,
            '',
        ].join('\n');
    }

    /** The round is briefed and some verdicts are still owed. */
    pending(
        loc: DesignLocation,
        ticketArgs: string,
        owed: readonly string[],
        round: number,
        maxRounds: number,
    ): string {
        return [
            `wp-review-design: design review round ${round} of ${maxRounds} is still open — owed: ${owed.join(', ')}.`,
            'Its reviewers keep their briefing; do not respawn one that is still running. A reviewer that has not',
            'started yet reads its instructions file:',
            ...owed.map(
                (id: string): string =>
                    `  ▶ ${id}: ${path.join(loc.instructionsDir, this.reviewerInstructions.fileNameFor(id))}`,
            ),
            '',
            `Once every verdict is in: ${WP_FINISH_DESIGN.replace('<tracker> <number>', ticketArgs)}`,
            '',
        ].join('\n');
    }

    /** Reds are in and the design has not been revised yet — or its fixes are not recorded yet. */
    fixFirst(
        loc: DesignLocation,
        ticketArgs: string,
        reds: readonly string[],
        round: number,
        revised: boolean,
    ): string {
        const steps = revised
            ? [
                  `  1. Record what you changed for each: pnpm wp-write-review-fixes ${DESIGN_STAGE_FLAG} (JSON on stdin; one response per red).`,
              ]
            : [
                  `  1. Revise ${loc.designPath} to address each finding (the verdicts are beside it).`,
                  `  2. Record what you changed for each: pnpm wp-write-review-fixes ${DESIGN_STAGE_FLAG} (JSON on stdin; one response per red).`,
              ];
        return [
            `wp-review-design: design review round ${round} found ${VERDICT_RED} on ${reds.join(', ')}. Code edits stay refused.`,
            ...steps,
            `  ${steps.length + 1}. Re-run ${WP_REVIEW_DESIGN.replace('<tracker> <number>', ticketArgs)} — it re-briefs ONLY the red checklists.`,
            '',
        ].join('\n');
    }

    /** Every round is done: finishing is the next step. */
    readyToFinish(ticketArgs: string, round: number): string {
        return (
            `wp-review-design: design review round ${round} is complete with nothing left to re-review. ` +
            `Next: ${WP_FINISH_DESIGN.replace('<tracker> <number>', ticketArgs)}\n`
        );
    }

    /** wp-finish-design moved the work to IMPLEMENT. */
    implement(ticketArgs: string, designMd: string, oranges: readonly DesignVerdict[]): string {
        const carried =
            oranges.length === 0
                ? []
                : [
                      `Apply these ${VERDICT_ORANGE} findings while you implement (the final round has no re-review):`,
                      ...oranges.map(
                          (v: DesignVerdict): string => `  • ${v.checklistId}: ${v.output}`,
                      ),
                      '',
                  ];
        return [
            'wp-finish-design: the design is reviewed. This work is now in IMPLEMENT: code edits are allowed.',
            '',
            ...carried,
            this.ticketUpdate(ticketArgs, designMd),
            '',
        ].join('\n');
    }
}

/**
 * Renders a design and its verdicts as `design.md` (#1529) — the file the agent copies to its ticket.
 */
@injectable(bindingScopeValues.Singleton)
export class DesignMarkdown {
    render(ticketLabel: string, doc: DesignDoc, verdicts: readonly DesignVerdict[]): string {
        const lines = [
            `# ${doc.title}`,
            '',
            `Ticket: \`${ticketLabel}\` · kind: ${doc.kind}`,
            '',
            '## Problem',
            '',
            doc.problem,
            '',
            '## Design',
            '',
            doc.design,
            '',
            '## What changes',
            '',
            ...doc.projects.map(
                (p: DeclaredProject): string =>
                    `- project \`${p.project}\`${p.why === '' ? '' : ` — ${p.why}`}`,
            ),
            ...doc.files.map(
                (f: DeclaredFile): string =>
                    `- ${f.change} \`${f.path}\`${f.why === '' ? '' : ` — ${f.why}`}`,
            ),
            '',
            '## Test plan',
            '',
            doc.testPlan,
            '',
        ];
        if (verdicts.length > 0) {
            lines.push('## Design review', '');
            for (const v of verdicts)
                lines.push(
                    `- **${v.checklistId}** (round ${v.round}): ${v.status} — ${v.output.replace(/\s*\n\s*/g, ' ')}`,
                );
            lines.push('');
        }
        return lines.join('\n');
    }
}
