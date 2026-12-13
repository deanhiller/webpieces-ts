import 'reflect-metadata';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { checkoutLayout, specTempDirs } from '@webpieces/tooling-testkit';

import { PrGateFeature } from '../../__tests__/feature-harness';
import { RepoConfigFixture } from '../workflow/repo-config-testkit';
import { PrGateCliApp } from '../pr-gate-cli-app';
import { PrGateCliExit, PrGateCliInvocation, PrGateCliOutput, PrGateCliStdin } from '../pr-gate-cli-invocation';

/**
 * `pnpm wp-start-work` (#1529, absorbing #1430's case table), run the way an agent runs it: the shipped
 * container's CLI app with argv, only git scripted, and the assertions on what LEFT the program — exit code,
 * stdout/stderr, the git argv it ran, and the work-phases.log line it appended.
 */

const SHA = 'f39d7d04aa11bb22cc33dd44ee55ff6677889900';
const PROMPTS = { common: 'COMMON-PROMPT read the architecture', bug: 'BUG-PROMPT reproduce first', feature: 'FEATURE-PROMPT offline + 2G' };
const ON = { maxDesignRounds: 1, designReviewMinFiles: 4, reviewerAgents: 1, prompts: PROMPTS };
const OFF = { maxDesignRounds: 0 };

class NoStdin extends PrGateCliStdin {
    override read(): string {
        return '';
    }
}

class Captured extends PrGateCliOutput {
    bytes = '';
    override write(bytes: string): void {
        this.bytes += bytes;
    }
}

class Exit extends PrGateCliExit {
    code: number | null = null;
    override exit(code: number): void {
        this.code = code;
    }
}

class Run {
    constructor(readonly stdout: string, readonly stderr: string, readonly exit: number | null) {}
}

let tmp = '';
let primary = '';
let feature: PrGateFeature;

// webpieces-disable no-any-unknown -- the start-work block of the fixture config, opaque JSON
function writeConfig(dir: string, startWork: Record<string, unknown>): void {
    const fixture = new RepoConfigFixture();
    const config = fixture.load();
    // webpieces-disable no-any-unknown -- narrowing one nested section of the opaque config document
    (config['commands'] as Record<string, unknown>)['start-work'] = startWork;
    fixture.writeTo(dir, config);
}

async function startWork(cwd: string, argv: string[]): Promise<Run> {
    const stdout = new Captured();
    const stderr = new Captured();
    const exit = new Exit();
    await feature.container.get(PrGateCliApp).run(
        new PrGateCliInvocation('wp-start-work', argv, cwd, new NoStdin(), stdout, stderr, exit));
    return new Run(stdout.bytes, stderr.bytes, exit.code);
}

function phaseLog(tree: string): string {
    const file = path.join(tree, '.webpieces', 'logs', 'work-phases.log');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

// The reads every successful run makes; the mutating calls are what each test scripts and asserts.
function scriptReads(tree: string, commitsAhead: string): void {
    feature.git.respondToPrefix(['check-ref-format'], feature.git.ok());
    feature.git.respondToPrefix(['show-ref'], feature.git.fail(1));
    feature.git.respond(['rev-list', '--count', 'origin/main..HEAD'], feature.git.ok(`${commitsAhead}\n`));
    feature.git.respond(['rev-parse', 'HEAD'], feature.git.ok(`${SHA}\n`));
    feature.git.respondToPrefix(['config'], feature.git.ok());
    void tree;
}

function mutations(): string[] {
    return feature.git.commandLines().filter((line: string): boolean =>
        !/^git (check-ref-format|show-ref|rev-list|rev-parse)\b/.test(line));
}

beforeEach(async () => {
    tmp = specTempDirs.makeReal('wp-startwork-');
    primary = path.join(tmp, 'repo');
    feature = await PrGateFeature.create();
});

afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
});

describe('wp-start-work — OFF (maxDesignRounds 0)', () => {
    it('on main: fetches, branches off origin/main, records IMPLEMENT, logs START with the cfg stamp, prints no design', async () => {
        checkoutLayout.primary(primary, 'main');
        writeConfig(primary, OFF);
        scriptReads(primary, '0');
        feature.git.respond(['fetch', 'origin', 'main'], feature.git.ok());
        feature.git.respond(['checkout', '-b', 'dean/1529-x', 'origin/main'], feature.git.ok());

        const run = await startWork(primary, ['gh', '1529', '--branch', 'dean/1529-x', '--kind', 'feature']);

        expect(run.exit).toBeNull();
        expect(mutations()).toEqual([
            'git fetch origin main',
            'git checkout -b dean/1529-x origin/main',
            'git config wpwork.gh-1529.phase IMPLEMENT',
            'git config wpwork.gh-1529.kind feature',
            expect.stringMatching(/^git config wpwork\.gh-1529\.startedAt \d{4}-/),
            `git config wpwork.gh-1529.designDir ${path.join(primary, ".webpieces", "design-review", "dean-1529-x")}`,
            'git config wpwork.gh-1529.originalBranch dean/1529-x',
            'git config branch.dean/1529-x.wpTicket gh-1529',
        ]);
        expect(run.stdout).toContain('created dean/1529-x off origin/main (from main)');
        expect(run.stdout).not.toContain('design.json');
        expect(phaseLog(primary)).toMatch(
            /^t=\S+ ms=\d+ ticket=gh-1529 branch=dean\/1529-x kind=feature harness=\S+ agent=coordinator cfg=rounds:0,minFiles:0,agents:1 START phase=IMPLEMENT base=f39d7d04/);
    });

    it('accepts the ticketless `none`, and records nothing in git config', async () => {
        checkoutLayout.primary(primary, 'main');
        writeConfig(primary, OFF);
        scriptReads(primary, '0');
        feature.git.respond(['fetch', 'origin', 'main'], feature.git.ok());
        feature.git.respond(['checkout', '-b', 'dean/quick', 'origin/main'], feature.git.ok());

        const run = await startWork(primary, ['none', '--branch', 'dean/quick', '--kind', 'bug']);

        expect(run.exit).toBeNull();
        expect(mutations()).toEqual(['git fetch origin main', 'git checkout -b dean/quick origin/main']);
        expect(phaseLog(primary)).toContain('ticket=none');
    });
});

describe('wp-start-work — ON (maxDesignRounds ≥ 1)', () => {
    it('refuses the ticketless `none` before touching git, naming the ticketing system — and no tracker', async () => {
        checkoutLayout.primary(primary, 'main');
        writeConfig(primary, ON);

        const run = await startWork(primary, ['none', '--branch', 'dean/x', '--kind', 'feature']);

        expect(run.exit).toBe(1);
        expect(run.stderr).toContain('Create a ticket in your ticketing system first');
        expect(run.stderr).not.toMatch(/github|jira|linear/i);
        expect(feature.git.calls).toEqual([]);
    });

    it('renames a zero-commit harness worktree-agent-* branch in place, starts DESIGN, prints the prompts and the design path', async () => {
        const worktree = path.join(primary, '.claude', 'worktrees', 'agent-a1');
        checkoutLayout.primaryWithWorktree(primary, worktree, 'worktree-agent-a1');
        writeConfig(worktree, ON);
        scriptReads(worktree, '0');
        feature.git.respond(['branch', '-m', 'dean/1529-x'], feature.git.ok());

        const run = await startWork(worktree, ['gh', '1529', '--branch', 'dean/1529-x', '--kind', 'feature']);

        expect(run.exit).toBeNull();
        expect(mutations().slice(0, 2)).toEqual(['git branch -m dean/1529-x', 'git config wpwork.gh-1529.phase DESIGN']);
        expect(mutations().some((line: string): boolean => /checkout|reset|merge|fetch/.test(line))).toBe(false);
        expect(run.stdout).toContain('renamed worktree-agent-a1 → dean/1529-x');
        expect(run.stdout).toContain('COMMON-PROMPT');
        expect(run.stdout).toContain('FEATURE-PROMPT');
        expect(run.stdout).not.toContain('BUG-PROMPT');
        expect(run.stdout).toContain(path.join(worktree, '.webpieces', 'design-review', 'dean-1529-x', 'design.json'));
        expect(run.stdout).toContain(path.join(worktree, '.webpieces', 'design-review', 'dean-1529-x', 'spike'));
        expect(run.stdout).toContain('"filesToChange"');
        expect(phaseLog(worktree)).toContain('agent=subagent cfg=rounds:1,minFiles:4,agents:1 START phase=DESIGN');
    });

    it('a harness branch WITH commits is refused without --adopt, and --adopt records it straight into IMPLEMENT', async () => {
        const worktree = path.join(primary, '.claude', 'worktrees', 'agent-a2');
        checkoutLayout.primaryWithWorktree(primary, worktree, 'worktree-agent-a2');
        writeConfig(worktree, ON);
        scriptReads(worktree, '3');
        feature.git.respond(['branch', '-m', 'dean/1529-y'], feature.git.ok());

        const refused = await startWork(worktree, ['gh', '1529', '--branch', 'dean/1529-y', '--kind', 'bug']);
        expect(refused.exit).toBe(1);
        expect(refused.stderr).toContain('pnpm wp-start-work gh 1529 --branch dean/1529-y --kind bug --adopt');
        expect(mutations()).toEqual([]);

        const adopted = await startWork(worktree, ['gh', '1529', '--branch', 'dean/1529-y', '--kind', 'bug', '--adopt']);
        expect(adopted.exit).toBeNull();
        expect(mutations()).toContain('git config wpwork.gh-1529.phase IMPLEMENT');
        expect(adopted.stdout).not.toContain('design.json');
        expect(phaseLog(worktree)).toContain('START phase=IMPLEMENT base=');
        expect(phaseLog(worktree)).toContain('adopted=true');
    });

    it('a second branch on a ticket that already has a record JOINS it: inherits the phase, writes no second record', async () => {
        const worktree = path.join(primary, '.claude', 'worktrees', 'agent-h');
        checkoutLayout.primaryWithWorktree(primary, worktree, 'worktree-agent-h');
        fs.writeFileSync(path.join(primary, '.git', 'config'),
            '[wpwork "gh-1529"]\n\tphase = IMPLEMENT\n\tkind = feature\n\tstartedAt = 2026-12-09T00:00:00Z\n\tdesignDir = /x\n');
        writeConfig(worktree, ON);
        scriptReads(worktree, '0');
        feature.git.respond(['branch', '-m', 'dean/1529-helper'], feature.git.ok());

        const run = await startWork(worktree, ['gh', '1529', '--branch', 'dean/1529-helper', '--kind', 'feature']);

        expect(run.exit).toBeNull();
        expect(mutations()).toEqual(['git branch -m dean/1529-helper', 'git config branch.dean/1529-helper.wpTicket gh-1529']);
        expect(run.stdout).toContain('JOINED gh-1529, which is already in IMPLEMENT');
        expect(run.stdout).not.toContain('design.json');
        expect(phaseLog(worktree)).toContain('JOIN phase=IMPLEMENT');
    });

    it('--worktree creates the branch in a new worktree there (the Codex form)', async () => {
        checkoutLayout.primary(primary, 'main');
        writeConfig(primary, ON);
        scriptReads(primary, '0');
        const dir = path.join(tmp, 'codex-wt');
        feature.git.respond(['fetch', 'origin', 'main'], feature.git.ok());
        feature.git.respond(['worktree', 'add', dir, '-b', 'dean/1529-c', 'origin/main'], feature.git.ok());

        const run = await startWork(primary, ['gh', '1529', '--branch', 'dean/1529-c', '--kind', 'feature', '--worktree', dir]);

        expect(run.exit).toBeNull();
        expect(mutations().slice(0, 2)).toEqual(['git fetch origin main', `git worktree add ${dir} -b dean/1529-c origin/main`]);
        expect(run.stdout).toContain(path.join(dir, '.webpieces', 'design-review', 'dean-1529-c', 'design.json'));
    });
});

describe('wp-start-work — refusals before any git write', () => {
    it('a merge in progress', async () => {
        checkoutLayout.primary(primary, 'main');
        writeConfig(primary, OFF);
        fs.writeFileSync(path.join(primary, '.git', 'MERGE_HEAD'), `${SHA}\n`);

        const run = await startWork(primary, ['gh', '1', '--branch', 'dean/x', '--kind', 'bug']);

        expect(run.exit).toBe(1);
        expect(run.stderr).toContain('git operation in progress (MERGE_HEAD)');
        expect(feature.git.calls).toEqual([]);
    });

    it.each([['main'], ['dean/xSquash'], ['dean/xPreMerge2'], ['dean/xwp3'], ['dean/hotfix/x']])('the name %s', async (name: string) => {
        checkoutLayout.primary(primary, 'main');
        writeConfig(primary, OFF);

        const run = await startWork(primary, ['gh', '1', '--branch', name, '--kind', 'bug']);

        expect(run.exit).toBe(1);
        expect(feature.git.calls).toEqual([]);
    });

    it('a missing --kind or a name that already exists', async () => {
        checkoutLayout.primary(primary, 'main');
        writeConfig(primary, OFF);
        expect((await startWork(primary, ['gh', '1', '--branch', 'dean/x'])).stderr).toContain('`--kind` must be one of bug | feature');

        feature.git.respondToPrefix(['check-ref-format'], feature.git.ok());
        feature.git.respondToPrefix(['show-ref'], feature.git.ok());
        const run = await startWork(primary, ['gh', '1', '--branch', 'dean/x', '--kind', 'bug']);
        expect(run.stderr).toContain('A local branch `dean/x` already exists');
        expect(mutations()).toEqual([]);
    });

    it('a commit count that cannot be read is refused, never read as zero', async () => {
        const worktree = path.join(primary, '.claude', 'worktrees', 'agent-z');
        checkoutLayout.primaryWithWorktree(primary, worktree, 'worktree-agent-z');
        writeConfig(worktree, ON);
        feature.git.respondToPrefix(['check-ref-format'], feature.git.ok());
        feature.git.respond(['rev-list', '--count', 'origin/main..HEAD'], feature.git.fail(128, "fatal: ambiguous argument 'origin/main..HEAD'"));

        const run = await startWork(worktree, ['gh', '1', '--branch', 'dean/z', '--kind', 'bug']);

        expect(run.exit).toBe(1);
        expect(run.stderr).toContain('Could not count this branch');
        expect(mutations()).toEqual([]);
    });

    it('a checkout -b that git refuses names the stash cure and records nothing', async () => {
        checkoutLayout.primary(primary, 'main');
        writeConfig(primary, OFF);
        scriptReads(primary, '0');
        feature.git.respond(['fetch', 'origin', 'main'], feature.git.ok());
        feature.git.respond(['checkout', '-b', 'dean/x', 'origin/main'],
            feature.git.fail(1, 'error: Your local changes to the following files would be overwritten by checkout'));

        const run = await startWork(primary, ['gh', '1', '--branch', 'dean/x', '--kind', 'bug']);

        expect(run.exit).toBe(1);
        expect(run.stderr).toContain('`git stash` (never blocked), re-run this command, then `git stash pop`');
        expect(mutations().some((line: string): boolean => line.startsWith('git config'))).toBe(false);
        expect(phaseLog(primary)).toBe('');
    });
});

describe('positive exact start-work experiment selection', () => {
    it.each(['dean/selected', 'dean/other'])(
        'selects prospective %s from primary main before creating the branch',
        async (branch: string) => {
            checkoutLayout.primary(primary, 'main');
            writeConfig(
                primary,
                Object.assign({}, ON, {
                    experiment: { mode: 'ON', onWhileOnBranch: 'dean/selected' },
                }),
            );
            scriptReads(primary, '0');
            feature.git.respond(['fetch', 'origin', 'main'], feature.git.ok());
            feature.git.respond(['checkout', '-b', branch, 'origin/main'], feature.git.ok());
            const result = await startWork(primary, [
                'gh',
                '1555',
                '--branch',
                branch,
                '--kind',
                'feature',
            ]);
            expect(result.stderr).toBe('');
            expect(phaseLog(primary)).toContain(
                branch === 'dean/selected' ? 'phase=DESIGN' : 'phase=IMPLEMENT',
            );
            expect(
                feature.git.commandLines()
                    .some(
                        (line): boolean => line.includes('originalBranch') && line.includes(branch),
                    ),
            ).toBe(true);
        },
    );
});


describe('new worktree experimental policy agreement', () => {
    it.each(['matching', 'matching-unrelated', 'matching-global', 'inactive-OFF', 'inactive-absent', 'target-OFF', 'target-missing', 'target-only', 'target-budget', 'ux-only-OFF'])(
        'resolves actual inherited %s policy before binding work',
        async (kind: string) => {
            checkoutLayout.primary(primary, 'main');
            const branch = 'dean/1555-target';
            const selected = Object.assign({}, ON, {
                experiment: { mode: 'ON', onWhileOnBranch: branch },
                uxReview: { mode: 'ON', onWhileOnBranch: branch, reviewerAgents: 1, maxReviewerRounds: 2 },
            });
            if (kind === 'ux-only-OFF') Reflect.deleteProperty(selected, 'experiment');
            if (kind.startsWith('inactive')) {
                selected.experiment.onWhileOnBranch = 'another/task';
                selected.uxReview.onWhileOnBranch = 'another/task';
            }
            writeConfig(primary, kind === 'target-only' ? OFF : selected);
            scriptReads(primary, '0');
            const dir = path.join(primary, '.claude/worktrees/target');
            feature.git.respond(['fetch', 'origin', 'main'], feature.git.ok());
            feature.git.respond(['worktree', 'add', dir, '-b', branch, 'origin/main'], () => {
                checkoutLayout.primaryWithWorktree(primary, dir, branch);
                if (kind !== 'target-missing') {
                    const inherited = Object.assign({}, kind === 'target-OFF' ? OFF : selected);
                    if (kind === 'target-budget') inherited.maxDesignRounds = 2;
                    if (kind === 'ux-only-OFF') inherited.maxDesignRounds = 0;
                    if (kind === 'matching-global') {
                        Reflect.set(Reflect.get(inherited, 'experiment'), 'onWhileOnBranch', null);
                        Reflect.set(Reflect.get(inherited, 'uxReview'), 'onWhileOnBranch', null);
                    }
                    if (kind.startsWith('inactive')) {
                        Reflect.deleteProperty(inherited, 'uxReview');
                        Reflect.deleteProperty(inherited, 'experiment');
                        if (kind === 'inactive-OFF') Reflect.set(inherited, 'experiment', { mode: 'OFF', onWhileOnBranch: null });
                    }
                    if (kind === 'matching-unrelated')
                        Reflect.set(inherited, 'prompts', { ...PROMPTS, feature: 'TARGET-PROMPT' });
                    writeConfig(dir, inherited);
                }
                return feature.git.ok();
            });
            const result = await startWork(primary, [
                'gh', '1555', '--branch', branch, '--kind', 'feature', '--worktree', dir,
            ]);
            if (kind.startsWith('inactive')) {
                expect(result.stderr).toBe('');
                expect(result.stdout).toContain('phase IMPLEMENT');
            } else if (kind.startsWith('matching')) {
                expect(result.stderr).toBe('');
                expect(result.stdout).toContain('phase DESIGN');
                if (kind === 'matching-unrelated') expect(result.stdout).toContain('TARGET-PROMPT');
                expect(phaseLog(dir)).toContain('START phase=DESIGN');
                expect(mutations()).toContain('git config wpwork.gh-1555.phase DESIGN');
                expect(fs.existsSync(path.join(dir, '.webpieces/design-review/dean-1555-target/review-stage.json'))).toBe(true);
            } else {
                expect(result.exit).toBe(1);
                expect(result.stderr).toContain('Experimental start-work policy differs');
                expect(result.stderr).toContain(path.join(primary, 'webpieces.config.json'));
                expect(result.stderr).toContain(path.join(dir, 'webpieces.config.json'));
                expect(result.stderr).toContain('origin/main');
                expect(result.stderr).toContain('--branch dean/1555-target');
                expect(fs.existsSync(dir)).toBe(true);
                expect(phaseLog(dir)).toBe('');
                expect(mutations().some((line): boolean => line.startsWith('git config'))).toBe(false);
            }
        },
    );
});
