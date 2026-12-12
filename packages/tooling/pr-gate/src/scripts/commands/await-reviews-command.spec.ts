import { specTempDirs } from '@webpieces/tooling-testkit';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, beforeEach } from 'vitest';
import { RequiredChecklist, REVIEWER_AGENTS_PLACEHOLDER, ReviewerAgentPolicy, ReviewJsonService } from '@webpieces/rules-config';

import { ReviewerWaitProbe } from './await-reviews-command';
import { WaitOutcome } from '../workflow/await-loop';

let dir = '';
let summaryPath = '';

beforeEach((): void => {
    dir = specTempDirs.makeReal('await-reviews-');
    summaryPath = path.join(dir, 'summary.json');
});

function checklist(id: string, required = true): RequiredChecklist {
    return new RequiredChecklist(id, new ReviewerAgentPolicy(`${id}-agent`, REVIEWER_AGENTS_PLACEHOLDER), `.claude/review/${id}.md`, [], [], required);
}

function writeVerdict(id: string, status: string, output: string, round = 1): void {
    fs.writeFileSync(path.join(dir, `review-selection-round${round}.json`), JSON.stringify({ round, reviewersBriefed: ['a', 'b', 'opt'], evidenceContracts: {} }));
    fs.writeFileSync(path.join(dir, `review-round${round}-${id}.json`), JSON.stringify({ agent: 'claude', model: 'opus', id, status, output }));
}

function probe(waitedOn: RequiredChecklist[], applicable: RequiredChecklist[] = waitedOn): ReviewerWaitProbe {
    return new ReviewerWaitProbe(new ReviewJsonService(), summaryPath, waitedOn, applicable, 1);
}

/**
 * ══ WHY THIS COMMAND EXISTS ════════════════════════════════════════════════════════════════════════
 *
 * `Monitor` does not block and the harness refuses one carrying a polling loop, so the measured fallback
 * is `echo .` every three seconds at ~557k tokens a turn (issue #874). A blocking Bash call is the only
 * wait an isolated subagent can express when NOTHING pending would wake it.
 *
 * It is OFFERED as the efficient alternative to polling, alongside simply waiting on the subagents you
 * spawned. It does not tell the agent when to end its turn — webpieces names the efficient option and
 * blocks the wasteful one, and leaves the turn-level judgement where it belongs (issue #902).
 */
describe('ReviewerWaitProbe waits on exactly what finish blocks on', () => {
    it('is not done while a verdict is missing', async () => {
        const p = probe([checklist('a'), checklist('b')]);
        writeVerdict('a', 'green', 'looks fine');
        expect(await p.done()).toBe(false);
        expect(p.describe()).toBe('1 of 2 verdicts in');
    });

    it('is done once every awaited verdict has landed', async () => {
        const p = probe([checklist('a'), checklist('b')]);
        writeVerdict('a', 'green', 'looks fine');
        writeVerdict('b', 'red', 'shim in Foo.ts line 12');
        expect(await p.done()).toBe(true);
    });

    /**
     * A RED verdict is a completed review, so the wait ENDS on it. Judging it is
     * `wp-finish-upsert-pr`'s job and stays there — a waiter that kept waiting for a reviewer to change
     * its mind would never return.
     */
    it('ends on a red verdict rather than waiting for it to turn green', async () => {
        const p = probe([checklist('a')]);
        writeVerdict('a', 'red', 'shim in Foo.ts line 12');
        expect(await p.done()).toBe(true);
        const report = p.verdictReport(new WaitOutcome(true, 12_000));
        expect(report).toContain('🔴');
        expect(report).toContain('shim in Foo.ts line 12');
        expect(report).toContain('REFUSED');
    });

    it('prints a green verdict without repeating its output, which is already on the PR', async () => {
        const p = probe([checklist('a')]);
        writeVerdict('a', 'green', 'a very long reviewer essay nobody needs twice');
        await p.done();
        const report = p.verdictReport(new WaitOutcome(true, 4_000));
        expect(report).toContain('🟢');
        expect(report).not.toContain('very long reviewer essay');
        expect(report).toContain('Nothing is owed');
    });

    /**
     * An OPTIONAL checklist nobody ran is never going to get a verdict, so waiting for one would never
     * end. It is excluded from the WAIT and still listed in the REPORT — a shorter list would let it
     * read as though everything passed.
     */
    it('does not wait for an optional checklist nobody ran, but still reports it', async () => {
        const waited = [checklist('a')];
        const p = probe(waited, [checklist('a'), checklist('opt', false)]);
        writeVerdict('a', 'green', 'fine');
        expect(await p.done()).toBe(true);
        const report = p.verdictReport(new WaitOutcome(true, 1_000));
        expect(report).toContain('opt');
        expect(report).toContain('❓');
    });
});

describe('ReviewerWaitProbe timeout report', () => {
    it('names the command to run again and says it is not a failure', async () => {
        const p = probe([checklist('a'), checklist('b')]);
        writeVerdict('a', 'green', 'fine');
        await p.done();
        const text = p.stillWaitingReport(new WaitOutcome(false, 540_000));
        expect(text).toContain('pnpm wp-await-reviews');
        expect(text).toContain('not a failure');
        expect(text).toContain('1 of 2 still owe a verdict: b');
    });
});

/**
 * Issue #1053: round 2 re-briefs round 1's RED, and that round-1 file is still on disk when the wait starts.
 * It is not an answer to THIS round, so it must not end the wait.
 */
describe('ReviewerWaitProbe ignores a verdict from an earlier round than the one stage ② briefed', () => {
    it('keeps waiting on a round-1 verdict during round 2, and ends on the round-2 one', async () => {
        writeVerdict('a', 'red', 'judged the previous diff', 1);
        const p = new ReviewerWaitProbe(new ReviewJsonService(), summaryPath, [checklist('a')], [checklist('a')], 2);
        expect(await p.done()).toBe(false);
        writeVerdict('a', 'orange', 'judged this diff', 2);
        expect(await p.done()).toBe(true);
        const report = p.verdictReport(new WaitOutcome(true, 1_000));
        expect(report).toContain('🟠');
        expect(report).toContain('wp-write-review-fixes');
        expect(report).toContain('Do NOT spawn a reviewer');
    });
});
