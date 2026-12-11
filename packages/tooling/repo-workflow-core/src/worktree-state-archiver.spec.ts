import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { GitResultDto } from '@webpieces/tooling-common';
import { checkoutLayout, ProcessCallDto, specTempDirs } from '@webpieces/tooling-testkit';

import { WorkflowFeature, Porcelain } from './__tests__/workflow-feature';
import { CLASSIFICATION_MERGED_PR, DeletableWorktree } from './merged-branch-verdicts';
import { WorktreeReaper } from './worktree-reaper';
import {
    PublishedTreeArchive,
    WORKTREE_ARCHIVE_RECORD,
    WorktreeStateArchiver,
} from './worktree-state-archiver';

// The filesystem is the real one inside a temp dir. `renameSync` is wrapped ONLY so a test can make one
// rename answer EXDEV — what a worktree on another volume gets — without needing a second volume.
vi.mock('fs', async (importOriginal: () => Promise<typeof import('fs')>) => {
    const actual = await importOriginal();
    return { ...actual, renameSync: vi.fn(actual.renameSync) };
});

/**
 * Feature tests for issue #1530: a linked worktree's `.webpieces` lives in the tree, and is carried into
 * `<primary>/.webpieces/worktrees/<name>/` when its PR goes up and before it is reaped. The checkouts are
 * laid out on disk exactly as git lays them out (checkoutLayout), so DotWebpieces answers from real
 * files; only git — reached by the reaper — is mocked.
 */
let feature: WorkflowFeature;
let archiver: WorktreeStateArchiver;
let primary: string;
let worktree: string;
let gitCalls: string[];

function write(file: string, content: string = 'x'): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
}

function treeState(...segments: string[]): string {
    return path.join(worktree, '.webpieces', ...segments);
}

function archive(...segments: string[]): string {
    return path.join(primary, '.webpieces', 'worktrees', 'wt-feature', ...segments);
}

// What `wp-finish-upsert-pr` leaves in the tree by the time the PR is posted.
function stageFinishedTree(): void {
    write(treeState('pr-review', 'dean-feature', 'summary.json'), '{"summary":"Fixes #1530"}');
    write(treeState('pr-review', 'dean-feature', 'review-round1-ticket.json'), '{}');
    write(treeState('pr-review', 'dean-feature', 'diff', 'full.diff'), 'big diff');
    write(treeState('pr-review', 'dean-feature', 'instructions', 'reviewer.md'), 'briefing');
    write(treeState('logs', 'build.log'), 'build output');
    write(treeState('merge-info', 'staged', 'dean-feature', 'merge-1', 'updatemain-hashes.json'), '{}');
}

function finish(branch: string = 'dean/feature'): PublishedTreeArchive {
    return new PublishedTreeArchive(worktree, branch, 'dean-feature', ['logs', 'merge-info'], 'wp-finish-upsert-pr');
}

beforeEach(async () => {
    vi.mocked(fs.renameSync).mockClear();
    feature = await WorkflowFeature.create();
    gitCalls = [];
    archiver = feature.container.get(WorktreeStateArchiver);
    const base = specTempDirs.makeReal('wp-archiver-');
    primary = path.join(base, 'primary');
    worktree = path.join(base, 'wt-feature');
    checkoutLayout.primaryWithWorktree(primary, worktree, 'dean/feature');
});

describe('WorktreeStateArchiver.archiveAfterPublish — the end of wp-finish-upsert-pr', () => {
    it('COPIES the review files minus diff/ and instructions/, and MOVES logs/ and merge-info/', () => {
        stageFinishedTree();

        const report = archiver.archiveAfterPublish(finish());

        expect(report.error).toBe('');
        expect(report.archiveDir).toBe(archive());
        expect(fs.readFileSync(archive('pr-review', 'dean-feature', 'summary.json'), 'utf8')).toContain('Fixes #1530');
        expect(fs.existsSync(archive('pr-review', 'dean-feature', 'review-round1-ticket.json'))).toBe(true);
        expect(fs.existsSync(archive('pr-review', 'dean-feature', 'diff'))).toBe(false);
        expect(fs.existsSync(archive('pr-review', 'dean-feature', 'instructions'))).toBe(false);
        expect(fs.readFileSync(archive('logs', 'build.log'), 'utf8')).toBe('build output');
        expect(fs.existsSync(archive('merge-info', 'staged', 'dean-feature', 'merge-1'))).toBe(true);
        // The worktree KEEPS its review state — a same-PR update reuses its green verdicts (#1114) — and
        // the moved directories are gone from it.
        expect(fs.existsSync(treeState('pr-review', 'dean-feature', 'summary.json'))).toBe(true);
        expect(fs.existsSync(treeState('pr-review', 'dean-feature', 'diff', 'full.diff'))).toBe(true);
        expect(fs.existsSync(treeState('logs'))).toBe(false);
        expect(fs.existsSync(treeState('merge-info'))).toBe(false);
    });

    it('COPIES the design review beside the PR review, minus instructions/ (#1529)', () => {
        stageFinishedTree();
        write(treeState('design-review', 'dean-feature', 'design.json'), '{"title":"t"}');
        write(treeState('design-review', 'dean-feature', 'design.md'), '# t');
        write(treeState('design-review', 'dean-feature', 'review-round1-api.json'), '{}');
        write(treeState('design-review', 'dean-feature', 'instructions', 'api.instructions.md'), 'briefing');

        const report = archiver.archiveAfterPublish(finish());

        expect(report.error).toBe('');
        expect(report.copied).toContain(path.join('design-review', 'dean-feature'));
        expect(fs.readFileSync(archive('design-review', 'dean-feature', 'design.md'), 'utf8')).toBe('# t');
        expect(fs.existsSync(archive('design-review', 'dean-feature', 'review-round1-api.json'))).toBe(true);
        expect(fs.existsSync(archive('design-review', 'dean-feature', 'instructions'))).toBe(false);
        expect(fs.existsSync(treeState('design-review', 'dean-feature', 'design.json'))).toBe(true);
    });

    it('leaves merge-info/ in the tree when the caller says a merge is in flight', () => {
        stageFinishedTree();
        const request = finish();
        request.moveDirs = ['logs'];

        archiver.archiveAfterPublish(request);

        expect(fs.existsSync(treeState('merge-info', 'staged', 'dean-feature'))).toBe(true);
        expect(fs.existsSync(archive('merge-info'))).toBe(false);
    });

    it('records the branch, and audits a recover= line to the PRIMARY clone\'s branch-mutations.log', () => {
        stageFinishedTree();

        archiver.archiveAfterPublish(finish());

        const record = JSON.parse(fs.readFileSync(archive(WORKTREE_ARCHIVE_RECORD), 'utf8')) as { branch: string };
        expect(record.branch).toBe('dean/feature');
        const log = fs.readFileSync(path.join(primary, '.webpieces', 'logs', 'branch-mutations.log'), 'utf8');
        expect(log).toContain('ARCHIVE_STATE');
        expect(log).toContain(`recover=cp -R ${archive()}/. ${treeState()}`);
    });

    it('a SAME-branch second finish overwrites the review files and moves logs beside the first', () => {
        stageFinishedTree();
        archiver.archiveAfterPublish(finish());
        write(treeState('pr-review', 'dean-feature', 'summary.json'), '{"summary":"round 2"}');
        write(treeState('logs', 'build.log'), 'second build');

        const report = archiver.archiveAfterPublish(finish());

        expect(report.setAside).toBe('');
        expect(fs.readFileSync(archive('pr-review', 'dean-feature', 'summary.json'), 'utf8')).toContain('round 2');
        expect(fs.readFileSync(archive('logs', 'build.log'), 'utf8')).toBe('build output');
        const second = fs.readdirSync(archive()).filter((name: string): boolean => name.startsWith('logs-'));
        expect(second.length).toBe(1);
        expect(fs.readFileSync(archive(second[0], 'build.log'), 'utf8')).toBe('second build');
    });

    it('a DIFFERENT branch\'s earlier occupant is renamed aside to .bak-<iso>, never merged into', () => {
        write(archive(WORKTREE_ARCHIVE_RECORD), JSON.stringify({ branch: 'dean/older', worktreePath: worktree, archivedAt: 'x' }));
        write(archive('logs', 'older.log'), 'older work');
        stageFinishedTree();

        const report = archiver.archiveAfterPublish(finish());

        expect(report.setAside).toMatch(/wt-feature\.bak-\d{4}-\d{2}-\d{2}T/);
        expect(fs.readFileSync(path.join(report.setAside, 'logs', 'older.log'), 'utf8')).toBe('older work');
        expect(fs.existsSync(archive('logs', 'older.log'))).toBe(false);
        expect(fs.readFileSync(archive('logs', 'build.log'), 'utf8')).toBe('build output');
    });

    it('falls back to copy-then-delete when rename() answers EXDEV (a worktree on another volume)', () => {
        stageFinishedTree();
        vi.mocked(fs.renameSync).mockImplementationOnce((): void => {
            throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });
        });

        const report = archiver.archiveAfterPublish(finish());

        expect(report.error).toBe('');
        expect(fs.readFileSync(archive('logs', 'build.log'), 'utf8')).toBe('build output');
        expect(fs.existsSync(treeState('logs'))).toBe(false);
    });

    it('a MISSING source archives nothing and reports no error', () => {
        const report = archiver.archiveAfterPublish(finish());

        expect(report.error).toBe('');
        expect(report.archivedAnything).toBe(false);
        expect(fs.existsSync(path.join(primary, '.webpieces', 'logs', 'branch-mutations.log'))).toBe(false);
    });

    it('does NOTHING in the primary clone — its .webpieces already is the main one', () => {
        write(path.join(primary, '.webpieces', 'logs', 'build.log'), 'primary build');
        const request = new PublishedTreeArchive(primary, 'dean/feature', 'dean-feature', ['logs'], 'wp-finish-upsert-pr');

        const report = archiver.archiveAfterPublish(request);

        expect(report.archiveDir).toBe('');
        expect(fs.existsSync(path.join(primary, '.webpieces', 'logs', 'build.log'))).toBe(true);
        expect(fs.existsSync(path.join(primary, '.webpieces', 'worktrees'))).toBe(false);
    });
});

describe('WorktreeReaper — the tree\'s leftovers are archived BEFORE git worktree remove', () => {
    beforeEach(() => {
        feature.git.respondToPrefix([], (call: ProcessCallDto): GitResultDto => {
            const args = call.args.join(' ');
            gitCalls.push(args);
            if (args.startsWith('worktree list')) {
                return new GitResultDto(0, Porcelain.of([[primary, 'aaa', 'main'], [worktree, 'bbb', 'dean/feature']]), '');
            }
            if (args.startsWith('worktree remove')) {
                // What git's removal would find: by now the state dir must already be gone from the tree.
                gitCalls.push(`state-present=${String(fs.existsSync(treeState()))}`);
                return new GitResultDto(0, '', '');
            }
            if (args.startsWith('rev-parse --verify')) return new GitResultDto(1, '', '');
            if (args.startsWith('rev-parse')) return new GitResultDto(0, 'sha-tip', '');
            return new GitResultDto(0, '', '');
        });
    });

    it('moves everything left in <worktree>/.webpieces into the archive, then removes the tree', async () => {
        stageFinishedTree();
        archiver.archiveAfterPublish(finish());
        write(treeState('logs', 'after-finish.log'), 'written after the PR went up');

        const reaper = feature.container.get(WorktreeReaper);
        const result = await reaper.reapWorktrees(primary, primary, 'wp-land-pr', [
            new DeletableWorktree(worktree, 'dean/feature', 'PR #1530 merged', 1530, true, CLASSIFICATION_MERGED_PR),
        ]);

        expect(result.reaped.length).toBe(1);
        expect(gitCalls).toContain('state-present=false');
        // logs/ collided with the finish-time move, so it landed beside it.
        const names = fs.readdirSync(archive());
        const lateLogs = names.find((name: string): boolean => name.startsWith('logs-'));
        expect(lateLogs).toBeDefined();
        expect(fs.readFileSync(archive(String(lateLogs), 'after-finish.log'), 'utf8')).toBe('written after the PR went up');
        // pr-review/ is laid OVER the finish-time copy: one complete directory, diff/ included, which is
        // what `wp-recover-review --from` needs.
        expect(names.some((name: string): boolean => name.startsWith('pr-review-'))).toBe(false);
        expect(fs.readFileSync(archive('pr-review', 'dean-feature', 'summary.json'), 'utf8')).toContain('Fixes #1530');
        expect(fs.readFileSync(archive('pr-review', 'dean-feature', 'diff', 'full.diff'), 'utf8')).toBe('big diff');
        expect(fs.existsSync(worktree + '/.webpieces')).toBe(false);
    });

    it('archives a tree that never reached finish, into a fresh archive', async () => {
        write(treeState('logs', 'guard.log'), 'guard decisions');

        const reaper = feature.container.get(WorktreeReaper);
        await reaper.reapWorktrees(primary, primary, 'wp-cleanup', [
            new DeletableWorktree(worktree, 'dean/feature', 'PR #1530 merged', 1530, true, CLASSIFICATION_MERGED_PR),
        ]);

        expect(fs.readFileSync(archive('logs', 'guard.log'), 'utf8')).toBe('guard decisions');
        expect(gitCalls).toContain('state-present=false');
    });

    it('wp-land-pr\'s fallback finds the archived review dir by feature name', () => {
        stageFinishedTree();
        archiver.archiveAfterPublish(finish());

        expect(archiver.archivedReviewDirs(primary, 'dean-feature')).toEqual([archive('pr-review', 'dean-feature')]);
        expect(archiver.archivedReviewDirs(primary, 'someone-else')).toEqual([]);
    });
});
