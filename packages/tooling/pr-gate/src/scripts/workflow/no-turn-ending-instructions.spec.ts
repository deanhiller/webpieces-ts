import { describe, it, expect } from 'vitest';
import { BranchIdentity } from '@webpieces/repo-workflow-core';
import { BuildMemoryProfiles, BuildQueueSnapshot, BuildQueueView, BuildsLog, ChecklistInstructionsService, QueueEntry, RequiredChecklist, ReviewerAgentPolicy, ReviewerBriefing, ReviewerInstructionsService, ReviewJsonService } from '@webpieces/rules-config';
import { AtomicFile, DotWebpieces } from '@webpieces/tooling-common';
import { MockMachineApi } from '@webpieces/tooling-testkit';
import { ChecklistNotice } from './checklist-notice';
import { ReviewReport, ReviewReportInput } from './review-report';
import { ReviewRoundText } from './review-round-text';
import { STANDING_CURRENT, STANDING_REJECTED, STANDING_STALE, VerdictStanding } from './verdict-provenance';
import { FinishBanner, FinishBannerInput } from './finish-banner';
import { LandedTickets, TicketLink, TicketReminder, TICKET_SOURCE_NONE, TICKET_SOURCE_PR_BODY, TICKET_SOURCE_SUMMARY } from './ticket-reminder';
import { HotfixRedirect } from './hotfix-redirect';
import {
    MergeOutcome, MERGE_RESULT_MERGED, MERGE_RESULT_AUTO_QUEUED, MERGE_RESULT_LEFT_TO_HUMAN,
    MERGE_RESULT_BEHIND_CLEAN, MERGE_RESULT_BEHIND_CONFLICTING, MERGE_RESULT_BEHIND_UNKNOWN,
    MERGE_RESULT_FAILED,
} from './pr-merger';

/**
 * ══ webpieces NEVER TELLS AN AI TO END ITS TURN (issue #902) ═══════════════════════════════════════
 *
 * The principle is `.claude/rules/never-tell-an-ai-to-end-its-turn.md`. This file is the half of its
 * enforcement that covers what the GATE prints; `ai-hook-rules`' spec of the same name covers what the
 * guards refuse with.
 *
 * An agent already knows how to wait — it waits on subagents it spawned, routinely, without being told.
 * A fixed rule baked into a printed string is substituting for a judgement it cannot see. What webpieces
 * legitimately controls is the stupid poll, and `wait-spin-guard` still blocks that.
 *
 * It asserts over the strings the gate ACTUALLY RENDERS, every stage and every outcome — not over the
 * source text, because a grep of the source is satisfied the moment somebody moves the sentence into a
 * constant or builds it from two halves.
 *
 * THE ONE PERMITTED SPELLING is the NEGATIVE one: `Do NOT end your turn with "want me to open a PR?"`
 * in `webpieces.git-workflow.md` is the OPPOSITE instruction and is the finish-the-feature contract.
 * So the check strips the negated form first and only then forbids what is left.
 */
const NEGATED = /\b(?:do not|do NOT|don't|never)\s+end (?:your|the|its) turn/gi;
const PRESCRIBES_ENDING = /\bend(?:ing|s)? (?:your|the|its) turn\b/i;

const offends = (text: string): boolean => PRESCRIBES_ENDING.test(text.replace(NEGATED, ''));

const reminder = new TicketReminder();
const banner = new FinishBanner(reminder);
const input = (outcome: MergeOutcome): FinishBannerInput =>
    new FinishBannerInput('902', 'https://github.com/o/r/pull/902', 'My PR title', 'dean/feature', outcome, []);

const OUTCOMES = new Map<string, MergeOutcome>([
    ['merged', new MergeOutcome(true, false, 'squash-merged', MERGE_RESULT_MERGED)],
    ['auto-queued', new MergeOutcome(false, true, 'enabled auto-merge', MERGE_RESULT_AUTO_QUEUED)],
    ['left-to-human', new MergeOutcome(false, false, 'did NOT merge — mergeMode is NONE', MERGE_RESULT_LEFT_TO_HUMAN)],
    ['behind-clean', new MergeOutcome(false, true, 'did NOT merge — BEHIND', MERGE_RESULT_BEHIND_CLEAN)],
    ['behind-conflicting', new MergeOutcome(false, true, 'did NOT merge — BEHIND', MERGE_RESULT_BEHIND_CONFLICTING)],
    ['behind-unknown', new MergeOutcome(false, true, 'did NOT merge — BEHIND', MERGE_RESULT_BEHIND_UNKNOWN)],
    ['failed', new MergeOutcome(false, false, 'did NOT merge and could NOT auto-merge', MERGE_RESULT_FAILED)],
]);

const report = new ReviewReport(
    new ChecklistNotice(), new ReviewerInstructionsService(new ReviewJsonService()),
    new ChecklistInstructionsService(new ReviewJsonService()), new ReviewRoundText());

const reviewInput = (definedCount: number, applicableCount: number, briefings: ReviewerBriefing[]): ReviewReportInput => {
    const built = new ReviewReportInput('/repo', 'dean-feature', '/repo/.webpieces/pr-review/dean-feature/summary.json', 'gh 1491');
    built.definedCount = definedCount;
    built.applicableCount = applicableCount;
    built.briefings = briefings;
    return built;
};

const owedReviewer = (): ReviewerBriefing => {
    const briefing = new ReviewerBriefing('db-migration-reviewer', 'db-migration-reviewer', '/repo');
    briefing.matchedPatterns = ['**/*.sql'];
    return briefing;
};

/** Every user-facing block these two stages can print, keyed by the situation that produces it. */
const emitted = (): Map<string, string> => {
    const rendered = new Map<string, string>();
    for (const [name, outcome] of OUTCOMES) {
        rendered.set(`finish-banner: ${name}`, banner.render(input(outcome)));
        rendered.set(`finish-banner link directive: ${name}`, banner.linkDirective(input(outcome)));
    }
    // wp-land-pr's reminder (issue #1456), for every place its tickets can come from.
    const landedUrl = 'https://github.com/o/r/pull/902';
    const tickets = [new TicketLink('https://github.com/o/r/issues/1', true), new TicketLink('https://linear.app/x/issue/X-2', false)];
    rendered.set('land-pr ticket reminder: summary.json', reminder.forLandedPr(landedUrl, new LandedTickets(tickets, TICKET_SOURCE_SUMMARY)));
    rendered.set('land-pr ticket reminder: PR body', reminder.forLandedPr(landedUrl, new LandedTickets(tickets, TICKET_SOURCE_PR_BODY)));
    rendered.set('land-pr ticket reminder: none', reminder.forLandedPr(landedUrl, new LandedTickets([], TICKET_SOURCE_NONE)));
    rendered.set('review-report: no checklists', report.render(reviewInput(0, 0, [])));
    rendered.set('review-report: nothing matched', report.render(reviewInput(3, 0, [])));
    rendered.set('review-report: one owed reviewer', report.render(reviewInput(1, 1, [owedReviewer()])));
    const grouped = reviewInput(2, 2, [owedReviewer(), owedReviewer()]);
    grouped.reviewer = new ReviewerAgentPolicy('webpieces-reviewer', 1);
    rendered.set('review-report: grouped reviewers (reviewerAgents)', report.render(grouped));
    // Issue #863: the carried / stale / rejected verdict lines and the Codex fresh-context spawn line.
    const carried = reviewInput(3, 3, [owedReviewer()]);
    carried.reviewed = [new RequiredChecklist('security-auth-reviewer', new ReviewerAgentPolicy('webpieces-reviewer', 2), '', [])];
    carried.standings = [
        new VerdictStanding('security-auth-reviewer', STANDING_CURRENT, 'green', '5e57c16a', 'in-scope files unchanged'),
        new VerdictStanding('db-migration-reviewer', STANDING_STALE, 'green', '1f75a798', 'in-scope files CHANGED'),
        new VerdictStanding('error-reviewer', STANDING_REJECTED, 'green', '', 'hand-written'),
    ];
    rendered.set('review-report: carried + stale + rejected verdicts', report.render(carried));
    // Issue #1053: the final round's banner (the one that says "report it as a webpieces bug"), and the
    // finish step for a final round that came back orange.
    const finalRound = reviewInput(1, 1, [owedReviewer()]);
    finalRound.round = 2;
    finalRound.maxReviewerRounds = 2;
    rendered.set('review-report: final-round banner', report.render(finalRound));
    const orange = reviewInput(1, 1, []);
    orange.round = 1;
    orange.maxReviewerRounds = 1;
    orange.roundAction = 'finish';
    orange.orangeChecklistIds = ['db-migration-reviewer'];
    rendered.set('review-report: final round came back orange', report.render(orange));
    // Issue #1057: the refusal each of the three PR stages prints on a /hotfix/ branch.
    const redirect = new HotfixRedirect(new BranchIdentity());
    for (const stage of ['wp-start-upsert-pr', 'wp-review-upsert-pr', 'wp-finish-upsert-pr']) {
        rendered.set(`hotfix-redirect: ${stage}`, redirect.message(stage, 'dean/hotfix/fix-timeout'));
    }
    // Issue #1474: what a build WAITING in the machine-wide queue prints every ~30s, and the full view.
    const queueView = new BuildQueueView(
        new BuildsLog(new DotWebpieces(), new MockMachineApi('/no-such-home')), new BuildMemoryProfiles(new AtomicFile()));
    const running = new QueueEntry('r1', 1, 'review', '/repo', 'primary', 'dean/a', 'gh-1491', false, 0, 1_000, '', 6_000, 1_500);
    const waiting = new QueueEntry('w1', 2, 'build', '/repo', 'wt', 'dean/b', 'gh-1492', false, 2_000, 0, '', 4_000, 0);
    const snapshot = new BuildQueueSnapshot(60_000, 1, [running], [], [waiting]);
    rendered.set('build-queue: waiting line', queueView.waitingLine(snapshot, waiting, '/status.md', '/no-such-home', ''));
    rendered.set('build-queue: waiting line held for memory', queueView.waitingLine(
        snapshot, waiting, '/status.md', '/no-such-home', 'memory pressure WARN / swap used 6.2 GB rising (+512 MB since the last MEM row)'));
    rendered.set('build-queue: full view', queueView.render(snapshot, '/no-such-home'));
    return rendered;
};

describe('no string the gate prints tells an AI to end its turn', () => {
    it('renders something for every case, so an empty map cannot pass this file', () => {
        const rendered = emitted();
        expect(rendered.size).toBe(OUTCOMES.size * 2 + 16);
        expect([...rendered.values()].filter((text: string): boolean => text.length > 0).length)
            .toBeGreaterThan(OUTCOMES.size);
    });

    it('never prescribes ending the turn, in any stage or outcome', () => {
        for (const [where, text] of emitted()) {
            expect(offends(text), `${where} tells the agent to end its turn`).toBe(false);
        }
    });

    /**
     * The detector has to be able to FAIL, or the assertion above is decoration. These pin both
     * directions: the prescription is caught, and the "do NOT stop before posting the PR" sentence the
     * finish-the-feature contract depends on is spared.
     */
    it('catches the prescription and spares the negation', () => {
        expect(offends('Cheapest: END YOUR TURN — anything still pending re-invokes you for free.')).toBe(true);
        expect(offends('It names ENDING THE TURN first.')).toBe(true);
        expect(offends('Do NOT end your turn with "want me to open a PR?"')).toBe(false);
        expect(offends('Be efficient with tokens: pnpm wp-await-checks --pr <n> blocks in one call.')).toBe(false);
    });

    /**
     * The replacement is not merely the absence of the old sentence: the watch offer still has to NAME
     * the efficient wait and the wasteful one, or deleting the advice would have deleted the guidance.
     */
    it('still names the efficient wait and refuses the wasteful one', () => {
        const text = banner.render(input(OUTCOMES.get('auto-queued') as MergeOutcome));
        expect(text).toContain('Be efficient with tokens');
        expect(text).toContain('pnpm wp-await-checks --pr <n>');
        expect(text).toContain('Do not send status checks every few seconds');
        expect(text).toContain('never `echo` to keep a turn alive');
    });
});
