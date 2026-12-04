import { policyFixture } from '@webpieces/tooling-testkit';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';

// The decision log writes to disk; capture it instead, so the ALLOW line can be asserted. Everything
// else in the module (MATRIX_L2_UNROWED, GuardDecision) is the real thing.
type DecisionLogModule = typeof import('../decision-log');
vi.mock('../decision-log', async (importActual: () => Promise<DecisionLogModule>) => {
    const actual = await importActual();
    return { ...actual, logGuardDecision: vi.fn() };
});

import { DEFAULT_KIND_PRIORITY, DEFAULT_MAX_CONCURRENT_BUILDS, DEFAULT_UPSERT_PR_COMMAND, HomeConfig, HomeConfigService } from '@webpieces/rules-config';
import { InformAiError } from '@webpieces/tooling-common';
import { BashContext } from '@webpieces/hook-runtime';
import { PrLifecycleGuardConfig } from '../../configs/rule-configs';
import { GuardDecision, logGuardDecision } from '../decision-log';
import { PrCreationOrPushGuardRule } from './pr-creation-or-push-guard';

const KEY = 'allowAgentBranchPush';

const guard = new PrCreationOrPushGuardRule(new PrLifecycleGuardConfig(), DEFAULT_UPSERT_PR_COMMAND);

// The opt-in lives only in ~/.webpieces/config.json. Pin it per test, so nothing here reads (or depends
// on) the developer's own file.
function pinOptIn(allowAgentBranchPush: boolean): void {
    vi.spyOn(HomeConfigService.prototype, 'load')
        .mockReturnValue(new HomeConfig(DEFAULT_MAX_CONCURRENT_BUILDS, null, null, null, [], null, DEFAULT_KIND_PRIORITY, allowAgentBranchPush));
}

let root = '';
beforeEach(() => {
    root = policyFixture.makeRepo('wp-agent-push-');
    vi.mocked(logGuardDecision).mockClear();
});
afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
});

function blockMessage(command: string): string {
    const violations = guard.check(new BashContext(command, root));
    expect(violations.length, command).toBe(1);
    return violations[0].message ?? '';
}

function allows(command: string): boolean {
    return guard.check(new BashContext(command, root)).length === 0;
}

describe('pr-creation-or-push-guard sees a push however git options are spelled', () => {
    beforeEach(() => { pinOptIn(false); });

    // The forms the old `\bgit\s+push\b` test let through: git's global options sit between the words.
    it.each([
        'git -c credential.helper=x push -u origin feat',
        'git -C /some/worktree push -u origin feat',
        'git --git-dir=/some/.git push origin feat',
        'git --no-pager push origin feat',
        'sudo git push origin feat',
        'FOO=1 git push origin feat',
        'env FOO=1 git -c k=v push origin feat',
        'git status && git -c k=v push origin feat',
        '/usr/bin/git push origin feat',
    ])('blocks %s', (command: string) => {
        expect(blockMessage(command)).toContain('Manual push / direct PR is blocked');
    });

    // commandCode collapses a quoted value with a space to one space, so `-c` swallowed `push` there.
    // Only the raw-command pass sees this one.
    it('blocks a push whose -c value is quoted and contains a space', () => {
        blockMessage('git -c "user.name=Some Name" push -u origin feat');
    });

    it.each([
        'git -c push.default=current status',
        'git log --grep=push',
        'git config --get push.default',
        'git commit -m "git -c k=v push origin feat"',
        'echo "git -C /x push origin feat"',
        "git commit -F - <<'EOF'\nwe stopped git -c k=v push origin feat\nEOF",
        'git status',
    ])('still lets %s through', (command: string) => {
        expect(allows(command)).toBe(true);
    });

    it('never names the opt-in key on a machine that has not opted in', () => {
        expect(blockMessage('git push -u origin feat')).not.toContain(KEY);
        expect(blockMessage('git push origin dev')).not.toContain(KEY);
        expect(blockMessage('gh pr create --title x')).not.toContain(KEY);
        expect(logGuardDecision).not.toHaveBeenCalled();
    });
});

describe('experimental.allowAgentBranchPush lets ONE plain push shape through', () => {
    beforeEach(() => { pinOptIn(true); });

    it.each([
        ['git push -u origin feature/add-thing', 'feature/add-thing'],
        ['git push origin feat', 'feat'],
        ['git push origin ONE-1-AHEAD', 'ONE-1-AHEAD'],
        ['git push --set-upstream origin a.b-c_d/e', 'a.b-c_d/e'],
        ['git -C /Users/me/work/repo-wt push -u origin feat', 'feat'],
        ['  git push -u origin feat  ', 'feat'],
    ])('allows %s and logs it', (command: string, branch: string) => {
        expect(allows(command)).toBe(true);
        expect(logGuardDecision).toHaveBeenCalledTimes(1);
        const decision = vi.mocked(logGuardDecision).mock.calls[0][1] as GuardDecision;
        expect(decision.rule).toBe('pr-creation-or-push-guard');
        expect(decision.verdict).toBe('ALLOW');
        expect(decision.reason).toBe(`experimental.${KEY}`);
        expect(decision.branch).toBe(branch);
        expect(decision.target).toBe(command);
    });

    it.each([
        // Rewrites history or skips the checks.
        ['git push --force origin feat', '`--force` is not allowed'],
        ['git push -f origin feat', '`-f` is not allowed'],
        ['git push --force-with-lease origin feat', 'not allowed'],
        ['git push --no-verify origin feat', 'not allowed'],
        ['git push --delete origin feat', 'not allowed'],
        ['git push origin :feat', 'refspec'],
        ['git push origin +feat', 'refspec'],
        ['git push origin HEAD:feat', 'refspec'],
        ['git push origin feat:main', 'refspec'],
        ['git push --all origin', 'not allowed'],
        ['git push --tags origin', 'not allowed'],
        ['git push --mirror origin', 'not allowed'],
        // Branches nobody pushes by hand.
        ['git push origin HEAD', 'not `HEAD`'],
        ['git push origin ORIG_HEAD', 'not `HEAD`'],
        ['git push origin main', 'protected'],
        ['git push origin master', 'protected'],
        ['git push origin refs/heads/feat', '`refs/` path'],
        ['git push origin prod/dean/hotfix/2026-12-03/ONE-1-x', 'hotfix'],
        ['git push origin a..b', 'not a plain branch name'],
        ['git push origin feat.lock', 'not a plain branch name'],
        ['git push origin feat/', 'not a plain branch name'],
        // Not exactly one branch on origin.
        ['git push', 'name the remote and the branch'],
        ['git push origin', 'name the branch'],
        ['git push upstream feat', 'remote must be `origin`'],
        ['git push origin feat other', 'exactly one branch'],
        // Not the push alone.
        ['git status && git push origin feat', 'the push alone'],
        ['cd /x && git push origin feat', 'the push alone'],
        ['git push origin feat; echo done', 'the push alone'],
        ['git push origin "feat"', 'the push alone'],
        ['git push origin $(git branch --show-current)', 'the push alone'],
        ['git -c k=v push origin feat', 'the push alone'],
        ['git -c credential.helper push origin feat', 'only git option allowed before `push`'],
        ['git --no-pager push origin feat', 'only git option allowed before `push`'],
        ['sudo git push origin feat', 'start with `git` itself'],
        ['/usr/bin/git push origin feat', 'start with `git` itself'],
        ['git -C -x push origin feat', '`-C` needs a directory'],
    ])('still blocks %s, and says why', (command: string, reason: string) => {
        const message = blockMessage(command);
        expect(message).toContain(`experimental.${KEY}`);
        expect(message).toContain('git [-C <dir>] push [-u|--set-upstream] origin <feature-branch>');
        expect(message).toContain(reason);
        expect(logGuardDecision).not.toHaveBeenCalled();
    });

    it('keeps the dev-deploy steering for a dev push, and refuses it', () => {
        const dev = blockMessage('git push origin dev');
        expect(dev).toContain('pnpm wp-start-push-dev');
        expect(dev).toContain('dev-deploy ref');
        const copy = blockMessage('git push origin dev-include/dean/ONE-1');
        expect(copy).toContain('pnpm wp-start-push-dev');
        expect(copy).toContain('dev-deploy ref');
    });

    it('does not touch PR creation: gh pr create stays blocked and gets no opt-in note', () => {
        const message = blockMessage('gh pr create --title x');
        expect(message).toContain('Manual push / direct PR is blocked');
        expect(message).not.toContain(KEY);
        blockMessage('gh pr edit 12 --body x');
    });
});

describe('a broken ~/.webpieces/config.json never opens the push', () => {
    it('blocks as usual and carries the loader message', () => {
        vi.spyOn(HomeConfigService.prototype, 'load').mockImplementation((): HomeConfig => {
            throw new InformAiError('[~/.webpieces/config.json] "experimental.someOtherFlag" must be the boolean true or false, not "yes".');
        });
        const message = blockMessage('git push -u origin feat');
        expect(message).toContain('Manual push / direct PR is blocked');
        expect(message).toContain('cannot be read');
        expect(message).toContain('must be the boolean true or false');
        expect(message).not.toContain(KEY);
        expect(logGuardDecision).not.toHaveBeenCalled();
    });
});
