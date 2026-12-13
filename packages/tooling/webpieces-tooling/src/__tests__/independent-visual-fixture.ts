import * as fs from 'fs';
import * as path from 'path';
import { expect } from 'vitest';
import { CodexAdapter, ClaudeCodeAdapter } from '@webpieces/hook-runtime';
import { ProcessCallDto } from '@webpieces/tooling-testkit';
import { GitResultDto, ProcessResultDto } from '@webpieces/tooling-common';
import {
    VisualApplicationIdentity,
    VisualReviewContract,
    VisualReviewEvidence,
} from '@webpieces/rules-config';
import { ReviewIdentityStamper } from '../../../agent-workflow-rules/src/adapters/review-identity-stamper';
import { VisualFixture } from '../../../pr-gate/src/__tests__/visual-fixture';

export const TRAILPOST_FIXTURES = path.resolve(
    'packages/tooling/pr-gate/src/__tests__/fixtures/trailpost',
);
type CliResult = Awaited<ReturnType<VisualFixture['cli']>>;

/** External harness payload is simulated; adapter, hook stamper and shipped CLI DAG are real. */
export class IndependentVisualFixture extends VisualFixture {
    currentActor = 'mock-author';
    currentSession = 'mock-harness-session';
    currentHarness: 'codex' | 'claude-code' = 'codex';
    deliverHooks = true;
    readonly stamper = new ReviewIdentityStamper();
    readonly adapter = new CodexAdapter();
    readonly claudeAdapter = new ClaudeCodeAdapter();
    readonly publishedBodies: string[] = [];

    select(rounds = 2, cap = 2): void {
        this.repo.write('.gitignore', '.webpieces/\n');
        const file = path.join(this.root, 'webpieces.config.json');
        const config = JSON.parse(fs.readFileSync(file, 'utf8'));
        const visual = {
            id: 'visual',
            doc: '.claude/review/visual.md',
            required: true,
            evidenceContract: 'visual-v1',
            reviewerAssignment: 'dedicated',
            repairAcceptance: 'independent',
        };
        const engineering = { id: 'engineering', doc: '.claude/review/visual.md', required: true };
        config.commands['start-work'].checklists = [engineering, visual];
        config.commands['start-work'].reviewerAgents = cap;
        config.commands['start-work'].maxDesignRounds = rounds;
        config.commands['pr-gate'].checklists = [engineering, visual];
        config.commands['pr-gate'].reviewerAgents = cap;
        config.commands['pr-gate'].maxReviewerRounds = rounds;
        config.commands['pr-gate'].mergeMode = 'NONE';
        fs.writeFileSync(file, JSON.stringify(config));
        for (const ref of this.scope.references) {
            ref.authority = 'composition';
            ref.availability = 'accessible';
            const source = new VisualReviewContract().artifactIdentity(
                path.join(TRAILPOST_FIXTURES, 'index.html'),
            );
            ref.sourcePath = source.path;
            ref.sha256 = source.sha256;
        }
        for (const page of this.scope.pages) page.height = page.platform === 'browser' ? 900 : 844;
        const application = new VisualApplicationIdentity();
        application.shellId = 'trailpost-application';
        application.sourcePaths = [path.join(this.root, 'screen.ts')];
        application.shell = this.artifact('shell.html', '<header>Trailpost navigation</header>');
        application.globalStyles = [this.artifact('theme.css', 'body{background:#15111e}')];
        application.assets = [
            this.artifact(
                'landscape.svg',
                '<svg><title>Local mountain rider artwork</title></svg>',
            ),
        ];
        this.scope.expectedApplication = application;
        this.saveExpected();
    }

    saveExpected(): void {
        this.saveScope();
        fs.writeFileSync(
            path.join(this.dir, 'visual-expectations.json'),
            JSON.stringify(this.scope),
        );
    }

    override async cli(bin: string, args: string[], body = ''): Promise<CliResult> {
        const command = `pnpm ${bin} ${args.join(' ')}`;
        const adapter = this.currentHarness === 'codex' ? this.adapter : this.claudeAdapter;
        const event = adapter.toEvent(
            {
                tool_name: 'Bash',
                tool_input: { command },
                session_id: this.currentSession,
                agent_id: this.currentActor,
                agent_type: 'default',
                cwd: this.root,
            },
            this.root,
        );
        if (this.deliverHooks) this.stamper.stamp(event, command, this.root);
        return super.cli(bin, args, body);
    }

    // eslint-disable-next-line @typescript-eslint/max-params
    async verdict(
        id: string,
        status = 'green',
        actor = id === 'visual' ? 'mock-ux' : 'mock-engineering',
        evidence?: VisualReviewEvidence,
    ): Promise<CliResult> {
        this.currentActor = actor;
        const args = ['--checklist', id];
        if (this.stage === 'design') args.push('--stage', 'design');
        return this.cli(
            'wp-write-review',
            args,
            JSON.stringify({
                id,
                status,
                agent: 'fixture',
                model: 'mocked external harness',
                output:
                    status === 'green'
                        ? 'Opened retained renders; paired composition, artwork, hierarchy, geometry, copy and actions.'
                        : 'Illustrated rider/landscape, branded header, separate intro hierarchy and How to play action are missing from the theme-compliant plain card. Required composition comparison remains incomplete.',
                visualEvidence: evidence,
            }),
        );
    }

    override evidence(): VisualReviewEvidence {
        const evidence = super.evidence();
        const contract = new VisualReviewContract();
        for (const comparison of evidence.comparisons) {
            const platform = comparison.page.platform;
            Object.assign(
                comparison.referenceRender,
                contract.artifactIdentity(
                    path.join(TRAILPOST_FIXTURES, `approved-${platform}.png`),
                ),
            );
            Object.assign(
                comparison.actualRender,
                contract.artifactIdentity(
                    path.join(TRAILPOST_FIXTURES, `corrected-${platform}.png`),
                ),
            );
            comparison.observations.actions =
                'Start adventure and How to play match their scoped approved reference.';
            comparison.observations.artwork =
                'Mountain landscape, trail and rider restored; faulty text card omitted all three.';
            comparison.application = this.scope.expectedApplication;
            if (this.stage === 'pr')
                comparison.actualRender.inputSha256 = contract.artifactIdentity(
                    path.join(path.dirname(this.prAnchor), 'visual-application.json'),
                ).sha256;
        }
        return evidence;
    }

    manifest(): void {
        fs.mkdirSync(path.dirname(this.prAnchor), { recursive: true });
        fs.writeFileSync(
            path.join(path.dirname(this.prAnchor), 'visual-application.json'),
            JSON.stringify({
                headSha: this.head,
                dirty: false,
                application: this.scope.expectedApplication,
                inputs: [
                    new VisualReviewContract().artifactIdentity(path.join(this.root, 'screen.ts')),
                ],
            }),
        );
    }

    async implementation(): Promise<void> {
        this.currentActor = 'mock-author';
        expect((await this.brief()).error).toBe('');
        expect((await this.verdict('engineering')).error).toBe('');
        const configured = JSON.parse(
            fs.readFileSync(path.join(this.root, 'webpieces.config.json'), 'utf8'),
        );
        if (
            configured.commands['start-work'].checklists.some(
                (entry: { id: string }): boolean => entry.id === 'engineering-extra',
            )
        )
            expect(
                (await this.verdict('engineering-extra', 'green', 'mock-engineering')).error,
            ).toBe('');
        expect((await this.verdict('visual', 'green', 'mock-ux', this.evidence())).error).toBe('');
        expect((await this.finishDesign()).error).toBe('');
        this.beginImplementation();
        this.manifest();
        this.currentActor = 'mock-author';
        expect((await this.cli('wp-review-upsert-pr', ['gh', '1544'])).error).toBe('');
    }

    async finish(): Promise<CliResult> {
        this.currentActor = 'mock-author';
        return this.cli('wp-finish-upsert-pr', ['gh', '1544']);
    }

    publishing(): void {
        fs.writeFileSync(
            this.prAnchor,
            JSON.stringify({
                agent: 'fixture',
                model: 'external-mock',
                title: 'Independent visual fixture',
                summary: 'Fixes #1544\n\nValidate paired composition.',
                addressesIssues: [{ url: this.scope.source.url, closesIssue: true }],
                riskScore: 10,
                riskLevel: 'green',
            }),
        );
        const git = this.feature.git;
        git.respondToPrefix(['diff'], (call: ProcessCallDto): GitResultDto => {
            if (call.args.some((argument: string): boolean => argument.includes('..')))
                return git.ok(
                    call.args.includes('--name-only')
                        ? 'screen.ts\n'
                        : 'diff --git a/screen.ts b/screen.ts\n+export const actual=2;\n',
                );
            return this.repo.answer(call);
        });
        git.respondToPrefix(['ls-remote'], git.fail(2));
        git.respondToPrefix(['push'], git.ok());
        git.respond(['remote', 'get-url', 'origin'], git.ok('git@github.com:example/repo.git'));
        const gh = this.feature.processes;
        gh.respondToPrefix('gh', ['pr', 'list'], gh.ok(''));
        gh.respondToPrefix(
            'gh',
            ['pr', 'view'],
            gh.ok('77\thttps://github.com/example/repo/pull/77\n'),
        );
        gh.respondToPrefix('gh', ['pr', 'create'], (call: ProcessCallDto): ProcessResultDto => {
            this.publishedBodies.push(
                fs.readFileSync(call.args[call.args.indexOf('--body-file') + 1], 'utf8'),
            );
            return gh.ok();
        });
        gh.respondToPrefix('gh', ['pr', 'edit'], gh.ok());
        gh.respondToPrefix(
            'gh',
            ['api', 'graphql'],
            gh.ok('76\thttps://github.com/example/repo\n'),
        );
        gh.respondToPrefix('gh', ['api', '--paginate'], gh.ok(''));
        gh.respondToPrefix('gh', ['api', '--method'], (call: ProcessCallDto): ProcessResultDto => {
            const input = call.args[call.args.indexOf('--input') + 1];
            if (input) this.publishedBodies.push(fs.readFileSync(input, 'utf8'));
            return gh.ok();
        });
        gh.respondToPrefix(
            'gh',
            ['api', 'repos/{owner}/{repo}', '--jq'],
            gh.ok('PR_TITLE\tPR_BODY\ttrue\n'),
        );
    }

    async repair(): Promise<CliResult> {
        this.repo.write('screen.ts', 'export const actual=2; // corrected final composition');
        this.head = this.repo.commitAll('repair actual composition');
        this.manifest();
        this.currentActor = 'mock-author';
        return this.cli(
            'wp-write-review-fixes',
            [],
            JSON.stringify({
                agent: 'fixture',
                model: 'mock author',
                responses: [
                    {
                        checklistId: 'visual',
                        resolution:
                            'Restored illustrated scene, app shell, hierarchy and both actions; recaptured corrected final render for independent validation.',
                        files: ['screen.ts'],
                    },
                ],
            }),
        );
    }

    async sanctionedUpdate(): Promise<CliResult> {
        // Script a clean, no-delta squash update: the externally visible final tree/branch stays the same.
        const git = this.feature.git;
        git.respondToPrefix(['fetch'], git.ok());
        git.respondToPrefix(['show-ref'], git.fail(1));
        git.respondToPrefix(['checkout'], git.ok());
        git.respondToPrefix(['branch', '-D'], git.ok());
        git.respondToPrefix(['branch', '-m'], git.ok());
        git.respondToPrefix(['merge', '--squash'], git.ok());
        git.respondToPrefix(['diff-index'], git.ok());
        git.respondToPrefix(['log'], git.ok());
        git.respondToPrefix(['rev-list'], git.ok('0\n'));
        git.respondToPrefix(['rev-parse', '--short'], git.ok(this.repo.headSha().slice(0, 8)));
        git.respond(['rev-parse', 'dean/1544-fixture'], git.ok(this.repo.headSha()));
        git.respond(['rev-parse', 'origin/main'], git.ok(this.repo.headSha()));
        git.respond(['merge-base', 'origin/main', 'HEAD'], git.ok(this.repo.headSha()));
        this.feature.processes.respondToPrefix('gh', ['pr', 'list'], this.feature.processes.ok(''));
        this.currentActor = 'mock-author';
        return this.cli('wp-start-upsert-pr', []);
    }
}
