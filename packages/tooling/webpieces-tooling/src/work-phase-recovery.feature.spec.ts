import 'reflect-metadata';
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkoutLayout, policyFixture, specTempDirs } from '@webpieces/tooling-testkit';
import { gitCheckout } from '@webpieces/tooling-common';
import { ReviewJsonService } from '@webpieces/rules-config';
import { WorkRecordReader } from '@webpieces/repo-workflow-core';
import { NormalizedToolInput, NormalizedEdit } from '@webpieces/hook-runtime';
import { rulePackManifest } from '../../agent-workflow-rules/src/rule-pack';
import { run as editHook } from '../../agent-workflow-rules/src/core/runner';
import { CapturedOutput, PrGateFeature } from '../../pr-gate/src/__tests__/feature-harness';
import { RepoConfigFixture } from '../../pr-gate/src/scripts/workflow/repo-config-testkit';
import { PrGateCliApp } from '../../pr-gate/src/scripts/pr-gate-cli-app';
import {
    PrGateCliExit,
    PrGateCliInvocation,
    PrGateCliOutput,
    PrGateCliStdin,
} from '../../pr-gate/src/scripts/pr-gate-cli-invocation';

const BRANCH = 'dean/1550-legacy';
const FORK = 'a'.repeat(40),
    FEATURE = 'b'.repeat(40),
    MAIN = 'c'.repeat(40);
const BUILD = 'fixture affected build';
class Output extends PrGateCliOutput {
    text = '';
    override write(text: string): void {
        this.text += text;
    }
}
class Input extends PrGateCliStdin {
    override read(): string {
        return '';
    }
}
class Exit extends PrGateCliExit {
    code: number | null = null;
    override exit(code: number): void {
        this.code = code;
    }
}
class Result {
    constructor(
        readonly code: number | null,
        readonly text: string,
    ) {}
}

/** CLI → real workflow DAG → mocked git/gh/build edges; hook → real owner loader/runtime. */
class Lifecycle {
    readonly root = specTempDirs.makeReal('wp-1550-lifecycle-');
    feature!: PrGateFeature;
    conflict = false;
    resolved = false;
    buildExit = 1;
    commits = 3;
    ownerFile = '';
    branch = BRANCH;
    readonly config = new RepoConfigFixture().load();

    static async create(): Promise<Lifecycle> {
        const f = new Lifecycle();
        checkoutLayout.primary(f.root, BRANCH);
        f.feature = await PrGateFeature.create();
        vi.spyOn(process, 'cwd').mockReturnValue(f.root);
        fs.mkdirSync(path.join(f.root, 'src'), { recursive: true });
        fs.writeFileSync(path.join(f.root, 'src/a.ts'), 'original\n');
        fs.mkdirSync(path.join(f.root, '.claude/review'), { recursive: true });
        fs.writeFileSync(
            path.join(f.root, '.claude/review/required.md'),
            'Review quality and ticket acceptance.',
        );
        // Explicit client choices, separate from the live repository's published-release policy.
        const commands = f.config.commands as Record<string, Record<string, unknown>>;
        commands['start-work'] = {
            maxDesignRounds: 1,
            designReviewMinFiles: 4,
            reviewerAgents: 1,
            prompts: { common: 'Read architecture', bug: 'Reproduce', feature: 'Design first' },
        };
        commands['pr-gate'].buildCommand = BUILD;
        commands['pr-gate'].reviewerAgents = 1;
        commands['pr-gate'].checklists = [
            { id: 'quality', doc: '.claude/review/required.md', required: true },
        ];
        const guards = f.config.hookGuards as Record<string, object>;
        for (const id of Object.keys(guards)) guards[id] = { ...guards[id], mode: 'OFF' };
        guards['work-phase-guard'] = {
            mode: 'ON',
            unregisteredWork: 'BLOCK',
            turnOffRuleUntilEpoch: 0,
            turnOffRuleWhileOnBranch: null,
        };
        f.writeConfig();
        f.scriptEdges();
        return f;
    }

    writeConfig(): void {
        const manifests = policyFixture
            .manifests()
            .map((m) => (m.packageName === rulePackManifest.packageName ? rulePackManifest : m));
        policyFixture.declareIn(this.root, manifests);
        const entries = Object.assign({}, this.config.rules, this.config.hookGuards);
        const declarations = manifests.map((m, i) => {
            const file = `.webpieces-config/rules/fixture-${i}.json`;
            if (m.packageName === rulePackManifest.packageName) this.ownerFile = file;
            fs.mkdirSync(path.dirname(path.join(this.root, file)), { recursive: true });
            fs.writeFileSync(
                path.join(this.root, file),
                JSON.stringify(
                    Object.fromEntries(
                        m.ownedRules.map((r) => [r.id, entries[r.id] ?? r.recommendedSeed]),
                    ),
                ),
            );
            return { package: `./fixture-policy-${i}.cjs`, config: file };
        });
        const document = { ...this.config, rulePacks: declarations };
        delete document.rules;
        delete document.hookGuards;
        fs.writeFileSync(path.join(this.root, 'webpieces.config.json'), JSON.stringify(document));
    }

    hook(file = 'src/a.ts'): ReturnType<typeof editHook> {
        return editHook(
            'Edit',
            new NormalizedToolInput(path.join(this.root, file), [
                new NormalizedEdit('original', 'resolved', false),
            ]),
            this.root,
            'guards',
        );
    }

    async cli(bin: string, args: string[] = []): Promise<Result> {
        const out = new Output(),
            err = new Output(),
            exit = new Exit();
        const capture = CapturedOutput.start();
        try {
            await this.feature.container
                .get(PrGateCliApp)
                .run(new PrGateCliInvocation(bin, args, this.root, new Input(), out, err, exit));
        } finally {
            capture.stop();
        }
        return new Result(exit.code, out.text + err.text + capture.stdout + capture.stderr);
    }

    // Git is the mocked boundary. Model its on-disk ref/config effects so the zero-process hook reads
    // exactly what the CLI asked git to write. Every other command has an explicit scripted answer.
    private scriptEdges(): void {
        const git = this.feature.git;
        git.respond(['branch', '--show-current'], () => git.ok(this.branch + '\n'));
        git.respondToPrefix(['check-ref-format'], git.ok());
        git.respondToPrefix(['show-ref'], git.fail(1));
        git.respondToPrefix(['status'], git.ok());
        git.respondToPrefix(['ls-remote'], git.fail(2));
        git.respondToPrefix(['-C'], git.ok(FEATURE + '\n'));
        git.respond(['ls-files', '--others', '--exclude-standard'], git.ok());
        git.respond(['rev-list', '--count', 'origin/main..HEAD'], () =>
            git.ok(`${this.commits}\n`),
        );
        git.respondToPrefix(['rev-parse'], (call) =>
            git.ok((call.args.at(-1) === 'origin/main' ? MAIN : FEATURE) + '\n'),
        );
        git.respondToPrefix(['merge-base'], git.ok(FORK + '\n'));
        git.respondToPrefix(['fetch'], git.ok());
        git.respondToPrefix(['log'], git.ok());
        this.scriptBranchWrites();
        git.respond(['merge', '--squash', BRANCH], () => {
            fs.writeFileSync(path.join(this.root, '.git/ORIG_HEAD'), MAIN + '\n');
            fs.writeFileSync(path.join(this.root, '.git/SQUASH_MSG'), 'Squashed commit fixture\n');
            const ref = path.join(this.root, '.git/refs/heads', BRANCH);
            fs.writeFileSync(ref, FEATURE + '\n');
            return this.conflict ? git.fail(1) : git.ok();
        });
        git.respond(['diff', '--name-only', '--diff-filter=U'], () =>
            git.ok(this.resolved ? '' : 'src/a.ts\n'),
        );
        git.respondToPrefix(['diff-index'], git.fail(1));
        git.respondToPrefix(['diff'], (call) =>
            git.ok(
                call.args.includes('--name-only')
                    ? 'src/a.ts\n'
                    : 'diff --git a/src/a.ts b/src/a.ts\n+resolved\n',
            ),
        );
        git.respondToPrefix(['ls-files'], git.ok('src/a.ts\n'));
        git.respondToPrefix(['show'], git.ok('original\n'));
        git.respondToPrefix(['commit'], git.ok());
        git.respondToPrefix(['add'], git.ok());
        git.respondToPrefix(['push'], git.ok());
        this.feature.processes.respondToPrefix('gh', ['pr', 'list'], this.feature.processes.ok(''));
        this.feature.processes.respondToShell(BUILD, () =>
            this.feature.processes.exited(
                this.buildExit,
                this.buildExit === 0 ? 'compiled fixture\n' : 'fixture compile failed\n',
            ),
        );
    }
    private scriptBranchWrites(): void {
        const git = this.feature.git;
        git.respondToPrefix(['config'], (call) => {
            const key = call.args[1],
                value = call.args[2];
            const split = key.lastIndexOf('.');
            const section = key.slice(0, split),
                dot = section.indexOf('.');
            fs.appendFileSync(
                path.join(this.root, '.git/config'),
                `[${section.slice(0, dot)} "${section.slice(dot + 1)}"]\n ${key.slice(split + 1)} = ${value}\n`,
            );
            return git.ok();
        });
        git.respondToPrefix(['checkout'], (call) => {
            const name = call.args[1] === '-b' ? call.args[2] : call.args[1];
            const ref = path.join(this.root, '.git/refs/heads', name);
            fs.mkdirSync(path.dirname(ref), { recursive: true });
            fs.writeFileSync(ref, (name.endsWith('Squash') ? MAIN : FEATURE) + '\n');
            this.branch = name;
            checkoutLayout.checkoutBranch(this.root, name);
            return git.ok();
        });
        git.respondToPrefix(['branch', '-D'], (call) => {
            const config = path.join(this.root, '.git/config');
            const sections = fs
                .readFileSync(config, 'utf8')
                .split(/(?=\[)/)
                .filter((s) => !s.startsWith(`[branch "${call.args[2]}"]`));
            fs.writeFileSync(config, sections.join(''));
            return git.ok();
        });
        git.respondToPrefix(['branch', '-m'], (call) => {
            const config = path.join(this.root, '.git/config');
            fs.writeFileSync(
                config,
                fs
                    .readFileSync(config, 'utf8')
                    .replaceAll(`[branch "${this.branch}"]`, `[branch "${call.args[2]}"]`),
            );
            this.branch = call.args[2];
            checkoutLayout.checkoutBranch(this.root, this.branch);
            return git.ok();
        });
    }

}

afterEach(() => vi.restoreAllMocks());

describe('migration → sanctioned merge → conflict edit → finish (#1550)', () => {
    it.each(['wp-start-update', 'wp-start-upsert-pr'])(
        '%s: migration cure executes and clean merge retains IMPLEMENT',
        async (bin) => {
            const f = await Lifecycle.create();
            expect(f.hook()).not.toBeNull();
            const adopted = await f.cli('wp-start-work', [
                'gh',
                '1550',
                '--branch',
                BRANCH,
                '--kind',
                'bug',
                '--adopt',
            ]);
            expect(adopted.code, adopted.text).toBeNull();
            expect(f.hook()).toBeNull();
            const run = await f.cli(bin);
            expect(run.code, run.text).toBeNull();
            expect(gitCheckout.branch(f.root)).toBe(BRANCH);
            expect(new WorkRecordReader().forBranch(f.root, BRANCH)?.phase).toBe('IMPLEMENT');
            expect(f.hook()).toBeNull();
            expect(f.feature.git.commandLines()).not.toContain(
                'git config wpwork.gh-1550.phase DESIGN',
            );
        },
    );

    it.each([
        ['wp-start-update', false],
        ['wp-start-upsert-pr', false],
        ['wp-start-update', true],
        ['wp-start-upsert-pr', true],
    ])(
        '%s (old merge=%s): conflict edits work ON and finish preserves association and gate requirements',
        async (bin, oldMerge) => {
            const f = await Lifecycle.create();
            const adopted = await f.cli('wp-start-work', [
                'gh',
                '1550',
                '--branch',
                BRANCH,
                '--kind',
                'bug',
                '--adopt',
            ]);
            expect(adopted.code, adopted.text).toBeNull();
            const before = new WorkRecordReader().read(f.root, 'gh-1550');
            f.conflict = true;
            const start = await f.cli(bin);
            expect(start.code, start.text).toBe(2);
            expect(gitCheckout.branch(f.root)).toBe(BRANCH + 'Squash');
            if (oldMerge) {
                // Reproduce the earlier released creator: original mapping and real staged marker survive,
                // while the temporary branch has no wpTicket. No replacement work/review records.
                const file = path.join(f.root, '.git/config');
                fs.writeFileSync(
                    file,
                    fs
                        .readFileSync(file, 'utf8')
                        .split(/(?=\[)/)
                        .filter((section) => !section.startsWith(`[branch "${BRANCH}Squash"]`))
                        .join(''),
                );
                expect(new WorkRecordReader().ticketOfBranch(f.root, BRANCH + 'Squash')).toBeNull();
            }
            expect(f.hook()).toBeNull();
            f.resolved = true;
            fs.writeFileSync(path.join(f.root, 'src/a.ts'), 'resolved\n');
            const dir = path.join(
                f.root,
                '.webpieces/merge-info/staged/dean-1550-legacy/merge-1/updatemain-src__a.ts',
            );
            fs.writeFileSync(
                path.join(dir, 'merge-explanation.md'),
                'Combined the original behavior with the change on main.',
            );
            const finish = await f.cli(
                bin === 'wp-start-update' ? 'wp-finish-update' : 'wp-review-upsert-pr',
                bin === 'wp-start-update' ? [] : ['gh', '1550'],
            );
            if (bin === 'wp-start-update') expect(finish.code, finish.text).toBeNull();
            else {
                expect(finish.code, finish.text).toBe(1);
                expect(finish.text).toContain('Build Failed');
                expect(f.feature.processes.shellCalls.map((call) => call.args[0])).toContain(BUILD);
                const post = await f.cli('wp-finish-upsert-pr', ['gh', '1550']);
                expect(post.code, post.text).toBe(1);
                expect(f.feature.processes.callsStartingWith('gh', ['pr', 'create'])).toEqual([]);
            }
            expect(gitCheckout.branch(f.root)).toBe(BRANCH);
            expect(new WorkRecordReader().forBranch(f.root, BRANCH)).toEqual(before);
            expect(f.hook()).toBeNull();
        },
    );
});

it('a recovered PR merge still builds and requires the configured independent reviewer before finish', async () => {
    const f = await Lifecycle.create();
    expect(
        (
            await f.cli('wp-start-work', [
                'gh',
                '1550',
                '--branch',
                BRANCH,
                '--kind',
                'bug',
                '--adopt',
            ])
        ).code,
    ).toBeNull();
    expect((await f.cli('wp-start-upsert-pr')).code).toBeNull();
    f.buildExit = 0;
    const review = await f.cli('wp-review-upsert-pr', ['gh', '1550']);
    expect(review.code, review.text).toBeNull();
    expect(review.text).toContain('quality');
    expect(f.feature.processes.shellCalls.map((call) => call.args[0])).toContain(BUILD);
    const summary = new ReviewJsonService().summaryJsonPath(f.root, 'dean-1550-legacy');
    fs.writeFileSync(
        summary,
        JSON.stringify({
            agent: 'codex',
            model: 'fixture',
            title: 'Recover legacy work',
            summary: 'Fixes #1550. Preserve merge association.',
            addressesIssues: [
                {
                    url: 'https://github.com/deanhiller/webpieces-ts/issues/1550',
                    closesIssue: true,
                },
            ],
            riskScore: 10,
            riskLevel: 'green',
        }),
    );
    const finish = await f.cli('wp-finish-upsert-pr', ['gh', '1550']);
    expect(finish.code, finish.text).toBe(1);
    expect(finish.text).toMatch(/quality|reviewer|verdict/i);
    expect(f.feature.processes.callsStartingWith('gh', ['pr', 'create'])).toEqual([]);
    expect(f.feature.git.callsStartingWith(['push'])).toEqual([]);
});

it('rollout and rollback cures remain editable while blocked, with start-work and PR policy preserved', async () => {
    const f = await Lifecycle.create();
    const commands = JSON.stringify(f.config.commands);
    const guards = f.config.hookGuards as Record<string, Record<string, unknown>>;
    expect(f.hook()).not.toBeNull();
    expect(f.hook(f.ownerFile)).toBeNull();
    guards['work-phase-guard'].unregisteredWork = 'ALLOW';
    f.writeConfig();
    expect(f.hook()).toBeNull();
    expect(new WorkRecordReader().forBranch(f.root, BRANCH)).toBeNull();
    f.commits = 0;
    const start = await f.cli('wp-start-work', [
        'gh',
        '1550',
        '--branch',
        BRANCH,
        '--kind',
        'feature',
    ]);
    expect(start.code, start.text).toBeNull();
    expect(new WorkRecordReader().forBranch(f.root, BRANCH)?.phase).toBe('DESIGN');
    expect(f.hook()).not.toBeNull();
    expect(f.hook(f.ownerFile)).toBeNull();
    const recordBytes = fs.readFileSync(path.join(f.root, '.git/config'), 'utf8');
    guards['work-phase-guard'].mode = 'OFF';
    f.writeConfig();
    expect(f.hook()).toBeNull();
    guards['work-phase-guard'].mode = 'ON';
    f.writeConfig();
    expect(f.hook()).not.toBeNull();
    expect(fs.readFileSync(path.join(f.root, '.git/config'), 'utf8')).toBe(recordBytes);
    expect(JSON.stringify(f.config.commands)).toBe(commands);
});
