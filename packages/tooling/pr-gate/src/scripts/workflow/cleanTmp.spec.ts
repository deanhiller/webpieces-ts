import { checkoutLayout, specTempDirs } from '@webpieces/tooling-testkit';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { AgedTreeSweeper, RepoRootFinder, TmpScratchSweeper } from '@webpieces/rules-config';
import { WEBPIECES_TMP_DIR } from '@webpieces/tooling-common';
import { CleanTmp } from './cleanTmp';

// Pin the repo root to our temp dir so cleanTmp() sweeps a tree we fully control.
class FixedRepoRootFinder extends RepoRootFinder {
    constructor(private readonly root: string) {
        super();
    }
    override resolveRepoRoot(): string {
        return this.root;
    }
}

const DAY_MS = 24 * 60 * 60 * 1000;

let repoRoot = '';
let tmpBase = '';

// Create a file and force its mtime to `ageDays` in the past (0 => fresh).
const writeAged = (relPath: string, ageDays: number): string => {
    const full = path.join(tmpBase, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, 'x');
    const when = new Date(Date.now() - ageDays * DAY_MS);
    fs.utimesSync(full, when, when);
    return full;
};

const run = async (): Promise<void> => {
    await new CleanTmp(new FixedRepoRootFinder(repoRoot), new AgedTreeSweeper(), new TmpScratchSweeper()).cleanTmp();
};

beforeEach((): void => {
    repoRoot = specTempDirs.make('wp-cleantmp-');
    tmpBase = path.join(repoRoot, WEBPIECES_TMP_DIR);
    fs.mkdirSync(tmpBase, { recursive: true });
});

afterEach((): void => {
    fs.rmSync(repoRoot, { recursive: true, force: true });
});

describe('CleanTmp.cleanTmp — 30-day whole-tree GC', () => {
    it('is a no-op when .webpieces does not exist', async (): Promise<void> => {
        fs.rmSync(tmpBase, { recursive: true, force: true });
        await expect(run()).resolves.toBeUndefined();
    });

    it('deletes a file older than 30 days anywhere in the tree', async (): Promise<void> => {
        const old = writeAged('merge-info/oldFeature/context.md', 45);
        await run();
        expect(fs.existsSync(old)).toBe(false);
    });

    it('keeps a file younger than 30 days', async (): Promise<void> => {
        const fresh = writeAged('pr-review/liveFeature/summary.json', 5);
        await run();
        expect(fs.existsSync(fresh)).toBe(true);
    });

    it('reaps only the aged file inside a dir with mixed ages, keeping the fresh one', async (): Promise<void> => {
        const old = writeAged('hooks/2026-01-01/guard.log', 60);
        const fresh = writeAged('hooks/2026-01-01/today.log', 1);
        await run();
        expect(fs.existsSync(old)).toBe(false);
        expect(fs.existsSync(fresh)).toBe(true);
    });

    it('prunes a directory left empty after its stale files are reaped', async (): Promise<void> => {
        writeAged('merge-info/deadFeature/merge-1/a.md', 40);
        writeAged('merge-info/deadFeature/merge-1/b.md', 40);
        await run();
        // Whole subtree collapses back up to (but not including) the permanent home.
        expect(fs.existsSync(path.join(tmpBase, 'merge-info', 'deadFeature'))).toBe(false);
    });

    it('prunes an already-empty directory', async (): Promise<void> => {
        const empty = path.join(tmpBase, 'stray-empty');
        fs.mkdirSync(empty);
        await run();
        expect(fs.existsSync(empty)).toBe(false);
    });

    it('never removes the .webpieces root itself, even when it ends up empty', async (): Promise<void> => {
        writeAged('only-old-file.txt', 99);
        await run();
        expect(fs.existsSync(tmpBase)).toBe(true);
        expect(fs.readdirSync(tmpBase)).toHaveLength(0);
    });

    it('keeps a non-empty home while pruning its stale child (mtime of the home is irrelevant)', async (): Promise<void> => {
        writeAged('instruct-ai/webpieces.git-workflow.md', 2); // fresh, keeps instruct-ai/ alive
        writeAged('instruct-ai/stale/old-note.md', 50); // stale child of a live home
        await run();
        expect(fs.existsSync(path.join(tmpBase, 'instruct-ai', 'webpieces.git-workflow.md'))).toBe(true);
        expect(fs.existsSync(path.join(tmpBase, 'instruct-ai', 'stale'))).toBe(false);
    });

    /**
     * The sweep has exactly ONE root, and this is the test that says so by name.
     *
     * `CleanTmp` used to sweep a second, machine-global root as well — `~/.webpieces/prs/...`, the
     * gated merge-body store — because nothing else would ever reap it (`rm -rf <clone>` left it
     * behind). That store is deleted: the merge body is the PR's own description now, held by GitHub.
     * So webpieces writes state in exactly one place, and a re-introduced second root would make this
     * assertion fail rather than quietly resurrect a machine-global directory.
     */
    it('sweeps ONLY {repo}/.webpieces — nothing outside the repo', async (): Promise<void> => {
        const outside = specTempDirs.make('wp-cleantmp-outside-');
        const stale = path.join(outside, 'prs', 'github.com', 'acme', 'widgets', '41', 'merge-commit-body.md');
        fs.mkdirSync(path.dirname(stale), { recursive: true });
        fs.writeFileSync(stale, 'x');
        const when = new Date(Date.now() - 99 * DAY_MS);
        fs.utimesSync(stale, when, when);

        await run();

        expect(fs.existsSync(stale)).toBe(true);
        fs.rmSync(outside, { recursive: true, force: true });
    });

    it('is a no-op when the repo has no .webpieces, with no second root to fall back to', async (): Promise<void> => {
        fs.rmSync(tmpBase, { recursive: true, force: true });
        await expect(run()).resolves.toBeUndefined();
    });
});

// Create a file at an absolute path and force its mtime `ageDays` into the past.
const ageAt = (full: string, ageDays: number): string => {
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, 'x');
    const when = new Date(Date.now() - ageDays * DAY_MS);
    fs.utimesSync(full, when, when);
    return full;
};

/**
 * A linked worktree's state lives in `<worktree>/.webpieces` and is ARCHIVED into
 * `<primary>/.webpieces/worktrees/<name>/` (issue #1530). The sweep must cover that archive from any
 * tree the flow runs in, and must never reach into a DIFFERENT live worktree's own state dir.
 */
describe('CleanTmp.cleanTmp — the worktree archive', () => {
    it('from a linked worktree: reaps aged archived and own state, leaves a sibling live worktree alone', async (): Promise<void> => {
        const base = specTempDirs.makeReal('wp-cleantmp-wt-');
        const primary = path.join(base, 'primary');
        const mine = path.join(base, 'wt-mine');
        const sibling = path.join(base, 'wt-sibling');
        checkoutLayout.primaryWithWorktree(primary, mine, 'dean/mine');
        checkoutLayout.linkedWorktree(primary, sibling, 'dean/sibling');

        const archived = ageAt(path.join(primary, WEBPIECES_TMP_DIR, 'worktrees', 'wt-dead', 'logs', 'build.log'), 45);
        const freshArchived = ageAt(path.join(primary, WEBPIECES_TMP_DIR, 'worktrees', 'wt-dead', 'pr-review', 'x', 'summary.json'), 3);
        const ownStale = ageAt(path.join(mine, WEBPIECES_TMP_DIR, 'logs', 'old.log'), 45);
        const siblingStale = ageAt(path.join(sibling, WEBPIECES_TMP_DIR, 'logs', 'old.log'), 45);
        const primaryOwn = ageAt(path.join(primary, WEBPIECES_TMP_DIR, 'logs', 'primary.log'), 45);

        await new CleanTmp(new FixedRepoRootFinder(mine), new AgedTreeSweeper(), new TmpScratchSweeper()).cleanTmp();

        expect(fs.existsSync(archived)).toBe(false);
        expect(fs.existsSync(freshArchived)).toBe(true);
        expect(fs.existsSync(ownStale)).toBe(false);
        // Another live tree's state is its own until it is archived; the primary's own logs are swept
        // by a flow run there, not by one run here.
        expect(fs.existsSync(siblingStale)).toBe(true);
        expect(fs.existsSync(primaryOwn)).toBe(true);
        fs.rmSync(base, { recursive: true, force: true });
    });

    it('from the primary clone: sweeps the archive ONCE, as part of tree()', async (): Promise<void> => {
        const base = specTempDirs.makeReal('wp-cleantmp-primary-');
        const primary = path.join(base, 'primary');
        checkoutLayout.primary(primary, 'main');
        const archived = ageAt(path.join(primary, WEBPIECES_TMP_DIR, 'worktrees', 'wt-dead', 'logs', 'build.log'), 45);
        const printed: string[] = [];
        const original = process.stdout.write;
        process.stdout.write = ((chunk: string): boolean => { printed.push(String(chunk)); return true; }) as typeof process.stdout.write;
        try {
            await new CleanTmp(new FixedRepoRootFinder(primary), new AgedTreeSweeper(), new TmpScratchSweeper()).cleanTmp();
        } finally {
            process.stdout.write = original;
        }
        expect(fs.existsSync(archived)).toBe(false);
        expect(printed.filter((line: string): boolean => line.startsWith('Location: ')).length).toBe(1);
        fs.rmSync(base, { recursive: true, force: true });
    });
});
