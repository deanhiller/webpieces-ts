import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { checkoutLayout, specTempDirs } from '@webpieces/tooling-testkit';
import { StartWorkConfig, buildCommandsConfig, ExcludePaths } from '@webpieces/rules-config';
import {
    BashContext, DeleteScopedRules, FileContext, Rule, TargetTreeResolver, Violation, filterByExcludedPaths,
} from '@webpieces/hook-runtime';

import { loadKeylessBashRules } from '../load-rules';
import { WorkflowRuleRuntime } from '../../rule-runtime';
import { PolicyRuntimeRequest } from '@webpieces/rules-sdk';
import { HookPolicyRuntimeRequest } from '@webpieces/hook-runtime';
import { WORK_PHASE_GUARD } from './work-phase-guard';
import { WORK_PHASE_BASH_GUARD } from './work-phase-bash-guard';

/**
 * work-phase-guard (#1529): the DESIGN-phase lock, judged over a checkout laid out on disk without git
 * (checkoutLayout) and a work record written straight into its common `.git/config` — the same file
 * `wp-start-work` writes and the guard reads with zero processes.
 */

const ON: StartWorkConfig = buildCommandsConfig({
    'start-work': { maxDesignRounds: 1, designReviewMinFiles: 4, reviewerAgents: 1, prompts: { common: 'c', bug: 'b', feature: 'f' } },
}).startWork;
const OFF: StartWorkConfig = buildCommandsConfig({ 'start-work': { maxDesignRounds: 0 } }).startWork;


export function loadWorkPhaseRules(startWork: StartWorkConfig, mode = 'ON', unregisteredWork = 'BLOCK'): Rule[] {
    const commands = buildCommandsConfig({ 'start-work': { maxDesignRounds: 0 } });
    commands.startWork = startWork;
    return [...new WorkflowRuleRuntime().create(new HookPolicyRuntimeRequest(
        new PolicyRuntimeRequest('/repo', {
            'work-phase-guard': { mode, unregisteredWork, turnOffRuleUntilEpoch: 0, turnOffRuleWhileOnBranch: null },
        }, ['work-phase-guard'], []), commands,
    ))];
}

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
    const rule = loadWorkPhaseRules(startWork)[0];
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
    it('is inert while commands.start-work is OFF (maxDesignRounds 0)', () => {
        expect(loadWorkPhaseRules(OFF)[0].check(new FileContext('Edit', '/r/a.ts', 'a.ts', '/r', null, 0, 0, 0, 0))).toEqual([]);
        expect(loadKeylessBashRules('pnpm wp-build', OFF).map((r: Rule): string => r.name)).not.toContain(WORK_PHASE_BASH_GUARD);
        expect(loadWorkPhaseRules(ON).map((r: Rule): string => r.name)).toEqual([WORK_PHASE_GUARD]);
    });

    it('refuses a code edit in DESIGN, naming the design file and wp-review-design', () => {
        const designDir = '/x/.webpieces/design-review/dean-1529-x';
        const r = repo('dean/1529-x', 'worktree-agent-w1', record('gh-1529', 'DESIGN', designDir) + tag('dean/1529-x', 'gh-1529'));
        const [deny] = edit(loadWorkPhaseRules(ON)[0], r.primary, path.join(r.primary, 'src', 'a.ts'));
        expect(deny).toContain('is in the DESIGN phase');
        expect(deny).toContain(path.join(designDir, 'design.json'));
        expect(deny).toContain(path.join(designDir, 'spike'));
        expect(deny).toContain('pnpm wp-review-design gh 1529');
    });

    it('refuses in DESIGN_REVIEW, naming the next command and never telling the agent to wait', () => {
        const r = repo('dean/1529-x', 'worktree-agent-w1', record('gh-1529', 'DESIGN_REVIEW', '/d') + tag('dean/1529-x', 'gh-1529'));
        const [deny] = edit(loadWorkPhaseRules(ON)[0], r.primary, path.join(r.primary, 'src', 'a.ts'));
        expect(deny).toContain('pnpm wp-finish-design gh 1529');
        expect(deny).not.toMatch(/\bwait\b/i);
    });

    it('allows every edit in IMPLEMENT', () => {
        const r = repo('dean/1529-x', 'worktree-agent-w1', record('gh-1529', 'IMPLEMENT', '/d') + tag('dean/1529-x', 'gh-1529'));
        expect(edit(loadWorkPhaseRules(ON)[0], r.primary, path.join(r.primary, 'src', 'a.ts'))).toEqual([]);
    });

    it('refuses a feature branch with no record, naming wp-start-work for that branch (and --adopt)', () => {
        const r = repo('dean/by-hand', 'worktree-agent-w1', '');
        const [deny] = edit(loadWorkPhaseRules(ON)[0], r.primary, path.join(r.primary, 'src', 'a.ts'));
        expect(deny).toContain('pnpm wp-start-work <tracker> <number> --branch dean/by-hand --kind bug|feature');
        expect(deny).toContain('--adopt');
    });

    it('judges a worktree on another branch by ITS OWN phase, and a joined helper by its ticket\'s phase', () => {
        const config = record('gh-1', 'DESIGN', '/d') + tag('dean/1-design', 'gh-1')
            + record('gh-2', 'IMPLEMENT', '/e') + tag('dean/2-helper', 'gh-2');
        const r = repo('dean/1-design', 'dean/2-helper', config);
        const rule = loadWorkPhaseRules(ON)[0];
        // The session sits in the primary clone (workspaceRoot), but the file belongs to the worktree.
        expect(edit(rule, r.primary, path.join(r.worktree, 'src', 'a.ts'))).toEqual([]);
        expect(edit(rule, r.primary, path.join(r.primary, 'src', 'a.ts'))).toHaveLength(1);
    });

    it('is not its call on main, on a detached HEAD, or on a /hotfix/ branch', () => {
        const rule = loadWorkPhaseRules(ON)[0];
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
        const rules = loadWorkPhaseRules(ON);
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


// Explicit synthetic merge fixture; the independent installed probe accepts the frozen real snapshot.
function stranded(phase = 'IMPLEMENT'): Repo {
    const original = 'dean/legacy';
    const r = repo(`${original}Squash`, 'worktree-agent-w1', record('gh-1', phase, '/original/design') + tag(original, 'gh-1'));
    const dir = path.join(r.primary, '.webpieces/merge-info/staged/dean-legacy/merge-2');
    fs.mkdirSync(dir, { recursive: true });
    const fork = 'a'.repeat(40), feature = 'b'.repeat(40), main = 'c'.repeat(40);
    fs.writeFileSync(path.join(dir, 'merge-in-progress.json'), JSON.stringify({
        currentBranch: original, squashBranch: `${original}Squash`, backupBranch: `${original}PreMerge2`,
        conflictedFiles: ['src/a.ts'], forkPoint: fork, featureHead: feature, mainHead: main, validated: false,
    }));
    fs.writeFileSync(path.join(dir, 'updatemain-hashes.json'), JSON.stringify({
        hashForkPoint: fork, hashFeatureHead: feature, hashMainHead: main,
    }));
    for (const [branch, sha] of [[original, feature], [`${original}PreMerge2`, feature], [`${original}Squash`, main]]) {
        const ref = path.join(r.primary, '.git/refs/heads', branch);
        fs.mkdirSync(path.dirname(ref), { recursive: true });
        fs.writeFileSync(ref, sha + '\n');
    }
    fs.writeFileSync(path.join(r.primary, '.git/ORIG_HEAD'), main + '\n');
    fs.writeFileSync(path.join(r.primary, '.git/SQUASH_MSG'), 'Squashed commit of the following: genuine git state fixture\n');
    return r;
}

describe('client migration and existing merge recovery (#1550)', () => {
    it('allows legacy unregistered work only by explicit client policy without creating records', () => {
        const r = repo('dean/legacy', 'worktree-agent-w1', '');
        const config = path.join(r.primary, '.git/config');
        const file = path.join(r.primary, 'src/a.ts');
        expect(edit(loadWorkPhaseRules(ON, 'ON', 'ALLOW')[0], r.primary, file)).toEqual([]);
        expect(fs.readFileSync(config, 'utf8')).toBe('');
        expect(edit(loadWorkPhaseRules(ON, 'ON', 'BLOCK')[0], r.primary, file)[0]).toContain('--adopt');
    });

    it('OFF releases only the phase edit guard, leaving the record write lock ON', () => {
        const r = stranded('DESIGN');
        expect(edit(loadWorkPhaseRules(ON, 'OFF')[0], r.primary, path.join(r.primary, 'src/a.ts'))).toEqual([]);
        expect(bash('git config wpwork.gh-1.phase IMPLEMENT')).toHaveLength(1);
        expect(edit(loadWorkPhaseRules(ON)[0], r.primary, path.join(r.primary, 'src/a.ts'))[0]).toContain('DESIGN');
    });

    it.each(['IMPLEMENT', 'DESIGN', 'DESIGN_REVIEW'])('resolves an already stranded merge to the real %s record while ON', (phase) => {
        const r = stranded(phase);
        const before = fs.readFileSync(path.join(r.primary, '.git/config'), 'utf8');
        const violations = edit(loadWorkPhaseRules(ON)[0], r.primary, path.join(r.primary, 'src/a.ts'));
        expect(violations.length).toBe(phase === 'IMPLEMENT' ? 0 : 1);
        if (phase !== 'IMPLEMENT') expect(violations[0]).toContain(phase === 'DESIGN' ? 'DESIGN phase' : 'Design review');
        expect(fs.readFileSync(path.join(r.primary, '.git/config'), 'utf8')).toBe(before);
    });

    it.each([
        '.git/refs/heads/dean/legacy', '.git/refs/heads/dean/legacyPreMerge2',
        '.git/refs/heads/dean/legacySquash', '.git/ORIG_HEAD', '.git/SQUASH_MSG',
        '.webpieces/merge-info/staged/dean-legacy/merge-2/merge-in-progress.json',
        '.webpieces/merge-info/staged/dean-legacy/merge-2/updatemain-hashes.json',
    ])('rejects missing or mismatched evidence %s even during prospective rollout', (file) => {
        const r = stranded();
        fs.writeFileSync(path.join(r.primary, file), file.endsWith('SQUASH_MSG') ? '' : 'mismatch');
        const deny = edit(loadWorkPhaseRules(ON, 'ON', 'ALLOW')[0], r.primary, path.join(r.primary, 'src/a.ts'))[0];
        expect(deny).toContain('no trusted work association');
        expect(deny).toContain('Do not adopt');
    });

    it('rejects a stale marker when a later run exists and rejects suffix-only spoofing', () => {
        const r = stranded();
        fs.mkdirSync(path.join(r.primary, '.webpieces/merge-info/staged/dean-legacy/merge-3'));
        expect(edit(loadWorkPhaseRules(ON)[0], r.primary, path.join(r.primary, 'src/a.ts'))).toHaveLength(1);
        const spoof = repo('dean/legacySquash', 'worktree-agent-w1', record('gh-1', 'IMPLEMENT', '/d') + tag('dean/legacy', 'gh-1'));
        expect(edit(loadWorkPhaseRules(ON)[0], spoof.primary, path.join(spoof.primary, 'src/a.ts'))).toHaveLength(1);
    });

    it('supports packed refs without caching branch state', () => {
        const r = stranded();
        const refs = ['b'.repeat(40) + ' refs/heads/dean/legacy', 'b'.repeat(40) + ' refs/heads/dean/legacyPreMerge2', 'c'.repeat(40) + ' refs/heads/dean/legacySquash'];
        fs.rmSync(path.join(r.primary, '.git/refs'), { recursive: true });
        fs.writeFileSync(path.join(r.primary, '.git/packed-refs'), refs.join('\n') + '\n');
        expect(edit(loadWorkPhaseRules(ON)[0], r.primary, path.join(r.primary, 'src/a.ts'))).toEqual([]);
        fs.writeFileSync(path.join(r.primary, '.git/ORIG_HEAD'), 'd'.repeat(40));
        expect(edit(loadWorkPhaseRules(ON)[0], r.primary, path.join(r.primary, 'src/a.ts'))).toHaveLength(1);
    });
});
