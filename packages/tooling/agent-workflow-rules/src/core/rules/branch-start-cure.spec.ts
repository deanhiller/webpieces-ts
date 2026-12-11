import { describe, expect, it } from 'vitest';
import { buildStartWorkConfig } from '@webpieces/rules-config';

import { BranchStartCure } from './branch-start-cure';
import { TreeRecovery } from './tree-recovery';
import { MergedBranchMessage } from './merged-branch-message';
import { StaleMainMessage } from './stale-main-message';
import { ReadStaleGuardRule } from './read-stale-guard';
import { MergedBranchBashGuardRule } from './merged-branch-bash-guard';
import { BranchStateGuardConfig } from '../../configs/main-sync-guard-configs';

// #1529: every runtime "start a new branch" cure switches on commands.start-work — OFF prints today's exact
// bytes, ON prints wp-start-work. The rules with a check() path have their own ON cases beside their OFF
// ones (branch-creation-guard, feature-branch-guard, stale-main-bash-guard specs); this file covers the
// shared message classes and the static fixHints.

const OFF = buildStartWorkConfig({ maxDesignRounds: 0 }, 'webpieces-reviewer');
const ON = buildStartWorkConfig({
    maxDesignRounds: 2, designReviewMinFiles: 4, reviewerAgents: 1, prompts: { common: 'c', bug: 'b', feature: 'f' },
}, 'webpieces-reviewer');
const WP = 'pnpm wp-start-work <tracker> <number> --branch';

function guardConfig(): BranchStateGuardConfig {
    const cfg = new BranchStateGuardConfig();
    cfg.mode = 'ON';
    return cfg;
}

describe('BranchStartCure', () => {
    it('OFF returns the caller\'s text byte for byte; ON returns wp-start-work, with --worktree for the worktree form', () => {
        expect(new BranchStartCure(OFF).branch('git checkout -b x origin/main', 'x')).toBe('git checkout -b x origin/main');
        expect(new BranchStartCure(OFF).worktree('git worktree add ../x -b x origin/main', '/abs', 'x')).toBe('git worktree add ../x -b x origin/main');
        expect(new BranchStartCure(ON).branch('ignored', 'dean/x')).toBe(`${WP} dean/x --kind bug|feature`);
        expect(new BranchStartCure(ON).worktree('ignored', '/abs/wt', 'dean/x')).toBe(`${WP} dean/x --kind bug|feature --worktree /abs/wt`);
    });
});

describe('the shared messages, ON vs OFF', () => {
    it('TreeRecovery.freshStartSteps', () => {
        const off = new TreeRecovery('/repo').freshStartSteps('unknown', new BranchStartCure(OFF)).join('\n');
        expect(off).toContain("cd '/repo' && git checkout -b <new-feature-branch> origin/main");
        expect(off).toContain("cd '/repo' && git worktree add ../<feature-dir> -b <new-feature-branch> origin/main");
        const on = new TreeRecovery('/repo').freshStartSteps('unknown', new BranchStartCure(ON)).join('\n');
        expect(on).toContain(`cd '/repo' && ${WP} <new-feature-branch> --kind bug|feature`);
        expect(on).toContain(`${WP} <new-feature-branch> --kind bug|feature --worktree <absolute-dir>`);
        expect(on).not.toMatch(/checkout -b|worktree add/);
    });

    it('MergedBranchMessage (row 8, shared by the Write, Read and Bash halves)', () => {
        const on = new MergedBranchMessage('/repo', new BranchStartCure(ON)).forEdits('dean/old', '12', 'branch', '/repo');
        expect(on).toContain(`${WP} <new-feature-branch> --kind bug|feature`);
        expect(on).not.toContain('git checkout -b');
        const off = new MergedBranchMessage('/repo', new BranchStartCure(OFF)).forEdits('dean/old', '12', 'branch', '/repo');
        expect(off).toContain("cd '/repo' && git checkout -b <new-feature-branch> origin/main");
    });

    it('StaleMainMessage (row 6, the Read half)', () => {
        const on = new StaleMainMessage('/repo', new BranchStartCure(ON)).forReads('9');
        expect(on).toContain(`  2. cd '/repo' && ${WP} <new-branch> --kind bug|feature`);
        const off = new StaleMainMessage('/repo', new BranchStartCure(OFF)).forReads('9');
        expect(off).toContain("  2. cd '/repo' && git checkout -b <new-branch> origin/main");
    });
});

describe('the static fixHints, ON vs OFF', () => {
    it('read-stale-guard', () => {
        const off = new ReadStaleGuardRule(guardConfig(), OFF).fixHint.fixOptions[0].text;
        expect(off).toBe('On main, beyond branch-state-guard.maxCommitsBehind → pnpm wp-sync-main (CLEAN TREE ONLY), or git checkout -b <new-branch> origin/main which works with UNCOMMITTED CHANGES and brings them along. On an already-merged branch → git fetch origin main && git checkout -b <new-branch> origin/main, which likewise carries your edits. Then retry the read.');
        const on = new ReadStaleGuardRule(guardConfig(), ON).fixHint;
        expect(on.fixOptions[0].text).toContain(`${WP} <new-branch> --kind bug|feature which works with UNCOMMITTED CHANGES`);
        expect(on.fixOptions[1].text).toContain('If wp-start-work refuses');
    });

    it('merged-branch-bash-guard', () => {
        const off = new MergedBranchBashGuardRule(guardConfig(), OFF).fixHint.fixOptions[0].text;
        expect(off).toBe('git fetch origin main && git checkout -b <new-branch> origin/main (in a worktree: git worktree add ../<dir> -b <new> origin/main). Then re-run your command.');
        const on = new MergedBranchBashGuardRule(guardConfig(), ON).fixHint.fixOptions[0].text;
        expect(on).toBe(`${WP} <new-branch> --kind bug|feature (in a worktree: ${WP} <new> --kind bug|feature --worktree <absolute-dir>). Then re-run your command.`);
    });
});
