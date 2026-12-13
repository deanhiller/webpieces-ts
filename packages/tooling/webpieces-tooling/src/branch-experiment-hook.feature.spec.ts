import 'reflect-metadata';
import * as fs from 'fs';
import * as path from 'path';
import { Container } from 'inversify';
import { describe, expect, it, vi } from 'vitest';
import { checkoutLayout, specTempDirs, policyFixture } from '@webpieces/tooling-testkit';
import {
    HookApp,
    HookArgs,
    HookEvaluator,
    HookStdinSource,
    HookStdoutSink,
    HookProcessExit,
} from '@webpieces/hook-runtime';
import { HookPipelineEvaluator } from '../../agent-workflow-rules/src/adapters/hook-pipeline-evaluator';
import { ReviewIdentityStampService } from '@webpieces/repo-workflow-core';
import { rulePackManifest } from '../../agent-workflow-rules/src/rule-pack';
import { RepoConfigFixture } from '../../pr-gate/src/scripts/workflow/repo-config-testkit';

vi.mock(
    'node:child_process',
    async (original: () => Promise<typeof import('node:child_process')>) => {
        const actual = await original();
        return { ...actual, spawnSync: vi.fn(() => ({ status: 0, stdout: '', stderr: '' })) };
    },
);

// Only the installed managed-surface probe is external to the fixture, and legitimately one release behind source.
vi.mock(
    '../../agent-workflow-rules/src/bin/hook-registration',
    async (original: () => Promise<typeof import('../../agent-workflow-rules/src/bin/hook-registration')>) => {
        const actual = await original();
        return { ...actual, managedSurfaceDrift: (): readonly string[] => [] };
    },
);
class Input extends HookStdinSource {
    constructor(private readonly payload: string) {
        super();
    }
    override read(): Promise<string> {
        return Promise.resolve(this.payload);
    }
}
class Output extends HookStdoutSink {
    bytes = '';
    override write(value: string): void {
        this.bytes += value;
    }
}
class Exit extends HookProcessExit {
    code = -1;
    override exit(value: number): void {
        this.code = value;
    }
}
class Result {
    constructor(
        readonly bytes: string,
        readonly code: number,
    ) {}
}

function config(root: string, selector: string | null, mode = 'ON'): void {
    const fixture = new RepoConfigFixture();
    const raw = fixture.load();
    const guards = raw['hookGuards'] as Record<string, Record<string, unknown>>;
    for (const guard of Object.values(guards)) guard['mode'] = 'OFF';
    guards['work-phase-guard'] = {
        mode: 'ON',
        unregisteredWork: 'BLOCK',
        turnOffRuleUntilEpoch: 0,
        turnOffRuleWhileOnBranch: null,
    };
    const commands = raw['commands'] as Record<string, unknown>;
    commands['start-work'] = {
        maxDesignRounds: 1,
        designReviewMinFiles: 1,
        reviewerAgents: 1,
        prompts: { common: 'c', bug: 'b', feature: 'f' },
        experiment: { mode, onWhileOnBranch: selector },
    };
    const manifests = policyFixture
        .manifests()
        .map((pack) =>
            pack.packageName === rulePackManifest.packageName ? rulePackManifest : pack,
        );
    policyFixture.writeOwnerConfig(root, raw, manifests);
}
async function hook(
    root: string,
    target: string,
    harness: string,
    bash: boolean,
    repair = false,
): Promise<Result> {
    const file = path.join(target, repair ? 'webpieces.config.json' : 'screen.ts');
    const payload = {
        hook_event_name: 'PreToolUse',
        cwd: root,
        session_id: 'external-session',
        tool_name: bash ? 'Bash' : harness === 'codex' ? 'apply_patch' : 'Edit',
        tool_input: bash
            ? { command: `cd ${target} && git config wpwork.gh-1555.phase IMPLEMENT` }
            : harness === 'codex'
              ? {
                    command: `*** Begin Patch\n*** Update File: ${file}\n@@\n-old\n+new\n*** End Patch`,
                }
              : { file_path: file, old_string: 'old', new_string: 'new' },
        ...(harness === 'codex' ? { turn_id: 'external-turn' } : {}),
    };
    const container = new Container({ autobind: true });
    const out = new Output();
    const exit = new Exit();
    container.bind(HookEvaluator).to(HookPipelineEvaluator);
    container.bind(HookStdinSource).toConstantValue(new Input(JSON.stringify(payload)));
    container.bind(HookStdoutSink).toConstantValue(out);
    container.bind(HookProcessExit).toConstantValue(exit);
    await container.get(HookApp).run(new HookArgs('guards'));
    return new Result(out.bytes, exit.code);
}

describe('target worktree experiment policy through real hook application DAG', () => {
    it.each(['claude', 'codex'])(
        'uses target config for %s file edits and preserves OFF repair',
        async (harness: string) => {
            const primary = specTempDirs.makeReal('wp-experiment-hook-');
            const worktree = path.join(primary, '.claude/worktrees/selected');
            checkoutLayout.primaryWithWorktree(primary, worktree, 'dean/selected');
            checkoutLayout.checkoutBranch(primary, 'dean/other');
            config(primary, 'dean/unselected');
            config(worktree, 'dean/selected');
            fs.writeFileSync(
                path.join(primary, '.git/config'),
                `[wpwork "gh-1555"]\n phase = DESIGN_REVIEW\n kind = feature\n designDir = ${worktree}/.webpieces/design-review/task\n originalBranch = dean/selected\n[branch "dean/selected"]\n wpTicket = gh-1555\n`,
            );
            expect((await hook(primary, worktree, harness, false)).bytes).toContain(
                'Design review of gh-1555 is open',
            );
            config(worktree, 'dean/selected', 'OFF');
            const off = await hook(primary, worktree, harness, false);
            expect(off.bytes).not.toContain('Design review of gh-1555 is open');
            expect(off.code).toBe(0);
        },
    );
    it.each(['claude', 'codex'])(
        'uses %s leading shell target without changing ordinary governance',
        async (harness: string) => {
            const primary = specTempDirs.makeReal('wp-experiment-bash-');
            const worktree = path.join(primary, '.claude/worktrees/selected');
            checkoutLayout.primaryWithWorktree(primary, worktree, 'dean/selected');
            checkoutLayout.checkoutBranch(primary, 'dean/other');
            config(primary, 'dean/unselected');
            config(worktree, 'dean/selected');
            expect((await hook(primary, worktree, harness, true)).bytes).toContain(
                'writes the work record',
            );
            config(worktree, 'dean/selected', 'OFF');
            expect((await hook(primary, worktree, harness, true)).code).toBe(0);
        },
    );
    it.each(['claude/start-work', 'codex/start-work', 'claude/pr-gate', 'codex/pr-gate'])(
        'resolves %s target policy when only primary UX is experimental',
        async (selection: string) => {
            const [harness, stage] = selection.split('/');
            const primary = specTempDirs.makeReal('wp-ux-only-target-');
            const worktree = path.join(primary, '.claude/worktrees/selected');
            checkoutLayout.primaryWithWorktree(primary, worktree, 'dean/selected');
            checkoutLayout.checkoutBranch(primary, 'dean/other');
            config(primary, 'dean/selected');
            config(worktree, 'dean/selected');
            for (const root of [primary, worktree]) {
                const file = path.join(root, 'webpieces.config.json');
                const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
                const start = raw.commands['start-work'];
                delete start.experiment;
                if (root === primary)
                    raw.commands[stage].uxReview = {
                        mode: 'ON', onWhileOnBranch: null,
                        reviewerAgents: 1, maxReviewerRounds: 2,
                    };
                else start.maxDesignRounds = 0;
                fs.writeFileSync(file, JSON.stringify(raw));
            }
            fs.writeFileSync(
                path.join(primary, '.git/config'),
                `[wpwork "gh-1555"]\n phase = DESIGN_REVIEW\n kind = feature\n designDir = ${worktree}/.webpieces/design-review/task\n originalBranch = dean/selected\n[branch "dean/selected"]\n wpTicket = gh-1555\n`,
            );
            const ordinary = await hook(primary, worktree, harness, false);
            if (stage === 'start-work') expect(ordinary.code).toBe(0);
            else expect(ordinary.bytes).toContain('Design review of gh-1555 is open');
            fs.rmSync(path.join(worktree, 'webpieces.config.json'));
            expect((await hook(primary, worktree, harness, false)).bytes).toContain(
                'Target-worktree experiment needs its own',
            );
        },
    );
    it.each(['claude', 'codex'])(
        'keeps optional telemetry inert for inactive %s UX and strict for active/legacy selection',
        async (harness: string) => {
            const primary = specTempDirs.makeReal('wp-experiment-identity-');
            checkoutLayout.primary(primary, 'dean/selected');
            config(primary, 'dean/selected');
            fs.writeFileSync(
                path.join(primary, '.git/config'),
                `[wpwork "gh-1555"]\n phase = IMPLEMENT\n kind = feature\n designDir = ${primary}/.webpieces/design-review/task\n originalBranch = dean/selected\n[branch "dean/selected"]\n wpTicket = gh-1555\n`,
            );
            const file = path.join(primary, 'webpieces.config.json');
            const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
            fs.mkdirSync(path.join(primary, '.claude/review'), { recursive: true });
            fs.writeFileSync(
                path.join(primary, '.claude/review/ux.md'),
                'Inspect actual client UX.',
            );
            raw.commands['pr-gate'].checklists = [
                {
                    id: 'ux',
                    doc: '.claude/review/ux.md',
                    required: true,
                    reviewerPool: 'ux',
                    reviewerAssignment: 'dedicated',
                },
            ];
            raw.commands['pr-gate'].uxReview = {
                mode: 'ON',
                onWhileOnBranch: 'other/task',
                reviewerAgents: 1,
                maxReviewerRounds: 2,
            };
            fs.writeFileSync(file, JSON.stringify(raw));
            const authors = path.join(
                path.dirname(new ReviewIdentityStampService().stampPath(primary, 'ux')),
                'authors-gh-1555.json',
            );
            fs.mkdirSync(path.dirname(authors), { recursive: true });
            fs.writeFileSync(authors, 'null');
            expect((await hook(primary, primary, harness, false)).code).toBe(0);
            raw.commands['pr-gate'].uxReview.onWhileOnBranch = null;
            fs.writeFileSync(file, JSON.stringify(raw));
            expect((await hook(primary, primary, harness, false)).bytes).toContain(
                'Invalid author identity state',
            );
            raw.commands['pr-gate'].uxReview.mode = 'OFF';
            fs.writeFileSync(file, JSON.stringify(raw));
            expect((await hook(primary, primary, harness, false)).code).toBe(0);
            delete raw.commands['pr-gate'].checklists[0].reviewerPool;
            fs.writeFileSync(file, JSON.stringify(raw));
            expect((await hook(primary, primary, harness, false)).bytes).toContain(
                'Invalid author identity state',
            );
            expect(fs.readFileSync(authors, 'utf8')).toBe('null');
        },
    );

    it('uses target experiment author telemetry on redirected linked-tree edits', async () => {
        const primary = specTempDirs.makeReal('wp-experiment-observer-');
        const worktree = path.join(primary, '.claude/worktrees/selected');
        checkoutLayout.primaryWithWorktree(primary, worktree, 'dean/selected');
        checkoutLayout.checkoutBranch(primary, 'dean/other');
        config(primary, 'dean/selected');
        config(worktree, 'dean/selected');
        fs.writeFileSync(
            path.join(primary, '.git/config'),
            `[wpwork "gh-1555"]\n phase = IMPLEMENT\n kind = feature\n designDir = ${worktree}/.webpieces/design-review/task\n originalBranch = dean/selected\n[branch "dean/selected"]\n wpTicket = gh-1555\n`,
        );
        const file = path.join(worktree, 'webpieces.config.json');
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        fs.mkdirSync(path.join(worktree, '.claude/review'), { recursive: true });
        fs.writeFileSync(
            path.join(worktree, '.claude/review/ux.md'),
            'Inspect target application.',
        );
        raw.commands['pr-gate'].checklists = [
            {
                id: 'ux',
                doc: '.claude/review/ux.md',
                required: true,
                reviewerPool: 'ux',
                reviewerAssignment: 'dedicated',
            },
        ];
        raw.commands['pr-gate'].uxReview = {
            mode: 'ON',
            onWhileOnBranch: 'dean/selected',
            reviewerAgents: 1,
            maxReviewerRounds: 2,
        };
        fs.writeFileSync(file, JSON.stringify(raw));
        const authors = path.join(
            path.dirname(new ReviewIdentityStampService().stampPath(worktree, 'ux')),
            'authors-gh-1555.json',
        );
        fs.mkdirSync(path.dirname(authors), { recursive: true });
        fs.writeFileSync(authors, 'null');
        expect((await hook(primary, worktree, 'claude', false)).bytes).toContain(
            'Invalid author identity state',
        );
        raw.commands['pr-gate'].uxReview.mode = 'OFF';
        fs.writeFileSync(file, JSON.stringify(raw));
        expect((await hook(primary, worktree, 'claude', false)).code).toBe(0);
        expect(fs.readFileSync(authors, 'utf8')).toBe('null');
    });

    it.each(['{broken', 'null', '3'])(
        'reports target JSON %s and permits its config repair',
        async (body: string) => {
            const primary = specTempDirs.makeReal('wp-target-json-');
            const worktree = path.join(primary, '.claude/worktrees/selected');
            checkoutLayout.primaryWithWorktree(primary, worktree, 'dean/selected');
            checkoutLayout.checkoutBranch(primary, 'dean/other');
            config(primary, 'dean/unselected');
            config(worktree, 'dean/selected');
            fs.writeFileSync(path.join(worktree, 'webpieces.config.json'), body);
            expect((await hook(primary, worktree, 'claude', false)).bytes).toContain(
                'Invalid JSON artifact',
            );
            expect((await hook(primary, worktree, 'claude', false, true)).code).toBe(0);
        },
    );
});
