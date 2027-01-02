import { describe, it, expect } from 'vitest';
import { BranchIdentity, WorkRecord } from '@webpieces/repo-workflow-core';
import { DesignLocation } from './design-locator';
import { DesignReviewReport, DesignVerdict } from './design-review-report';
import { ChecklistInstructionsService, DESIGN_STAGE, RequiredChecklist, ReviewerAgentPolicy, ReviewerBriefing, ReviewerInstructionsService, ReviewJsonService } from '@webpieces/rules-config';
import { MEMORY_PRESSURE_WARN, MemorySampleDto } from '@webpieces/tooling-common';
import { DaemonBuildRequest, DaemonLease } from '../buildd/build-daemon-client';
import { DaemonConnection } from '../buildd/build-daemon-host-api';
import { AcquireMessage, PreemptMessage, WaitMessage } from '../buildd/build-daemon-protocol';
import { BAND_REFUSING, DaemonEntry, DaemonLimits } from '../buildd/build-daemon-policy';
import { BuildDaemonView, DaemonSnapshot } from '../buildd/build-daemon-view';
import { ChecklistNotice } from './checklist-notice';
import { ReviewReport, ReviewReportInput } from './review-report';
import { ReviewRoundText } from './review-round-text';
import { STANDING_CURRENT, STANDING_REJECTED, STANDING_STALE, VerdictStanding } from './verdict-provenance';
import { FinishBanner, FinishBannerInput } from './finish-banner';
import { LandedTickets, TicketLink, TicketReminder, TICKET_SOURCE_NONE, TICKET_SOURCE_PR_BODY, TICKET_SOURCE_SUMMARY } from './ticket-reminder';
import { HotfixRedirect } from './hotfix-redirect';
import { LandedAgentTreeFacts, LandedAgentTreeNotice, LiveTreeOwner } from './landed-agent-tree-notice';
import { checkoutLayout, specTempDirs } from '@webpieces/tooling-testkit';
import { validateStartWorkSection } from '@webpieces/rules-config';
import { PrGateFeature } from '../../__tests__/feature-harness';
import { RepoConfigFixture } from './repo-config-testkit';
import { StartWorkCommand, StartWorkOptions } from '../commands/start-work-command';
import { WorkTicket } from './work-ticket';
import {
    MergeOutcome, MERGE_RESULT_MERGED, MERGE_RESULT_AUTO_QUEUED, MERGE_RESULT_LEFT_TO_HUMAN,
    MERGE_RESULT_BEHIND_CLEAN, MERGE_RESULT_BEHIND_CONFLICTING, MERGE_RESULT_BEHIND_UNKNOWN,
    MERGE_RESULT_FAILED,
} from './pr-merger';
import { QueuePriority } from '../buildd/build-daemon-protocol';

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

/** Every block the design phase (#1529) prints at an agent, keyed by the situation that produces it. */
const renderEveryDesignBlock = (): Map<string, string> => {
    const out = new Map<string, string>();
    const instructions = new ReviewerInstructionsService(new ReviewJsonService());
    const design = new DesignReviewReport(instructions, new ChecklistInstructionsService(new ReviewJsonService()));
    const loc = new DesignLocation('/repo', 'dean/1529-x',
        new WorkRecord('gh-1529', 'DESIGN', 'feature', '2026-12-09T00:00:00Z', '/repo/.webpieces/design-review/dean-1529-x'));
    const briefing = new ReviewerBriefing('webpieces-reviewer', 'design-compat', '/repo');
    briefing.stage = DESIGN_STAGE;
    briefing.designPath = loc.designPath;
    const policy = new ReviewerAgentPolicy('webpieces-reviewer', 2);
    out.set('design: skipped', design.skipped('gh 1529', 'the design declares 1 path(s)', '/repo/design.md'));
    out.set('design: briefed', design.briefed(loc, 'gh 1529', [briefing, briefing], policy, 1, 2));
    out.set('design: briefed final round', design.briefed(loc, 'gh 1529', [briefing], policy, 2, 2));
    out.set('design: pending', design.pending(loc, 'gh 1529', ['design-compat'], 1, 2));
    out.set('design: fix first (unrevised)', design.fixFirst(loc, 'gh 1529', ['design-compat'], 1, false));
    out.set('design: fix first (record fixes)', design.fixFirst(loc, 'gh 1529', ['design-compat'], 1, true));
    out.set('design: ready to finish', design.readyToFinish('gh 1529', 1));
    out.set('design: implement', design.implement('gh 1529', '/repo/design.md', [new DesignVerdict('design-compat', 2, 'orange', 'fix it')]));
    out.set('design: reviewer instructions', instructions.render(briefing));
    briefing.round = 2;
    briefing.maxRounds = 2;
    out.set('design: reviewer instructions, final round', instructions.render(briefing));
    return out;
};

/** What `wp-land-pr` prints after a landing, keyed by the situation that produces it. */
const landPrBlocks = (): Map<string, string> => {
    const rendered = new Map<string, string>();
    // wp-land-pr's reminder (issue #1456), for every place its tickets can come from.
    const landedUrl = 'https://github.com/o/r/pull/902';
    const tickets = [new TicketLink('https://github.com/o/r/issues/1', true), new TicketLink('https://linear.app/x/issue/X-2', false)];
    rendered.set('land-pr ticket reminder: summary.json', reminder.forLandedPr(landedUrl, new LandedTickets(tickets, TICKET_SOURCE_SUMMARY)));
    rendered.set('land-pr ticket reminder: PR body', reminder.forLandedPr(landedUrl, new LandedTickets(tickets, TICKET_SOURCE_PR_BODY)));
    rendered.set('land-pr ticket reminder: none', reminder.forLandedPr(landedUrl, new LandedTickets([], TICKET_SOURCE_NONE)));
    // Issue #1563: an agent landing from its own worktree is told to put cleanup in its report — and
    // nothing about when to stop.
    rendered.set('land-pr agent-own-tree hand-off', new LandedAgentTreeNotice().render(new LandedAgentTreeFacts(
        '902', '/repo/.claude/worktrees/agent-a1', 'dean/x', '/repo',
        new LiveTreeOwner('agent-a1', 'its transcript ends mid-tool-call and was written 0 minutes ago'))));
    return rendered;
};

/** Every user-facing block these two stages can print, keyed by the situation that produces it. */
const prFlowBlocks = (): Map<string, string> => {
    const rendered = new Map<string, string>();
    for (const [name, outcome] of OUTCOMES) {
        rendered.set(`finish-banner: ${name}`, banner.render(input(outcome)));
        rendered.set(`finish-banner link directive: ${name}`, banner.linkDirective(input(outcome)));
    }
    for (const [where, text] of landPrBlocks()) rendered.set(where, text);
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
    // Issue #1495: what a build WAITING for the build daemon prints, what a PRE-EMPTED one prints, the daemon's
    // full view (`wp-build-queue` and the status file), and its desktop alert.
    let said = '';
    const lease = new DaemonLease(new DaemonBuildRequest('w1', '/repo', '/repo', 'build', false, '', 'build', QueuePriority.NORMAL, ''), 0,
        (text: string): void => {
            said += text;
        });
    lease.onWait(new WaitMessage('w1', 2, 3, 'used 57.1 GB ≥ 56 GB refuse mark — not admitting until it cools to 45 GB'));
    rendered.set('build-daemon: first wait', said);
    said = '';
    lease.onAdmit(1_000);
    lease.onPreemptMessage(new PreemptMessage('w1', 'used memory 62.5 GB reached the 62 GB kill mark'), 2_000);
    rendered.set('build-daemon: pre-empted', said);
    const view = new BuildDaemonView();
    const entry = (id: string, running: boolean): DaemonEntry => new DaemonEntry(new AcquireMessage(
        id, '/repo', 'gh 1495', 1, 'build', 'primary', 'dean/a', false, 0, running, running ? 1_000 : 0, 0, 'build', 1, true, '', ''),
    null as unknown as DaemonConnection);
    const snapshot = new DaemonSnapshot(60_000, '0.4.1030', 42,
        new MemorySampleDto(65_536, 6_144, 0, 0, MEMORY_PRESSURE_WARN, null, null, null), BAND_REFUSING,
        'used 58.0 GB ≥ 56 GB refuse mark — not admitting until it cools to 45 GB',
        new DaemonLimits(20, 57_344, 46_080, 63_488, 1, ''), [entry('r1', true)], [entry('w1', false)],
        'used 58.0 GB ≥ 56 GB refuse mark — not admitting until it cools to 45 GB', ['Google Chrome 9.1 GB'],
        ['NOT admitted: pnpm nx run lang-angular:ci 5.2 GB 7 min old']);
    rendered.set('build-daemon: full view', view.render(snapshot));
    rendered.set('build-daemon: desktop alert', view.alertText(snapshot, 'Memory reached 62.5 GB, past the 62 GB kill mark, so we are stopping builds'));
    return rendered;
};

/** Everything either flow prints: the PR flow and build daemon, plus the design phase (#1529). */
const emitted = (): Map<string, string> => new Map([...prFlowBlocks(), ...renderEveryDesignBlock()]);

describe('no string the gate prints tells an AI to end its turn', () => {
    it('renders something for every case, so an empty map cannot pass this file', () => {
        const rendered = emitted();
        // 18 PR-flow and build-daemon blocks, plus the design phase's 10 (#1529).
        expect(rendered.size).toBe(OUTCOMES.size * 2 + 18 + 10);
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

    /**
     * #1529: wp-start-work's printout (the DESIGN-phase one, with the prompts and the design path) and the
     * commands.start-work config errors are strings an agent reads at the start of every task.
     */
    it('never prescribes ending the turn in wp-start-work output or the commands.start-work config errors', async () => {
        const texts: string[] = [...validateStartWorkSection(undefined), ...validateStartWorkSection({ maxDesignRounds: 1 })];
        const primary = specTempDirs.makeReal('wp-turn-startwork-');
        checkoutLayout.primary(primary, 'main');
        const fixture = new RepoConfigFixture();
        const config = fixture.load();
        // webpieces-disable no-any-unknown -- narrowing one nested section of the opaque config document
        (config['commands'] as Record<string, unknown>)['start-work'] = {
            maxDesignRounds: 1, designReviewMinFiles: 4, reviewerAgents: 1, prompts: { common: 'c', bug: 'b', feature: 'f' },
        };
        fixture.writeTo(primary, config);
        const feature = await PrGateFeature.create();
        feature.git.respondToPrefix(['check-ref-format'], feature.git.ok());
        feature.git.respondToPrefix(['show-ref'], feature.git.fail(1));
        feature.git.respondToPrefix(['fetch'], feature.git.ok());
        feature.git.respondToPrefix(['checkout'], feature.git.ok());
        feature.git.respondToPrefix(['rev-parse'], feature.git.ok('abc\n'));
        feature.git.respondToPrefix(['config'], feature.git.ok());
        let out = '';
        await feature.container.get(StartWorkCommand).run(
            new StartWorkOptions(new WorkTicket('gh', '1529'), 'dean/x', 'feature', false, '', primary),
            (text: string): void => { out += text; });
        expect(out).toContain('design.json');
        texts.push(out);
        for (const text of texts) expect(offends(text), text.slice(0, 120)).toBe(false);
    });
});
