import { describe, it, expect, beforeEach, vi } from 'vitest';

import { MainSyncStatus } from '@webpieces/repo-workflow-core';
import { BranchStateGuardConfig } from "../../configs/main-sync-guard-configs";

import type { FileContext } from '@webpieces/hook-runtime';

type RulesConfigModule = typeof import('@webpieces/repo-workflow-core');

// Mutable state the mocks read. vi.hoisted so the vi.mock factories can close over it.
const state = vi.hoisted(() => ({ branch: 'dean/x', status: null as MainSyncStatus | null }));

vi.mock('child_process', () => ({
    execSync: (): string => `${state.branch}\n`,
    // `/tmp/x` is a fictional root, so the honest git answer for it is "not a repo" — a non-zero exit,
    // which is exactly how DotWebpieces.revParse spells that. Mocked because the guard now asks git
    // WHICH TREE owns the target path (issue #851); a mock without it fails at the first call, which is
    // the mock telling the truth about a real new dependency rather than a gap to paper over.
    spawnSync: (): { status: number; stdout: string } => ({ status: 1, stdout: '' }),
}));

// The branch comes from the ONE shared resolver (#1355), not from a spawned `git rev-parse`; it answers
// what this suite dictates.
vi.mock('@webpieces/tooling-common', async (importOriginal: () => Promise<typeof import('@webpieces/tooling-common')>) => {
    const actual = await importOriginal();
    class DictatedCheckout extends actual.GitCheckout {
        override branch(): string | null {
            return state.branch;
        }
    }
    return { ...actual, gitCheckout: new DictatedCheckout() };
});

vi.mock('@webpieces/repo-workflow-core', async (importActual: () => Promise<RulesConfigModule>) => {
    const actual = await importActual();
    return {
        ...actual,
        readMainSyncStatus: (): MainSyncStatus | null => state.status,
    };
});

// Spawning the detached refresher must never run in tests.
vi.mock('../main-sync-refresh', () => ({ triggerMainSyncRefresh: (): void => undefined }));

import { FeatureBranchGuardRule } from './feature-branch-guard';
import { buildStartWorkConfig } from '@webpieces/rules-config';
const START_WORK_OFF = buildStartWorkConfig({ maxDesignRounds: 0 }, 'webpieces-reviewer');
const START_WORK_ON = buildStartWorkConfig({
    maxDesignRounds: 1, designReviewMinFiles: 4, reviewerAgents: 1, prompts: { common: 'c', bug: 'b', feature: 'f' },
}, 'webpieces-reviewer');

// `filePath` is REQUIRED here now, not decoration: the guard resolves WHICH TREE it is judging from the
// target path (issue #851), so a context without one is a context the guard cannot classify. `/tmp/x`
// does not exist and is not a git repo, so TargetTreeResolver falls back to the governed root — the
// same tree these cases always judged, which is why every assertion below is unchanged. The worktree
// case, where the two roots genuinely differ, needs real git and lives in target-tree.spec.ts.
function ctx(relativePath: string = 'src/a.ts'): FileContext {
    return {
        relativePath,
        filePath: `/tmp/x/${relativePath}`,
        workspaceRoot: '/tmp/x',
        options: {},
    } as FileContext;
}

function rule(): FeatureBranchGuardRule {
    const cfg = new BranchStateGuardConfig();
    cfg.mode = 'ON';
    return new FeatureBranchGuardRule(cfg, START_WORK_OFF);
}

function status(over: Partial<MainSyncStatus>): MainSyncStatus {
    const base = new MainSyncStatus('dean/x', false, '', true, 'fork', 'main', 'head', false, [], 'ts');
    return Object.assign(base, over);
}

describe('feature-branch-guard', () => {
    beforeEach(() => {
        state.branch = 'dean/x';
        state.status = null;
    });

    it('allows files outside the workspace', () => {
        expect(rule().check(ctx('../outside.ts')).length).toBe(0);
    });

    /*
     * Row 5's Write half. The text carries the same three points as the Bash half's deny, told for
     * THIS surface: the WRITE is what was blocked (reading to plan is not), the feature branch is the
     * unit of work, and a `main` that is behind makes the reads wrong too — so the pull is not an
     * extra step. The old flat "You should not be working on main." said none of that.
     */
    it('blocks on main (synchronous, no cache needed) and explains which half is blocked', () => {
        state.branch = 'main';
        const violations = rule().check(ctx());
        expect(violations.length).toBe(1);
        const message = violations[0].message;
        expect(message).toContain('this is a WRITE on main');
        expect(message).toContain('Reading main to PLAN is fine');
        expect(message).toContain('the feature branch is the unit of work');
        expect(message).toContain('BEHIND origin/main');
        expect(message).not.toContain('You should not be working on main.');
        // ONE cure across all three halves of row 5, and it is the DIRTY-SAFE one — this guard fires
        // on a WRITE, so uncommitted work is the likely state and `git pull` is not a fast-forward
        // there. `checkout -b` carries the work onto the new branch instead.
        expect(message).toContain('git fetch origin main && git checkout -b <new-branch> origin/main');
        expect(message).not.toContain('Do a `git pull origin main`');
    });

    it('commands.start-work ON: the on-main cure is wp-start-work, and no raw checkout -b is printed (#1529)', () => {
        state.branch = 'main';
        const cfg = new BranchStateGuardConfig();
        cfg.mode = 'ON';
        const message = new FeatureBranchGuardRule(cfg, START_WORK_ON).check(ctx())[0].message;
        expect(message).toContain('pnpm wp-start-work <tracker> <number> --branch <new-branch> --kind bug|feature');
        expect(message).not.toContain('git checkout -b');
    });

    it('allows when no cache exists yet (fail-open)', () => {
        state.status = null;
        expect(rule().check(ctx()).length).toBe(0);
    });

    it('allows when on a healthy, in-sync feature branch', () => {
        state.status = status({ hasForkPoint: true, conflict: false, branchAlreadyMerged: false });
        expect(rule().check(ctx()).length).toBe(0);
    });

    it('blocks when the branch was already merged (start fresh)', () => {
        state.status = status({ branchAlreadyMerged: true, mergedPr: '207' });
        const violations = rule().check(ctx());
        expect(violations.length).toBe(1);
        expect(violations[0].message).toContain('already merged');
        expect(violations[0].message).toContain('#207');
    });

    it('blocks with squash-recovery steps when there is no fork point', () => {
        state.status = status({ hasForkPoint: false, forkPoint: null });
        const violations = rule().check(ctx());
        expect(violations.length).toBe(1);
        expect(violations[0].message).toContain('No fork point');
        expect(violations[0].message).toContain('dean/x-v2');
    });

    it('fails open when the cache is for a DIFFERENT branch (stale cross-branch)', () => {
        // Cache was written for another branch (e.g. just switched branches); even though it says
        // merged+conflict, the guard must NOT block this branch on another branch's signals.
        state.branch = 'dean/current';
        state.status = status({ branch: 'dean/other', branchAlreadyMerged: true, mergedPr: '1', conflict: true, conflictFiles: ['x'] });
        expect(rule().check(ctx()).length).toBe(0);
    });

    it('already-merged takes priority over conflict', () => {
        state.status = status({ branchAlreadyMerged: true, mergedPr: '9', conflict: true, conflictFiles: ['x'] });
        const violations = rule().check(ctx());
        expect(violations[0].message).toContain('already merged');
    });
});

// Conflict-block steering (Bug #3): mid-work conflicts recommend the update-only flow, but if a PR is
// already open (cached openPr) the block steers ONLY to the PR flow — the update-only flow would just
// fail-fast, so recommending it would waste the AI's tokens.
describe('feature-branch-guard conflict steering', () => {
    beforeEach(() => {
        state.branch = 'dean/x';
        state.status = null;
    });

    it('with NO open PR, steers to the UPDATE-ONLY flow and lists the conflicting files', () => {
        state.status = status({ conflict: true, conflictFiles: ['src/a.ts', 'src/b.ts'] });
        const violations = rule().check(ctx());
        expect(violations.length).toBe(1);
        expect(violations[0].message).toContain('src/a.ts');
        expect(violations[0].message).toContain('wp-start-update');
        expect(violations[0].message).toContain('wp-finish-update');
        expect(violations[0].message).toContain('wp-start-upsert-pr');
    });

    it('with an open PR, steers ONLY to the PR flow (no wasted update-only steps)', () => {
        state.status = status({ conflict: true, conflictFiles: ['src/a.ts'], openPr: '303' });
        const violations = rule().check(ctx());
        expect(violations.length).toBe(1);
        expect(violations[0].message).toContain('#303');
        expect(violations[0].message).toContain('wp-start-upsert-pr');
        expect(violations[0].message).toContain('wp-finish-upsert-pr');
        // Must NOT tell the AI to RUN the update-only flow — it would just fail-fast. (The prose may
        // still name `wp-start-update` to explain that it refuses when a PR is open; what must never
        // appear is the runnable `pnpm` form, which reads as an instruction.)
        expect(violations[0].message).not.toContain('pnpm wp-start-update');
    });
});
