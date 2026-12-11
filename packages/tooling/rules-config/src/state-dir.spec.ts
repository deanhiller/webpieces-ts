import { checkoutLayout, specTempDirs } from '@webpieces/tooling-testkit';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

import { DotWebpieces, WORKTREE_STATE_DIR } from '@webpieces/tooling-common';
import { MergedBranchesService } from '@webpieces/repo-workflow-core';
import { MainSyncLockService, MainSyncStatusService } from '@webpieces/repo-workflow-core';
import { BranchMutationLog, BranchMutationEvent } from '@webpieces/repo-workflow-core';
import { RepoRootFinder } from './repo-root';
import { findConfigFile } from './config-file';


function writeFile(root: string, relPath: string, content: string): void {
    const full = path.join(root, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
}

/**
 * Linked worktrees laid out on disk EXACTLY as git lays them out (checkoutLayout, #1381). The question
 * this resolver answers ("am I in a linked worktree, and where is the primary clone?") is answered from
 * those files — GitCheckout reads them and starts no process — so the layout IS the real input. That
 * the installed git writes this layout is proven once, against real git, by git-checkout.spec.ts and
 * worktree-identity.spec.ts.
 */
// Shared mutable fixture for the describes below. A fresh DotWebpieces per test on purpose: the
// resolver caches git's answer per start dir for the life of the process, which is right in production
// and wrong across throwaway repos inside one test file.
let tmp: string;
let primary: string;
let worktree: string;
let dot: DotWebpieces;

function makeRepoWithWorktree(prefix: string, worktreeDirName: string): void {
    // realpathSync: macOS os.tmpdir() is a symlink; the resolver returns the real path, so paths must be
    // compared against the resolved form.
    tmp = specTempDirs.makeReal(prefix);
    primary = path.join(tmp, 'primary');
    worktree = path.join(tmp, worktreeDirName);
    fs.mkdirSync(primary, { recursive: true });

    checkoutLayout.primaryWithWorktree(primary, worktree, 'feature');
    writeFile(primary, 'webpieces.config.json', '{}\n');
    writeFile(primary, '.gitignore', '.webpieces/\n');

    dot = new DotWebpieces();
}

function cleanupRepo(): void {
    fs.rmSync(tmp, { recursive: true, force: true });
}

describe('DotWebpieces.tree()/shared() over a real linked worktree', () => {
    beforeEach(() => { makeRepoWithWorktree('dotwp-', 'wt-feature'); });
    afterEach(cleanupRepo);

    /**
     * Issue #1530: while a tree is alive, ALL of its state is in its own `.webpieces` — inside the only
     * directory a worktree-isolated agent may write and read. The primary's `worktrees/<name>/` is an
     * ARCHIVE that WorktreeStateArchiver fills, never a live scope.
     */
    it('tree() in a LINKED worktree resolves INSIDE the worktree, never under the primary clone', () => {
        expect(dot.gitDirs(worktree)?.isLinkedWorktree).toBe(true);
        expect(dot.worktreeName(worktree)).toBe('wt-feature');
        expect(dot.tree(worktree)).toBe(path.join(worktree, '.webpieces'));
        expect(dot.tree(worktree).startsWith(dot.shared(worktree))).toBe(false);
    });

    it('tree() in the PRIMARY clone is <primary>/.webpieces — the same dir as shared()', () => {
        expect(dot.gitDirs(primary)?.isLinkedWorktree).toBe(false);
        expect(dot.worktreeName(primary)).toBe('');
        expect(dot.tree(primary)).toBe(path.join(primary, '.webpieces'));
        expect(dot.tree(primary)).toBe(dot.shared(primary));
    });

    it('shared() is the SAME path from the worktree and from the primary clone', () => {
        const expected = path.join(primary, '.webpieces');
        expect(dot.shared(worktree)).toBe(expected);
        expect(dot.shared(primary)).toBe(expected);
        expect(dot.shared(worktree).includes(WORKTREE_STATE_DIR)).toBe(false);
    });

    it('treeFile() joins beneath it', () => {
        expect(dot.treeFile(worktree, 'pr-review', 'feature'))
            .toBe(path.join(worktree, '.webpieces', 'pr-review', 'feature'));
    });
});

describe('DotWebpieces resolution edge cases', () => {
    beforeEach(() => { makeRepoWithWorktree('dotwp-edge-', 'wt-feature'); });
    afterEach(cleanupRepo);

    it('resolves from a SUBDIRECTORY to the worktree ROOT (the hook is often run from one)', () => {
        const subdir = path.join(worktree, 'packages', 'deep');
        fs.mkdirSync(subdir, { recursive: true });
        expect(dot.shared(subdir)).toBe(path.join(primary, '.webpieces'));
        expect(dot.tree(subdir)).toBe(path.join(worktree, '.webpieces'));
    });

    it('two worktrees get DISJOINT tree() dirs and the SAME shared() dir', () => {
        const second = path.join(tmp, 'wt-other');
        checkoutLayout.linkedWorktree(primary, second, 'other');
        expect(dot.tree(worktree)).not.toBe(dot.tree(second));
        expect(dot.shared(worktree)).toBe(dot.shared(second));
    });

    it('falls back to <dir>/.webpieces when the directory is not a git repo at all', () => {
        const notARepo = path.join(tmp, 'loose');
        fs.mkdirSync(notARepo);
        expect(dot.shared(notARepo)).toBe(path.join(notARepo, '.webpieces'));
        expect(dot.tree(notARepo)).toBe(path.join(notARepo, '.webpieces'));
    });

    it('creating state through tree() never creates the primary clone worktrees/ archive', () => {
        fs.mkdirSync(dot.treeFile(worktree, 'logs'), { recursive: true });
        expect(fs.existsSync(path.join(primary, '.webpieces', WORKTREE_STATE_DIR))).toBe(false);
    });
});

describe('the config boundary', () => {
    beforeEach(() => { makeRepoWithWorktree('dotwp-config-', 'wt-feature'); });
    afterEach(cleanupRepo);

    /**
     * THE BOUNDARY. `webpieces.config.json` is TRACKED and therefore part of the BRANCH — a branch may
     * change its own rules. Only the gitignored `.webpieces/` STATE relocates. If this test ever fails,
     * a worktree has stopped being able to carry its own config and the change is wrong.
     */
    it('webpieces.config.json STILL resolves per-worktree — only .webpieces/ state moved', () => {
        writeFile(worktree, 'webpieces.config.json', '{"branchOwn": true}\n');
        expect(findConfigFile(worktree)).toBe(path.join(worktree, 'webpieces.config.json'));
        expect(new RepoRootFinder().resolveRepoRoot(worktree)).toBe(worktree);
        expect(JSON.parse(fs.readFileSync(path.join(worktree, 'webpieces.config.json'), 'utf8')))
            .toEqual({ branchOwn: true });
    });
});

/** The scope ASSIGNMENT — which files are repo-wide and which are the worktree's own. */
describe('scope assignment from inside a linked worktree', () => {
    beforeEach(() => {
        makeRepoWithWorktree('dotwp-scope-', 'wt-a');
    });

    afterEach(cleanupRepo);

    it('merged-branches.json is SHARED — the same file from the worktree and the primary clone', () => {
        const service = new MergedBranchesService(undefined, new DotWebpieces());
        const expected = path.join(primary, '.webpieces', 'merged-branches.json');
        expect(service.mergedBranchesPath(worktree)).toBe(expected);
        expect(service.mergedBranchesPath(primary)).toBe(expected);
    });

    it('main-sync status AND lock are SHARED — one refresher per repo, not per worktree', () => {
        const service = new MainSyncStatusService(new DotWebpieces());
        const locks = new MainSyncLockService(new DotWebpieces());
        expect(service.mainSyncStatusPath(worktree))
            .toBe(path.join(primary, '.webpieces', 'main-sync-status.json'));
        expect(locks.mainSyncLockPath(worktree))
            .toBe(path.join(primary, '.webpieces', 'main-sync.lock.json'));
        expect(locks.mainSyncLockPath(worktree)).toBe(locks.mainSyncLockPath(primary));
    });

    it('branch-mutations.log is per TREE — one writer per worktree, in the worktree while it lives', () => {
        const log = new BranchMutationLog(new DotWebpieces());
        const logPath = log.branchMutationLogPath(worktree);
        expect(logPath).toBe(path.join(worktree, '.webpieces', 'logs', 'branch-mutations.log'));
        expect(logPath).not.toBe(log.branchMutationLogPath(primary));

        const event = new BranchMutationEvent('wp-cleanup', 'REAP');
        event.fromBranch = 'feature';
        event.sha = 'abc1234';
        log.logBranchMutation(worktree, event);
        // WorktreeStateArchiver carries it into the primary before a reap removes the tree (#1530).
        expect(fs.readFileSync(logPath, 'utf8')).toContain('recover=git branch feature abc1234');
    });
});
