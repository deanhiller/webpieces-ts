import { specTempDirs, checkoutLayout } from '@webpieces/tooling-testkit';
import { describe, it, expect, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

import { GitCheckout } from '@webpieces/tooling-common';
import { AgentHookEvent, FileOperation, NormalizedToolInput } from '@webpieces/hook-runtime';
import { CodexSubagentSharedTreeGuard, OWNER_NORMALIZATION_ISSUE, StartWorkConfigSource } from './codex-subagent-guard';
import { WorktreeLocator } from '@webpieces/hook-runtime';
import { StartWorkConfig, buildStartWorkConfig } from '@webpieces/rules-config';

/**
 * codex-subagent-no-write-in-shared-tree DIAGNOSES the target's real checkout (issue #1521).
 *
 * Every checkout here is laid out on disk the way git lays it out (CheckoutLayout) — no git process is
 * started. The layout is the coordinator's primary clone with:
 *   primary/.claude/worktrees/task-a   a REGISTERED nested worktree
 *   primary/.claude/worktrees/fake     a plain directory that only looks like one
 *   primary/.claude/worktrees/forged   a `.git` pointer at a record that names somebody else
 *   <tmp>/sibling                      a REGISTERED worktree beside the primary
 *   <tmp>/link → primary               a symlink to the primary
 */
let tmp = '';
let primary = '';
let nested = '';
let sibling = '';
let link = '';

const guard = new CodexSubagentSharedTreeGuard(new WorktreeLocator(new GitCheckout()), new StartWorkConfigSource());

function patch(aiType: 'claude-code' | 'codex', agentId: string, ...filePaths: string[]): AgentHookEvent {
    const files = filePaths.map((p: string): FileOperation => new FileOperation('Write', new NormalizedToolInput(p, [])));
    return new AgentHookEvent(aiType, 'File', aiType === 'codex' ? 'apply_patch' : 'Write', primary, 's1', agentId, 'default', files, null, []);
}

function deny(...filePaths: string[]): string {
    const blocked = guard.check(patch('codex', 'agent-1', ...filePaths), primary);
    expect(blocked).not.toBeNull();
    return blocked!.report;
}

beforeAll(() => {
    tmp = specTempDirs.makeReal('wp-codex-tree-');
    primary = path.join(tmp, 'primary');
    nested = path.join(primary, '.claude', 'worktrees', 'task-a');
    sibling = path.join(tmp, 'sibling');
    link = path.join(tmp, 'link');
    checkoutLayout.primaryWithWorktree(primary, nested, 'dean/task-a');
    checkoutLayout.linkedWorktree(primary, sibling, 'dean/sibling');
    fs.mkdirSync(path.join(primary, 'src'), { recursive: true });
    fs.mkdirSync(path.join(nested, 'src'), { recursive: true });
    fs.mkdirSync(path.join(primary, '.claude', 'worktrees', 'fake', 'src'), { recursive: true });
    // A `.git` FILE pointing at a real record — but the record's back-pointer names `sibling`, not it.
    const forged = path.join(primary, '.claude', 'worktrees', 'forged');
    fs.mkdirSync(forged, { recursive: true });
    fs.writeFileSync(path.join(forged, '.git'), `gitdir: ${path.join(primary, '.git', 'worktrees', 'sibling')}\n`);
    fs.symlinkSync(primary, link);
});

describe('what the guard denies, and what it leaves alone', () => {
    it('DENIES a patch into the coordinator\'s own checkout, diagnosed as the same checkout', () => {
        const report = deny(path.join(primary, 'src', 'a.ts'));
        expect(report).toContain(`coordinator root:     ${primary}`);
        expect(report).toContain(`target worktree root: ${primary}`);
        expect(report).toContain('same checkout:        yes');
    });

    it('DENIES a patch into a registered NESTED worktree, naming that worktree and launching a session in it', () => {
        const report = deny(path.join(nested, 'src', 'new-file.ts'));
        expect(report).toContain(`target worktree root: ${nested}`);
        expect(report).toContain('same checkout:        no');
        expect(report).toContain(`Your worktree ${nested} exists, but this patch is evaluated in the coordinator's session`);
        expect(report).toContain(`codex exec --cd ${nested} --approve-for-me`);
        expect(report).toContain('git rev-parse --show-toplevel');
        expect(report).not.toContain('git worktree add');
    });

    it('leaves a registered SIBLING worktree alone — it is outside the coordinator root', () => {
        expect(guard.check(patch('codex', 'agent-1', path.join(sibling, 'src', 'a.ts')), primary)).toBeNull();
    });

    it('grants NOTHING to a lookalike `.claude/worktrees/x` directory that git never registered', () => {
        const report = deny(path.join(primary, '.claude', 'worktrees', 'fake', 'src', 'a.ts'));
        expect(report).toContain('same checkout:        yes');
        expect(report).toContain('git worktree add');
        expect(report).not.toContain('Your worktree');
    });

    it('grants NOTHING to a `.git` pointer whose registry record names a different worktree', () => {
        const report = deny(path.join(primary, '.claude', 'worktrees', 'forged', 'a.ts'));
        expect(report).toContain('same checkout:        yes');
        expect(report).not.toContain('Your worktree');
    });

    it('canonicalizes through symlinks: a path via a link to the primary is the primary', () => {
        const report = deny(path.join(link, 'src', 'a.ts'));
        expect(report).toContain('src/a.ts');
        expect(report).toContain('same checkout:        yes');
    });

    it('treats a mixed patch (worktree + primary file) as a shared-checkout write', () => {
        const report = deny(path.join(nested, 'src', 'a.ts'), path.join(primary, 'src', 'b.ts'));
        expect(report).toContain('same checkout:        yes');
    });

    it('never fires on the Codex coordinator, nor on any Claude Code event', () => {
        expect(guard.check(patch('codex', '', path.join(primary, 'src', 'a.ts')), primary)).toBeNull();
        expect(guard.check(patch('claude-code', 'agent-1', path.join(primary, 'src', 'a.ts')), primary)).toBeNull();
        expect(guard.check(patch('claude-code', 'agent-1', path.join(nested, 'src', 'a.ts')), primary)).toBeNull();
    });
});

describe('the cure it teaches', () => {
    it('creates a missing worktree at the .claude/worktrees convention under the PRIMARY, then launches there', () => {
        const report = deny(path.join(primary, 'src', 'a.ts'));
        const worktree = path.join(primary, '.claude', 'worktrees', '<name>');
        expect(report).toContain(`git worktree add ${worktree} -b <branch>`);
        expect(report).toContain(`codex exec --cd ${worktree} --approve-for-me`);
        expect(report).toContain('git worktree list');
    });

    it('with commands.start-work ON, the worktree is created by wp-start-work --worktree (#1529)', () => {
        class OnSource extends StartWorkConfigSource {
            override forRoot(): StartWorkConfig {
                return buildStartWorkConfig({
                    maxDesignRounds: 1, designReviewMinFiles: 4, reviewerAgents: 1, prompts: { common: 'c', bug: 'b', feature: 'f' },
                }, 'webpieces-reviewer');
            }
        }
        const onGuard = new CodexSubagentSharedTreeGuard(new WorktreeLocator(new GitCheckout()), new OnSource());
        const report = onGuard.check(patch('codex', 'agent-1', path.join(primary, 'src', 'a.ts')), primary)!.report;
        const worktree = path.join(primary, '.claude', 'worktrees', '<name>');
        expect(report).toContain(`pnpm wp-start-work <tracker> <number> --branch <branch> --kind bug|feature --worktree ${worktree}`);
        expect(report).not.toContain('git worktree add');
    });

    it('states what has no cwd selector, names #1451 on the hand-back, and refuses shell rewrites', () => {
        for (const report of [deny(path.join(primary, 'src', 'a.ts')), deny(path.join(nested, 'src', 'a.ts'))]) {
            expect(report).toContain('spawn_agent and apply_patch have no cwd selector');
            expect(report).toContain('exec_command takes `workdir`');
            expect(report).toContain(OWNER_NORMALIZATION_ISSUE);
            expect(report).toContain('do not add broad allowedPaths exceptions');
            expect(report).toContain('`python … write_text`');
            expect(report).toContain('not acceptable');
            expect(report).not.toContain('wt-<task-name>');
            expect(report).not.toContain('cwd resets');
            expect(report).not.toMatch(/spawn_agent[^.]*\bcwd\b[^.]*parameter/);
        }
    });
});

describe('reviewer verdicts keep their one route (issue #863)', () => {
    it('names wp-write-review for a verdict write, and never offers the coordinator hand-back', () => {
        const report = deny(path.join(primary, '.webpieces', 'pr-review', 'dean-x', 'review-security.json'));
        expect(report).toContain('pnpm wp-write-review --checklist <id>');
        expect(report).not.toContain('coordinator');
        expect(report).not.toContain('codex exec');
    });

    it('recognizes the verdict path through a symlink too', () => {
        const report = deny(path.join(link, '.webpieces', 'pr-review', 'dean-x', 'review-security.json'));
        expect(report).toContain('pnpm wp-write-review --checklist <id>');
    });
});
