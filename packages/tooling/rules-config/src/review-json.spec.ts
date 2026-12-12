import { checkoutLayout, specTempDirs } from '@webpieces/tooling-testkit';
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { DotWebpieces } from '@webpieces/tooling-common';
import { prDirFor, summaryJsonPath, summaryJsonSchemaHint, RequiredChecklist, ChecklistResult, ChecklistOverride, ChecklistReviewContext, ReviewJsonService, PrContext } from './review-json';
import { ChecklistInstructionsService } from './checklist-instructions';
import { WEBPIECES_TMP_DIR, PR_REVIEW_DIR } from '@webpieces/tooling-common';
import { InformAiError } from '@webpieces/tooling-common';
import { toError } from '@webpieces/tooling-common/to-error';
import { REVIEWER_AGENTS_PLACEHOLDER, ReviewerAgentPolicy } from './checklist-config';

const agentPolicy = (name: string): ReviewerAgentPolicy => new ReviewerAgentPolicy(name, REVIEWER_AGENTS_PLACEHOLDER);
function tmpFile(contents: string): string {
    const dir = specTempDirs.make('wp-review-');
    const file = path.join(dir, 'summary.json');
    fs.writeFileSync(file, contents);
    return file;
}
describe('summaryJsonPath', () => {
    it('snapshots changed intent without overwriting earlier publications or consuming active metadata', () => {
        const service = new ReviewJsonService();
        const file = tmpFile(
            JSON.stringify({ title: 'First intent', summary: 'Fixes #1114', riskScore: 10 }),
        );
        const first = service.snapshotSummaryJson(file);
        const audit = fs.readFileSync(first, 'utf8');
        fs.writeFileSync(
            file,
            JSON.stringify({ title: 'Changed intent', summary: 'Fixes #1115', riskScore: 40 }),
        );
        const second = service.snapshotSummaryJson(file);
        expect(first).not.toBe(second);
        expect(fs.readFileSync(first, 'utf8')).toBe(audit);
        expect(JSON.parse(audit)).toMatchObject({
            title: 'First intent',
            summary: 'Fixes #1114',
            riskScore: 10,
        });
        expect(JSON.parse(fs.readFileSync(second, 'utf8'))).toMatchObject({
            title: 'Changed intent',
            summary: 'Fixes #1115',
            riskScore: 40,
        });
        expect(fs.readFileSync(second, 'utf8')).toContain('AUDIT ONLY');
        expect(fs.readFileSync(file, 'utf8')).not.toContain('AUDIT ONLY');
    });

    it('places summary.json under the per-feature pr-review dir', () => {
        const p = summaryJsonPath('/repo', 'dean-feat');
        expect(p).toBe(path.join('/repo', WEBPIECES_TMP_DIR, PR_REVIEW_DIR, 'dean-feat', 'summary.json'));
    });
    it('prDirFor returns the pr-review home for a feature', () => {
        const p = prDirFor('/repo', 'dean-feat');
        expect(p).toBe(path.join('/repo', WEBPIECES_TMP_DIR, PR_REVIEW_DIR, 'dean-feat'));
    });
});
/**
 * The one that matters in a worktree: summary.json and every review-<id>.json are AUTHORED BY AN AGENT,
 * and a worktree-isolated agent's write tool refuses any path under the shared checkout. So this dir
 * rides on `tree()` (the worktree's own root), never on the primary clone — otherwise the flow prints a
 * path and then blocks the write to it.
 */
describe('summaryJsonPath in a LINKED worktree', () => {
    it('lands inside the worktree, not in the primary clone', () => {
        const tmp = specTempDirs.makeReal('wp-review-wt-');
        const primary = path.join(tmp, 'primary');
        const worktree = path.join(tmp, 'wt-feature');
        fs.mkdirSync(primary, { recursive: true });
        // Laid out on disk exactly as git lays out a primary clone + linked worktree — no git process (#1381).
        checkoutLayout.primaryWithWorktree(primary, worktree, 'feature');
        fs.writeFileSync(path.join(primary, 'webpieces.config.json'), '{}\n');
        const svc = new ReviewJsonService(new DotWebpieces());
        expect(svc.summaryJsonPath(worktree, 'feature')).toBe(path.join(worktree, WEBPIECES_TMP_DIR, PR_REVIEW_DIR, 'feature', 'summary.json'));
        // A verdict file sits beside it, so a reviewer subagent can write its own answer too.
        expect(svc.checklistResultPath(svc.summaryJsonPath(worktree, 'feature'), 'backwards-compat-reviewer', 1)).toBe(path.join(worktree, WEBPIECES_TMP_DIR, PR_REVIEW_DIR, 'feature', 'review-round1-backwards-compat-reviewer.json'));
        // And nothing about it is under the primary clone.
        expect(svc.prDirFor(worktree, 'feature').startsWith(primary + path.sep)).toBe(false);
        fs.rmSync(tmp, { recursive: true, force: true });
    });
});
/**
 * Archiving is the STALE half of the same bug as the stage-② reordering: a summary.json left in place after
 * a PR is posted is a live-looking file describing a review that already shipped, and the next stage-② run
 * on the branch finds it there. A reviewer whose checklist judges the PR's stated intent then validates the
 * PREVIOUS round's title and returns GREEN on content that no longer exists. The move is what makes that
 * impossible; the note is what stops the archive being copied forward as if it were current.
 */
describe('archiveSummaryJson', () => {
    const svc = new ReviewJsonService();
    const aReview = (title: string): string =>
        JSON.stringify({
            title,
            agent: 'codex',
            model: 'unknown',
            riskScore: 10,
            riskLevel: 'green',
            addressesIssues: [],
            summary: 's',
            violations: [],
            risks: [],
            filesToReview: [],
        });
    it('moves summary.json to old-summary.json — the original no longer exists', () => {
        const file = tmpFile(aReview('First round'));
        const archived = svc.archiveSummaryJson(file);
        expect(archived).toBe(path.join(path.dirname(file), 'old-summary.json'));
        expect(fs.existsSync(file)).toBe(false);
        expect(fs.existsSync(archived)).toBe(true);
    });
    it('stamps the audit-only note as the FIRST key, ahead of the review content', () => {
        const file = tmpFile(aReview('First round'));
        const body = fs.readFileSync(svc.archiveSummaryJson(file), 'utf8');
        const keys = Object.keys(JSON.parse(body) as Record<string, unknown>);
        expect(keys[0]).toBe('_ARCHIVED_AUDIT_ONLY');
        expect(keys).toContain('title');
        expect(body).toContain('AUDIT');
        expect(body).toContain('write a FRESH summary.json');
    });
    it('preserves the reviewed content so the archive is usable as an audit trail', () => {
        const file = tmpFile(aReview('First round'));
        const parsed = JSON.parse(fs.readFileSync(svc.archiveSummaryJson(file), 'utf8')) as Record<string, unknown>;
        expect(parsed['title']).toBe('First round');
        expect(parsed['riskLevel']).toBe('green');
    });
    // Always the same path — the archive holds the LAST review and only the last one, never a series.
    it('overwrites a previous archive rather than accumulating files', () => {
        const first = tmpFile(aReview('First round'));
        const dir = path.dirname(first);
        svc.archiveSummaryJson(first);
        fs.writeFileSync(first, aReview('Second round'));
        svc.archiveSummaryJson(first);
        const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'old-summary.json'), 'utf8')) as Record<string, unknown>;
        expect(parsed['title']).toBe('Second round');
        expect(fs.readdirSync(dir)).toEqual(['old-summary.json']);
    });
    it('is a no-op when there is nothing to archive', () => {
        const file = tmpFile(aReview('gone'));
        fs.rmSync(file);
        expect(svc.archiveSummaryJson(file)).toBe('');
    });
    // THE point of the whole thing: after a finish, the next round cannot silently reuse the old review.
    it('leaves the branch unable to reach finish again without a fresh review', () => {
        const file = tmpFile(aReview('First round'));
        svc.archiveSummaryJson(file);
        expect((): unknown => new ReviewJsonService().loadSummaryJson(file)).toThrow(InformAiError);
    });
    it('points the "not found" complaint at the archive instead of reading as data loss', () => {
        const file = tmpFile(aReview('First round'));
        svc.archiveSummaryJson(file);
        // webpieces-disable no-unmanaged-exceptions -- the assertion IS the thrown message
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            new ReviewJsonService().loadSummaryJson(file);
            expect.fail('expected loadSummaryJson to refuse');
        } catch (err: unknown) {
            const error = toError(err);
            expect(error.message).toContain('old-summary.json');
            expect(error.message).toContain('AUDIT ONLY');
        }
    });
    it('says nothing about an archive when none was ever written', () => {
        const file = tmpFile(aReview('x'));
        fs.rmSync(file);
        // webpieces-disable no-unmanaged-exceptions -- the assertion IS the thrown message
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            new ReviewJsonService().loadSummaryJson(file);
            expect.fail('expected loadSummaryJson to refuse');
        } catch (err: unknown) {
            const error = toError(err);
            expect(error.message).not.toContain('old-summary.json');
        }
    });
});
describe('loadSummaryJson', () => {
    it('uses the caller-supplied retry command in validation errors', () => {
        expect(() => new ReviewJsonService().loadSummaryJson('/nope/summary.json', [], '', {}, 'pnpm wp-human-post-pr')).toThrowError(/Then re-run: pnpm wp-human-post-pr/);
    });
    it('loads a valid review and derives the emoji from riskLevel', () => {
        const file = tmpFile(
            JSON.stringify({
                title: 'Fix the thing',
                agent: 'codex',
                model: 'unknown',
                riskScore: 42,
                riskLevel: 'yellow',
                addressesIssues: [],
                summary: 'ok',
                violations: ['a'],
                risks: [],
                filesToReview: ['x.ts'],
            }),
        );
        const review = new ReviewJsonService().loadSummaryJson(file);
        expect(review.riskScore).toBe(42);
        expect(review.riskLevel).toBe('yellow');
        expect(review.riskEmoji).toBe('🟡');
        expect(review.violations).toEqual(['a']);
        expect(review.filesToReview).toEqual(['x.ts']);
    });
    it('reads a trimmed title and REQUIRES it (hard-reject when absent or blank)', () => {
        const withTitle = tmpFile(
            JSON.stringify({
                title: '  Fix the thing  ',
                agent: 'codex',
                model: 'unknown',
                riskScore: 10,
                riskLevel: 'green',
                addressesIssues: [],
            }),
        );
        expect(new ReviewJsonService().loadSummaryJson(withTitle).title).toBe('Fix the thing');
        const without = tmpFile(JSON.stringify({ agent: 'codex', model: 'unknown', riskScore: 10, riskLevel: 'green' }));
        expect(() => new ReviewJsonService().loadSummaryJson(without)).toThrowError(/"title" must be a non-empty/);
        const blank = tmpFile(
            JSON.stringify({
                title: '   ',
                agent: 'codex',
                model: 'unknown',
                riskScore: 10,
                riskLevel: 'green',
                addressesIssues: [],
            }),
        );
        expect(() => new ReviewJsonService().loadSummaryJson(blank)).toThrowError(/"title" must be a non-empty/);
    });
    it('throws InformAiError with the schema when the file is missing', () => {
        expect(() => new ReviewJsonService().loadSummaryJson('/nope/summary.json')).toThrowError(InformAiError);
        expect(() => new ReviewJsonService().loadSummaryJson('/nope/summary.json')).toThrowError(/Required summary.json not found/);
    });
    it('throws on malformed JSON', () => {
        const file = tmpFile('{ not json');
        expect(() => new ReviewJsonService().loadSummaryJson(file)).toThrowError(/not valid JSON/);
    });
    it('throws on an out-of-range riskScore and a bad riskLevel', () => {
        const file = tmpFile(
            JSON.stringify({
                agent: 'codex',
                model: 'unknown',
                riskScore: 200,
                riskLevel: 'orange',
            }),
        );
        expect(() => new ReviewJsonService().loadSummaryJson(file)).toThrowError(/riskScore.*0–100/);
    });
});
function validReview(overrides: Record<string, unknown> = {}): string {
    return JSON.stringify({
        title: 'Fix the thing',
        agent: 'codex',
        model: 'unknown',
        riskScore: 10,
        riskLevel: 'green',
        addressesIssues: [],
        summary: 'ok',
        violations: [],
        risks: [],
        filesToReview: [],
        ...overrides,
    });
}
const REQ = (id: string): RequiredChecklist => new RequiredChecklist(id, agentPolicy(id), `.claude/review/${id}.md`, ['x.sql']);
// Write summary.json + optional per-checklist files into one shared dir; return the summary.json path.
function tmpReviewWith(results: Record<string, unknown>): string {
    const dir = specTempDirs.make('wp-review-pf-');
    const file = path.join(dir, 'summary.json');
    fs.writeFileSync(path.join(dir, 'review-stage.json'), JSON.stringify({ round: 1, reviewersBriefed: Object.keys(results), evidenceContracts: {} }));
    fs.writeFileSync(file, validReview());
    for (const [id, body] of Object.entries(results)) {
        fs.writeFileSync(path.join(dir, `review-round1-${id}.json`), JSON.stringify({ agent: 'claude', model: 'opus', ...(body as object) }));
    }
    return file;
}
describe('writePrContext', () => {
    it('writes base/head/changedFiles JSON to pr-context.json and round-trips', () => {
        const svc = new ReviewJsonService();
        const repo = specTempDirs.make('wp-prctx-');
        const p = svc.writePrContext(repo, 'feat', new PrContext('base123', 'head456', ['a.ts', 'db/1.sql'], true, ['a.ts'], 'git diff base123', '/repo/diff', '2026-07-30T00:00:00.000Z'));
        expect(p).toBe(svc.prContextPath(repo, 'feat'));
        const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
        expect(parsed).toEqual({
            base: 'base123',
            // A real sha, NOT the literal 'HEAD'. 'HEAD' is not a fact: it cannot be compared later to
            // detect that the tree moved under a review, which is what the stage-② receipt needs.
            head: 'head456',
            changedFiles: ['a.ts', 'db/1.sql'],
            // Recorded so a reviewer is never handed a range that silently excludes uncommitted work.
            dirty: true,
            dirtyFiles: ['a.ts'],
            diffCommand: 'git diff base123',
            diffDir: '/repo/diff',
            generatedAt: '2026-07-30T00:00:00.000Z',
            // Point C of the same trio the 3-point merge records. Without it nothing downstream can
            // answer "did main move while this branch was under review?".
            hashMainHead: '',
        });
    });
});
describe('loadSummaryJson checklists (review-<id>.json verdicts)', () => {
    it('throws when a matched checklist has no verdict, naming the reviewer subagent', () => {
        const file = tmpFile(validReview());
        expect(() => new ReviewJsonService().loadSummaryJson(file, [REQ('migrations')])).toThrowError(/has no verdict/);
        expect(() => new ReviewJsonService().loadSummaryJson(file, [REQ('migrations')])).toThrowError(/"migrations" subagent/);
    });
    it('passes when review-<id>.json has status:green', () => {
        const file = tmpReviewWith({
            migrations: { id: 'migrations', status: 'green', output: 'no NOT NULL added' },
        });
        const review = new ReviewJsonService().loadSummaryJson(file, [REQ('migrations')]);
        expect(review.results[0].id).toBe('migrations');
        expect(review.results[0].status).toBe('green');
    });
    it('refuses status:red with no override, printing the reviewer output', () => {
        const file = tmpReviewWith({
            migrations: { status: 'red', output: 'NOT NULL without backfill' },
        });
        expect(() => new ReviewJsonService().loadSummaryJson(file, [REQ('migrations')])).toThrowError(/FAILED review/);
        expect(() => new ReviewJsonService().loadSummaryJson(file, [REQ('migrations')])).toThrowError(/NOT NULL without backfill/);
    });
    // 'yellow' SHIPS. It exists so a reviewer can pass a change and still flag a concern, instead of failing
    // the PR and overriding its own failure — which reads as a deliberately-accepted defect, not a note.
    it('passes status:yellow — a concern is published, not a blocker', () => {
        const file = tmpReviewWith({
            migrations: { status: 'yellow', output: 'index added without CONCURRENTLY' },
        });
        const review = new ReviewJsonService().loadSummaryJson(file, [REQ('migrations')]);
        expect(review.results[0].status).toBe('yellow');
    });
    it('two concurrent per-file writes both survive (no shared-file clobber)', () => {
        const file = tmpReviewWith({
            migrations: { status: 'green', output: 'ok' },
            dockerfiles: { status: 'green', output: 'ok' },
        });
        const review = new ReviewJsonService().loadSummaryJson(file, [REQ('migrations'), REQ('dockerfiles')]);
        expect(review.results.map((r): string => r.id).sort()).toEqual(['dockerfiles', 'migrations']);
    });
    // The schema hint is now ONLY the summary.json shape. Checklist instructions moved to
    // ChecklistInstructionsService (one renderer, shared by wp-review-upsert-pr / wp-finish / this file's errors) —
    // they used to be appended here AND printed by wp-start, two copies that could drift.
    it('carries no checklist instructions at all — that is ChecklistInstructionsService now', () => {
        const hint = summaryJsonSchemaHint('/repo/summary.json');
        expect(hint).toContain('"riskScore"');
        expect(hint).not.toContain('subagent');
        expect(hint).not.toContain('review-');
    });
});
// `success` was removed outright. The point of these cases is the MESSAGE, not just the refusal: a verdict
// file that exists must never be reported as one that was never written, or the AI re-runs a reviewer that
// already ran instead of correcting four characters of JSON.
describe('loadSummaryJson — the removed `success` field', () => {
    it('names `success` as removed and does NOT claim the verdict is missing', () => {
        const file = tmpReviewWith({
            migrations: { id: 'migrations', success: true, output: 'ok' },
        });
        expect(() => new ReviewJsonService().loadSummaryJson(file, [REQ('migrations')])).toThrowError(/"success"/);
        expect(() => new ReviewJsonService().loadSummaryJson(file, [REQ('migrations')])).toThrowError(/REMOVED/);
        expect(() => new ReviewJsonService().loadSummaryJson(file, [REQ('migrations')])).not.toThrowError(/has no verdict/);
    });
    it('prints the replacement shape, so the fix needs no doc lookup', () => {
        const file = tmpReviewWith({ migrations: { success: false, output: 'bad' } });
        expect(() => new ReviewJsonService().loadSummaryJson(file, [REQ('migrations')])).toThrowError(/green \| yellow \| orange \| red/);
    });
    it('reports an INVALID status as invalid — not as a legacy file and not as a missing one', () => {
        const file = tmpReviewWith({
            migrations: { id: 'migrations', status: 'purple', output: 'ok' },
        });
        expect(() => new ReviewJsonService().loadSummaryJson(file, [REQ('migrations')])).toThrowError(/no valid "status"/);
        expect(() => new ReviewJsonService().loadSummaryJson(file, [REQ('migrations')])).not.toThrowError(/has no verdict/);
        expect(() => new ReviewJsonService().loadSummaryJson(file, [REQ('migrations')])).not.toThrowError(/"success"/);
    });
    // Unparseable bytes stay tolerant: a half-written file degrades to the same message as an absent one,
    // which is honest — there is nothing readable there — and never wedges the branch.
    it('still degrades unparseable JSON to the missing-verdict message', () => {
        const dir = specTempDirs.make('wp-review-bad-');
        const file = path.join(dir, 'summary.json');
        fs.writeFileSync(file, validReview());
        fs.writeFileSync(path.join(dir, 'review-round1-migrations.json'), '{ not json');
        expect(() => new ReviewJsonService().loadSummaryJson(file, [REQ('migrations')])).toThrowError(/has no verdict/);
    });
});
// The set every message lists. An already-reviewed checklist must NOT reappear: re-instructing it invites a
// redundant second reviewer run and reads as though the earlier verdict did not count.
// One authorization, reused: a real ChecklistOverride, never an object literal (CLAUDE.md).
const OVERRIDE = new ChecklistOverride('a', 'human, in-session', '2026-09-03T18:22:11Z', 'accepted, tracked in JIRA-1');
// The summary.json path every refusalError assertion renders against — it is what the printed heredoc's
// override path is derived from.
const REVIEW_PATH = '/repo/.webpieces/pr-review/feat/summary.json';
describe('ReviewJsonService.pendingChecklists', () => {
    const svc2 = new ReviewJsonService();
    const req = (id: string): RequiredChecklist => new RequiredChecklist(id, agentPolicy(id), '', ['x.sql'], ['**/*.sql']);
    it('drops the ones that passed and keeps the ones with no verdict', () => {
        const required = [req('a'), req('b')];
        const results = [new ChecklistResult('unknown', 'unknown', 'a', 'green', 'ok', null)];
        expect(svc2.pendingChecklists(required, results).map((r): string => r.id)).toEqual(['b']);
    });
    it('keeps an un-overridden FAIL (it still owes a passing verdict)', () => {
        const results = [new ChecklistResult('unknown', 'unknown', 'a', 'red', 'bad', null)];
        expect(svc2.pendingChecklists([req('a')], results).map((r): string => r.id)).toEqual(['a']);
    });
    it('drops an OVERRIDDEN fail — the ship-anyway decision was stated, so it is resolved', () => {
        const results = [new ChecklistResult('unknown', 'unknown', 'a', 'red', 'bad', OVERRIDE)];
        expect(svc2.pendingChecklists([req('a')], results)).toEqual([]);
    });
    // The mis-gate guard. A yellow verdict SHIPS, so it must not be listed as owed — if it were, the
    // outstanding set would never empty and wp-finish would refuse the PR forever no matter how many times
    // the reviewer ran.
    it('drops a YELLOW verdict — it passed, with a concern published rather than a blocker raised', () => {
        const results = [new ChecklistResult('unknown', 'unknown', 'a', 'yellow', 'no rate limit on the new route', null)];
        expect(svc2.pendingChecklists([req('a')], results)).toEqual([]);
    });
    it('keeps a verdict whose FORMAT could not be read (it never resolved to an outcome)', () => {
        const results = [new ChecklistResult('unknown', 'unknown', 'a', '', 'ok', null, 'uses the removed "success" field')];
        expect(svc2.pendingChecklists([req('a')], results).map((r): string => r.id)).toEqual(['a']);
    });
});
// The ONE renderer behind wp-review-upsert-pr, wp-finish's fail-fast, and summary.json validation errors.
describe('ChecklistInstructionsService', () => {
    const inst = new ChecklistInstructionsService(new ReviewJsonService());
    // A CLEAN-tree context: base→head, both real shas. The command is GIVEN, never assembled here — see
    // the dirty-tree regression test below for why that distinction is the whole point.
    const CTX = new ChecklistReviewContext('abc1234', '/repo/.webpieces/pr-review/feat/pr-context.json', 'git diff abc1234 def5678 -- <file>');
    const REVIEW = '/repo/.webpieces/pr-review/feat/summary.json';
    it('renders nothing at all when nothing is pending, so callers can concatenate blindly', () => {
        expect(inst.render([], REVIEW, CTX)).toBe('');
    });
    it('names each subagent, its repo-relative doc, and the exact verdict file it must write', () => {
        const req = new RequiredChecklist('db', agentPolicy('db-reviewer'), '.claude/review/db.md', ['db/1.sql'], ['**/*.sql']);
        const text = inst.render([req], REVIEW, CTX);
        expect(text).toContain('• checklist db');
        expect(text).toContain('doc to read:  .claude/review/db.md');
        expect(text).toContain('/repo/.webpieces/pr-review/feat/review-round<N>-db.json');
    });
    it('states the ONE verdict format once, not repeated under every reviewer', () => {
        const two = [new RequiredChecklist('a', agentPolicy('a'), '', ['x'], ['**']), new RequiredChecklist('b', agentPolicy('b'), '', ['x'], ['**'])];
        const text = inst.render(two, REVIEW, CTX);
        expect(text.split('"output": "what you checked / found"').length - 1).toBe(1);
    });
    // The block must never get quietly SHORTER. It used to omit the diff lines entirely when no base
    // resolved, leaving a reviewer with filenames and no way to read the change — indistinguishable from a
    // complete instruction. An unresolvable base is now stated as the problem it is.
    it('states an unresolvable base out loud instead of omitting the diff instruction', () => {
        const req = new RequiredChecklist('a', agentPolicy('a'), '', ['x.ts'], ['**']);
        const text = inst.render([req], REVIEW, new ChecklistReviewContext());
        expect(text).toContain('No diff base resolved');
        expect(text).toContain('merge-base origin/main HEAD');
    });
    it('inlines the diff command it was GIVEN, and the authoritative full-file-set path', () => {
        const req = new RequiredChecklist('a', agentPolicy('a'), '', ['x'], ['**']);
        const text = inst.render([req], REVIEW, CTX);
        expect(text).toContain('git diff abc1234 def5678 -- <file>');
        expect(text).toContain('/repo/.webpieces/pr-review/feat/pr-context.json');
    });
});
// Split out to keep each describe under the method-length limit. These are the diff-command tests: the
// renderer must print the command it was GIVEN, never re-assemble `<base> HEAD`.
describe('ChecklistInstructionsService — the diff command', () => {
    const inst = new ChecklistInstructionsService(new ReviewJsonService());
    const REVIEW = '/repo/.webpieces/pr-review/feat/summary.json';
    /**
     * THE regression test for the recorded failure.
     *
     * This renderer used to hand-assemble `git diff <baseSha> HEAD -- <file>`. On a dirty tree that range is
     * empty — the changed-FILE set is computed base→working-tree — so a reviewer was handed a file list and
     * a command that showed it nothing. A real reviewer subagent ran that command, got no output, and had
     * to guess its way to `git diff HEAD`.
     *
     * The command must therefore come from the basis that produced the file set, and a dirty one must carry
     * NO head. Asserting the absence of ` HEAD ` is the point: that token reappearing IS the bug.
     */
    it('prints the dirty-tree command with NO head, and never re-assembles `<base> HEAD`', () => {
        const dirty = new ChecklistReviewContext('abc1234', '/repo/.webpieces/pr-review/feat/pr-context.json', 'git diff abc1234 -- <file>', '', true);
        const text = inst.render([new RequiredChecklist('a', agentPolicy('a'), '', ['x'], ['**'])], REVIEW, dirty);
        expect(text).toContain('git diff abc1234 -- <file>');
        expect(text).not.toContain('git diff abc1234 HEAD');
        // …and it must SAY the diff includes uncommitted work, so the reviewer knows what it is judging.
        expect(text).toContain('INCLUDES uncommitted');
    });
    // A materialized diff is one Read instead of a shell-out per file, so it leads when it exists.
    it('points at the extracted diff when one was materialized', () => {
        const withDiff = new ChecklistReviewContext('abc1234', '/repo/ctx.json', 'git diff abc1234 def5678 -- <file>', '/repo/.webpieces/pr-review/feat/diff');
        const text = inst.render([new RequiredChecklist('a', agentPolicy('a'), '', ['x'], ['**'])], REVIEW, withDiff);
        expect(text).toContain('/repo/.webpieces/pr-review/feat/diff/ALL.diff');
        expect(text).toContain('manifest.json');
    });
    // An older pr-gate wrote a context with no command. Guessing `<base> HEAD` to fill the gap would
    // resurrect the exact bug above, so the gap is stated instead.
    it('states a missing reproduce command rather than inventing one', () => {
        const noCmd = new ChecklistReviewContext('abc1234', '/repo/ctx.json');
        const text = inst.render([new RequiredChecklist('a', agentPolicy('a'), '', ['x'], ['**'])], REVIEW, noCmd);
        expect(text).toContain('no reproduce command recorded');
        expect(text).not.toContain('git diff abc1234 HEAD');
    });
    // A truncated list that looks complete is how a reviewer reviews 6 of 40 files and reports success.
});
// Split out to keep each describe inside the method-length limit.
describe('ChecklistInstructionsService — scope wording and lossless lists', () => {
    const inst = new ChecklistInstructionsService(new ReviewJsonService());
    const CTX = new ChecklistReviewContext('abc1234', '/repo/.webpieces/pr-review/feat/pr-context.json');
    const REVIEW = '/repo/.webpieces/pr-review/feat/summary.json';
    it('never truncates the matched list silently — it states how many were dropped', () => {
        const many = Array.from({ length: 40 }, (_v: unknown, i: number): string => `db/${i}.sql`);
        const req = new RequiredChecklist('a', agentPolicy('a'), '', many, ['**/*.sql']);
        expect(inst.render([req], REVIEW, CTX)).toContain('+34 more (40 total)');
    });
    it('names the glob that fired, so a precise match is distinguishable from a blanket one', () => {
        const req = new RequiredChecklist('a', agentPolicy('a'), '', ['db/1.sql'], ['**/*.sql']);
        expect(inst.render([req], REVIEW, CTX)).toContain('matched "**/*.sql"');
    });
    // NOT every checklist is pattern-matched. Calling a patternless checklist's file list "matched" implies
    // it is a narrow slice of the diff when it is in fact the whole thing.
    it('says ALWAYS RUNS for a patternless checklist instead of calling the whole diff a match', () => {
        const req = new RequiredChecklist('a', agentPolicy('a'), '', ['x.ts', 'y.ts'], []);
        const text = inst.render([req], REVIEW, CTX);
        expect(text).toContain('ALWAYS RUNS');
        expect(text).toContain('all 2 changed file(s)');
        expect(text).not.toContain('file(s) matched');
    });
});
/**
 * Round-numbered verdict files (issue #1053). Every round's verdict is its own `review-round<N>-<id>.json`
 * and nothing is ever moved or overwritten: the healthy workflow — reviewer refuses → author fixes → the
 * next round passes — keeps BOTH, and the gate reads the highest round.
 */
describe('round-numbered verdict files', () => {
    const svc = new ReviewJsonService();
    const verdict = (status: string, output: string): string =>
        JSON.stringify(new ChecklistResult('claude', 'opus', 'migrations', status, output, null));
    it('reads the HIGHEST round as the live verdict, and keeps every earlier round on disk', () => {
        const file = tmpReviewWith({});
        const dir = path.dirname(file);
        fs.writeFileSync(svc.checklistResultPath(file, 'migrations', 1), verdict('red', 'NOT NULL without backfill'));
        fs.writeFileSync(svc.checklistResultPath(file, 'migrations', 2), verdict('green', 'backfill added'));
        const results = svc.loadChecklistResults(file, [REQ('migrations')]);
        expect(results.map((r: ChecklistResult): string => `${r.round}:${r.status}`)).toEqual(['2:green']);
        expect(svc.latestVerdictRound(file, 'migrations')).toBe(2);
        expect(svc.latestChecklistResultPath(file, 'migrations')).toBe(path.join(dir, 'review-round2-migrations.json'));
        expect(fs.existsSync(path.join(dir, 'review-round1-migrations.json'))).toBe(true);
    });
    it('never reads the fixes record or a provenance file as a verdict', () => {
        const file = tmpReviewWith({});
        const dir = path.dirname(file);
        fs.writeFileSync(path.join(dir, 'review-round3-fixes.json'), '{}');
        fs.writeFileSync(path.join(dir, 'review-round4-migrations.provenance.json'), '{}');
        expect(svc.latestVerdictRound(file, 'migrations')).toBe(0);
        expect(svc.latestVerdictRound(file, 'fixes')).toBe(3);
        expect(svc.loadChecklistResults(file, [REQ('migrations')])).toEqual([]);
        expect(svc.latestChecklistResultPath(file, 'migrations')).toBe('');
    });
    it('matches the id exactly — `db` never picks up `db-migrations`', () => {
        const file = tmpReviewWith({});
        fs.writeFileSync(svc.checklistResultPath(file, 'db-migrations', 5), verdict('green', 'ok'));
        expect(svc.latestVerdictRound(file, 'db')).toBe(0);
        expect(svc.latestVerdictRound(file, 'db-migrations')).toBe(5);
    });
});

/** ORANGE — the final round's must-fix, never re-reviewed (issue #1053). */
describe('orange verdicts', () => {
    const svc = new ReviewJsonService();
    it('an ORANGE with no recorded fix REFUSES, names the fix recorder and never a reviewer', () => {
        const file = tmpReviewWith({ migrations: { id: 'migrations', status: 'orange', output: 'add the backfill' } });
        expect(svc.orangeChecklists([REQ('migrations')], svc.loadChecklistResults(file, [REQ('migrations')])).map((r): string => r.id)).toEqual(['migrations']);
        expect(() => svc.loadSummaryJson(file, [REQ('migrations')])).toThrowError(/ORANGE/);
        expect(() => svc.loadSummaryJson(file, [REQ('migrations')])).toThrowError(/wp-write-review-fixes/);
        expect(() => svc.loadSummaryJson(file, [REQ('migrations')])).toThrowError(/Do NOT spawn a reviewer/);
    });
    it('an ORANGE whose fix was recorded SHIPS, carrying the stamp for the dashboard', () => {
        const file = tmpReviewWith({ migrations: { id: 'migrations', status: 'orange', output: 'add the backfill' } });
        const stamp = 'orange at aaaaaaaa, author-fixed in bbbbbbbb, not re-reviewed: added the backfill';
        const summary = svc.loadSummaryJson(file, [REQ('migrations')], '', { migrations: stamp });
        const verdict = svc.resolveVerdict(REQ('migrations'), summary.results);
        expect(verdict.status).toBe('orange-fixed');
        expect(verdict.detail).toBe(stamp);
    });
    it('the recorded-fix stamp NEVER turns a red into a pass — only an orange ships on a fix', () => {
        const results = [new ChecklistResult('claude', 'opus', 'migrations', 'red', 'refused', null)];
        results[0].remediation = 'orange at a, author-fixed in b, not re-reviewed: x';
        expect(svc.resolveVerdict(REQ('migrations'), results).status).toBe('fail');
    });
});

// A refusal is a RESULT, not a missing step. These two exist so every command says so in the same words —
// when "refused" was computed ad hoc it merged with "never ran" and produced "you MUST run these N reviewer
// subagent(s)", which an AI obeys by re-spawning a reviewer that already answered, forever.
describe('refusedChecklists / refusalError', () => {
    const svc = new ReviewJsonService();
    const req = (id: string): RequiredChecklist => new RequiredChecklist(id, agentPolicy(`${id}-reviewer`), '', ['x.sql'], ['**/*.sql']);
    it('selects exactly the CK_FAIL ones — not MISSING, BAD_FORMAT, WARN, PASS or OVERRIDDEN', () => {
        const required = [req('failed'), req('missing'), req('bad'), req('warn'), req('pass'), req('over')];
        const results = [new ChecklistResult('unknown', 'unknown', 'failed', 'red', 'refused', null), new ChecklistResult('unknown', 'unknown', 'bad', '', 'ok', null, 'uses the removed "success" field'), new ChecklistResult('unknown', 'unknown', 'warn', 'yellow', 'a concern', null), new ChecklistResult('unknown', 'unknown', 'pass', 'green', 'ok', null), new ChecklistResult('unknown', 'unknown', 'over', 'red', 'refused', OVERRIDE)];
        expect(svc.refusedChecklists(required, results).map((r): string => r.id)).toEqual(['failed']);
    });
    it("quotes the reviewer's own output — the finding is the whole point", () => {
        const results = [new ChecklistResult('unknown', 'unknown', 'a', 'red', 'gate 1: title names no ticket', null)];
        const text = svc.refusalError(req('a'), svc.resolveVerdict(req('a'), results), REVIEW_PATH);
        expect(text).toContain('gate 1: title names no ticket');
        expect(text).toContain('a-reviewer');
        expect(text).toContain('FAILED review');
    });
    // A red is never moved (issue #1053): the next round's verdict is a new file, so the text names the fix
    // recorder and the override file, and never a retired archive.
    it('names the fix recorder and the override file, and no archive', () => {
        const results = [new ChecklistResult('unknown', 'unknown', 'a', 'red', 'refused', null)];
        const text = svc.refusalError(req('a'), svc.resolveVerdict(req('a'), results), REVIEW_PATH);
        expect(text).toContain('wp-write-review-fixes');
        expect(text).toContain('override-a.json');
        expect(text).not.toContain('RETIRED');
        expect(text).not.toContain('.old');
    });
    // No regression in the summary.json validation path: it now renders through refusalError, and must still
    // produce the same FAIL wording it always did, un-archived form.
    it('requiredChecklistErrors still produces the same FAIL wording via the extracted renderer', () => {
        const file = tmpReviewWith({
            migrations: { status: 'red', output: 'NOT NULL without backfill' },
        });
        // webpieces-disable no-unmanaged-exceptions -- the assertion IS the thrown message
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            new ReviewJsonService().loadSummaryJson(file, [REQ('migrations')]);
            expect.fail('expected loadSummaryJson to refuse');
        } catch (err: unknown) {
            const error = toError(err);
            expect(error.message).toContain('FAILED review (status:"red")');
            expect(error.message).toContain('NOT NULL without backfill');
            expect(error.message).toContain('override-migrations.json');
            expect(error.message).not.toContain('RETIRED');
        }
    });
});
/**
 * summary.json validation and OPTIONAL checklists.
 *
 * `loadSummaryJson` is the second gate (ReviewerVerdictGate is the first), and it enforced "every matched
 * checklist has a verdict" independently. It has to learn the same exemption, or a declined optional review
 * would sail past the gate and then be rejected here — with the OLD message, telling the AI to spawn a
 * reviewer the human just declined.
 */
describe('loadSummaryJson — optional checklists', () => {
    const VALID = JSON.stringify({
        title: 'x',
        agent: 'codex',
        model: 'unknown',
        riskScore: 1,
        riskLevel: 'green',
        addressesIssues: [],
        summary: 's',
        violations: [],
        risks: [],
        filesToReview: [],
    });
    const svc = new ReviewJsonService();
    const optional = (): RequiredChecklist => new RequiredChecklist('ops-reviewer', agentPolicy('ops-reviewer'), '', ['Dockerfile'], ['**/Dockerfile'], false);
    const required = (): RequiredChecklist => new RequiredChecklist('db-reviewer', agentPolicy('db-reviewer'), '', ['db/1.sql'], ['**/*.sql'], true);
    const errorFrom = (file: string, reqs: RequiredChecklist[]): string => {
        // webpieces-disable no-unmanaged-exceptions -- the thrown message IS the assertion subject here
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            new ReviewJsonService().loadSummaryJson(file, reqs);
            return '';
        } catch (err: unknown) {
            const error = toError(err);
            return error.message;
        }
    };
    it('does not demand a verdict for an optional checklist nobody ran', () => {
        expect(errorFrom(tmpFile(VALID), [optional()])).toBe('');
    });
    it('still demands one for a REQUIRED checklist', () => {
        const message = errorFrom(tmpFile(VALID), [required()]);
        expect(message).toContain('MATCHED this diff but has no verdict');
        expect(message).toContain('db-reviewer');
    });
    it('still refuses an optional checklist that RAN and went red', () => {
        const file = tmpFile(VALID);
        fs.writeFileSync(path.join(path.dirname(file), 'review-stage.json'), JSON.stringify({ round: 1, reviewersBriefed: ['ops-reviewer'], evidenceContracts: {} }));
        fs.writeFileSync(
            svc.checklistResultPath(file, 'ops-reviewer', 1),
            JSON.stringify({
                agent: 'claude',
                model: 'opus',
                id: 'ops-reviewer',
                status: 'red',
                output: 'runs as root',
            }),
        );
        const message = errorFrom(file, [optional()]);
        expect(message).toContain('runs as root');
        expect(message).toContain('FAILED review');
    });
    it('optionalWithoutVerdict names exactly the optional checklists with no verdict file', () => {
        expect(svc.optionalWithoutVerdict([required(), optional()], []).map((r: RequiredChecklist): string => r.id)).toEqual(['ops-reviewer']);
        const ran = [new ChecklistResult('unknown', 'unknown', 'ops-reviewer', 'green', 'ok', null)];
        expect(svc.optionalWithoutVerdict([required(), optional()], ran)).toEqual([]);
    });
});
