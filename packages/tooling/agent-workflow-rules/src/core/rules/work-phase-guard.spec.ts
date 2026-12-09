import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { checkoutLayout, specTempDirs } from '@webpieces/tooling-testkit';
import { StartWorkConfig, buildCommandsConfig, ExcludePaths } from '@webpieces/rules-config';
import {
    BashContext, DeleteScopedRules, FileContext, Rule, TargetTreeResolver, Violation, filterByExcludedPaths,
} from '@webpieces/hook-runtime';

import { loadKeylessBashRules, loadKeylessFileRules } from '../load-rules';
import { WORK_PHASE_GUARD } from './work-phase-guard';
import { WORK_PHASE_BASH_GUARD } from './work-phase-bash-guard';

// The decision log is this rule's only write; it is not what this file is about.
type DecisionLogModule = typeof import('../decision-log');
vi.mock('../decision-log', async (importActual: () => Promise<DecisionLogModule>) => {
    const actual = await importActual();
    return { ...actual, logGuardDecision: (): void => undefined };
});

/**
 * work-phase-guard (#1529): the DESIGN-phase lock, judged over a checkout laid out on disk without git
 * (checkoutLayout) and a work record written straight into its common `.git/config` — the same file
 * `wp-start-work` writes and the guard reads with zero processes.
 */

const ON: StartWorkConfig = buildCommandsConfig({
    'start-work': { maxDesignRounds: 1, designReviewMinFiles: 4, reviewerAgents: 1, prompts: { common: 'c', bug: 'b', feature: 'f' } },
}).startWork;
const OFF: StartWorkConfig = buildCommandsConfig({ 'start-work': { maxDesignRounds: 0 } }).startWork;

class Repo {
    constructor(readonly primary: string, readonly worktree: string) {}
}

// A primary clone on `primaryBranch` with one linked worktree on `worktreeBranch`, and `config` as the
// common .git/config.
function repo(primaryBranch: string, worktreeBranch: string, config: string): Repo {
    const primary = fs.realpathSync(specTempDirs.make('wp-work-phase-'));
    const worktree = path.join(primary, '.claude', 'worktrees', 'agent-w1');
    checkoutLayout.primaryWithWorktree(primary, worktree, worktreeBranch);
    checkoutLayout.checkoutBranch(primary, primaryBranch);
    fs.writeFileSync(path.join(primary, '.git', 'config'), config);
    return new Repo(primary, worktree);
}

function record(ticket: string, phase: string, designDir: string): string {
    return `[wpwork "${ticket}"]\n\tphase = ${phase}\n\tkind = feature\n\tstartedAt = 2026-12-09T00:00:00Z\n\tdesignDir = ${designDir}\n`;
}

function tag(branch: string, ticket: string): string {
    return `[branch "${branch}"]\n\tremote = origin\n\twpTicket = ${ticket}\n`;
}

const message = (v: Violation): string => v.message;

function edit(rule: Rule, workspaceRoot: string, file: string, tool: 'Edit' | 'Delete' = 'Edit'): string[] {
    const ctx = new FileContext(tool, file, path.relative(workspaceRoot, file), workspaceRoot, null, 0, 0, 0, 0);
    return rule.check(ctx).map(message);
}

function bash(command: string, startWork: StartWorkConfig = ON): string[] {
    const rules = loadKeylessBashRules('pnpm wp-build', startWork).filter((r: Rule): boolean => r.name === WORK_PHASE_BASH_GUARD);
    return rules.flatMap((r: Rule): string[] => r.check(new BashContext(command, '/repo')).map(message));
}

/**
 * Every deny the DESIGN-phase lock can print, keyed `work-phase-guard.deny[<phase>]` and
 * `work-phase-bash-guard.deny` — rendered for no-turn-ending-instructions.spec.ts, which asserts none of
 * them tells an agent to end its turn.
 */
export function renderEveryWorkPhaseDeny(startWork: StartWorkConfig): Map<string, string> {
    const out = new Map<string, string>();
    const rule = loadKeylessFileRules(startWork)[0];
    const designDir = '/r/.webpieces/design-review/dean-1529-x';
    for (const phase of ['DESIGN', 'DESIGN_REVIEW', 'none']) {
        const config = phase === 'none' ? '' : record('gh-1529', phase, designDir) + tag('dean/1529-x', 'gh-1529');
        const r = repo('dean/1529-x', 'worktree-agent-w1', config);
        out.set(`${WORK_PHASE_GUARD}.deny[${phase}]`, edit(rule, r.primary, path.join(r.primary, 'src', 'a.ts')).join('\n'));
    }
    out.set(`${WORK_PHASE_BASH_GUARD}.deny`, bash('git config wpwork.gh-1529.phase IMPLEMENT', startWork).join('\n'));
    return out;
}

describe('work-phase-guard — the DESIGN-phase lock (#1529)', () => {
    it('is never constructed while commands.start-work is OFF (maxDesignRounds 0)', () => {
        expect(loadKeylessFileRules(OFF)).toEqual([]);
        expect(loadKeylessBashRules('pnpm wp-build', OFF).map((r: Rule): string => r.name)).not.toContain(WORK_PHASE_BASH_GUARD);
        expect(loadKeylessFileRules(ON).map((r: Rule): string => r.name)).toEqual([WORK_PHASE_GUARD]);
    });

    it('refuses a code edit in DESIGN, naming the design file and wp-review-design', () => {
        const designDir = '/x/.webpieces/design-review/dean-1529-x';
        const r = repo('dean/1529-x', 'worktree-agent-w1', record('gh-1529', 'DESIGN', designDir) + tag('dean/1529-x', 'gh-1529'));
        const [deny] = edit(loadKeylessFileRules(ON)[0], r.primary, path.join(r.primary, 'src', 'a.ts'));
        expect(deny).toContain('is in the DESIGN phase');
        expect(deny).toContain(path.join(designDir, 'design.json'));
        expect(deny).toContain(path.join(designDir, 'spike'));
        expect(deny).toContain('pnpm wp-review-design gh 1529');
    });

    it('refuses in DESIGN_REVIEW, naming the next command and never telling the agent to wait', () => {
        const r = repo('dean/1529-x', 'worktree-agent-w1', record('gh-1529', 'DESIGN_REVIEW', '/d') + tag('dean/1529-x', 'gh-1529'));
        const [deny] = edit(loadKeylessFileRules(ON)[0], r.primary, path.join(r.primary, 'src', 'a.ts'));
        expect(deny).toContain('pnpm wp-finish-design gh 1529');
        expect(deny).not.toMatch(/\bwait\b/i);
    });

    it('allows every edit in IMPLEMENT', () => {
        const r = repo('dean/1529-x', 'worktree-agent-w1', record('gh-1529', 'IMPLEMENT', '/d') + tag('dean/1529-x', 'gh-1529'));
        expect(edit(loadKeylessFileRules(ON)[0], r.primary, path.join(r.primary, 'src', 'a.ts'))).toEqual([]);
    });

    it('refuses a feature branch with no record, naming wp-start-work for that branch (and --adopt)', () => {
        const r = repo('dean/by-hand', 'worktree-agent-w1', '');
        const [deny] = edit(loadKeylessFileRules(ON)[0], r.primary, path.join(r.primary, 'src', 'a.ts'));
        expect(deny).toContain('pnpm wp-start-work <tracker> <number> --branch dean/by-hand --kind bug|feature');
        expect(deny).toContain('--adopt');
    });

    it('judges a worktree on another branch by ITS OWN phase, and a joined helper by its ticket\'s phase', () => {
        const config = record('gh-1', 'DESIGN', '/d') + tag('dean/1-design', 'gh-1')
            + record('gh-2', 'IMPLEMENT', '/e') + tag('dean/2-helper', 'gh-2');
        const r = repo('dean/1-design', 'dean/2-helper', config);
        const rule = loadKeylessFileRules(ON)[0];
        // The session sits in the primary clone (workspaceRoot), but the file belongs to the worktree.
        expect(edit(rule, r.primary, path.join(r.worktree, 'src', 'a.ts'))).toEqual([]);
        expect(edit(rule, r.primary, path.join(r.primary, 'src', 'a.ts'))).toHaveLength(1);
    });

    it('is not its call on main, on a detached HEAD, or on a /hotfix/ branch', () => {
        const rule = loadKeylessFileRules(ON)[0];
        const onMain = repo('main', 'worktree-agent-w1', '');
        expect(edit(rule, onMain.primary, path.join(onMain.primary, 'a.ts'))).toEqual([]);
        const hotfix = repo('prod/dean/hotfix/2026-12-09/x', 'worktree-agent-w1', '');
        expect(edit(rule, hotfix.primary, path.join(hotfix.primary, 'a.ts'))).toEqual([]);
        const detached = repo('dean/x', 'worktree-agent-w1', '');
        checkoutLayout.detach(detached.primary, 'f39d7d04aa11bb22cc33dd44ee55ff6677889900');
        expect(edit(rule, detached.primary, path.join(detached.primary, 'a.ts'))).toEqual([]);
    });

    it('judges a Codex delete, and the design file (and its spike/) under .webpieces/ is never governed', () => {
        const r = repo('dean/1529-x', 'worktree-agent-w1', record('gh-1529', 'DESIGN', '/d') + tag('dean/1529-x', 'gh-1529'));
        const rules = loadKeylessFileRules(ON);
        expect(new DeleteScopedRules().narrow('Delete', rules).map((x: Rule): string => x.name)).toEqual([WORK_PHASE_GUARD]);
        expect(edit(rules[0], r.primary, path.join(r.primary, 'src', 'a.ts'), 'Delete')).toHaveLength(1);

        const dir = path.join(r.primary, '.webpieces', 'design-review', 'dean-1529-x');
        for (const file of [path.join(dir, 'design.json'), path.join(dir, 'spike', 'try.ts')]) {
            const governed = new TargetTreeResolver().governedPath(file, r.primary);
            expect(filterByExcludedPaths(rules, governed, new ExcludePaths([]))).toEqual([]);
        }
    });
});

describe('work-phase-bash-guard — no hand-written work record (#1529)', () => {
    it.each([
        ['git config wpwork.gh-1529.phase IMPLEMENT'],
        ['git config branch.dean/x.wpTicket gh-1'],
        ['git -C /repo config wpwork.gh-1.phase IMPLEMENT'],
        ['git config --unset wpwork.gh-1.phase'],
        ['git config --remove-section wpwork.gh-1'],
        ['echo hi && git config --replace-all wpwork.gh-1.phase IMPLEMENT'],
    ])('refuses %s', (command: string) => {
        const [deny] = bash(command);
        expect(deny).toContain('pnpm wp-review-design');
    });

    it.each([
        ['git config --get wpwork.gh-1529.phase'],
        ['git config wpwork.gh-1529.phase'],
        ['git config --get-regexp wpwork'],
        ['git config user.name dean'],
        ['git commit -m "do not run git config wpwork.gh-1.phase IMPLEMENT"'],
    ])('allows %s', (command: string) => {
        expect(bash(command)).toEqual([]);
    });

    it('does not exist while commands.start-work is OFF', () => {
        expect(bash('git config wpwork.gh-1529.phase IMPLEMENT', OFF)).toEqual([]);
    });
});
