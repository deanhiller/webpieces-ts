import 'reflect-metadata';
import { expect, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { specTempDirs } from '@webpieces/tooling-testkit';
import { ReviewIdentityStamp, ReviewIdentityStampService } from '@webpieces/repo-workflow-core';
import {
    FrozenVisualReview,
    ReviewJsonService,
    VisualArtifact,
    VisualComparison,
    VisualPage,
    VisualReference,
    VisualRender,
    VisualReviewContract,
    VisualReviewEvidence,
    VisualReviewScope,
} from '@webpieces/rules-config';
import { ScriptedRepo } from './scripted-repo';
import { PrGateFeature } from './feature-harness';
import { RepoConfigFixture } from '../scripts/workflow/repo-config-testkit';
import { PrGateCliApp } from '../scripts/pr-gate-cli-app';
import {
    PrGateCliExit,
    PrGateCliInvocation,
    PrGateCliOutput,
    PrGateCliStdin,
} from '../scripts/pr-gate-cli-invocation';

class Input extends PrGateCliStdin {
    constructor(private readonly body: string) {
        super();
    }
    override read(): string {
        return this.body;
    }
}
class Output extends PrGateCliOutput {
    text = '';
    override write(value: string): void {
        this.text += value;
    }
}
class Exit extends PrGateCliExit {
    code: number | null = null;
    override exit(value: number): void {
        this.code = value;
    }
}
class Result {
    constructor(
        readonly out: string,
        readonly error: string,
        readonly code: number | null,
    ) {}
}

/** Whole shipped application DAG; only external process/clock/machine edges are rebound. */
export class VisualFixture {
    readonly root = specTempDirs.makeReal('wp-visual-');
    readonly dir = path.join(this.root, '.webpieces/design-review/dean-1544-fixture');
    readonly scope = new VisualReviewScope();
    readonly featureName = 'dean-1544-fixture';
    readonly reviewJson = new ReviewJsonService();
    get prAnchor(): string {
        return this.reviewJson.summaryJsonPath(this.root, this.featureName);
    }
    readonly image = path.join(this.root, 'render.png');
    readonly stamp = new ReviewIdentityStampService();
    readonly repo: ScriptedRepo;
    stage: 'design' | 'pr' = 'design';
    head = '';
    constructor(readonly feature: PrGateFeature) {
        this.repo = ScriptedRepo.init(this.root, 'main', this.feature.git);
        this.repo.write('base.ts', 'export const base=1;');
        this.repo.commitAll('base');
        this.repo.checkoutNewBranch('dean/1544-fixture');
        this.feature.git.respondToPrefix(['config'], this.feature.git.ok());
        this.feature.git.respond(['status', '--porcelain'], this.feature.git.ok());
        fs.mkdirSync(this.dir, { recursive: true });
        this.writeImage();
        this.writeConfig();
        this.record('DESIGN');
        fs.writeFileSync(
            path.join(this.dir, 'design.json'),
            JSON.stringify({
                kind: 'bug',
                title: 'Visual design',
                problem: 'p',
                design: 'd',
                testPlan: 't',
                projectsToChange: [],
                filesToChange: [{ path: 'screen.ts', change: 'modify', why: 'w' }],
            }),
        );
        this.scope.source.url = 'https://github.com/example/repo/issues/1544';
        this.scope.source.capturedAt = '2026-12-11T00:00:00Z';
        const capture = {
            url: this.scope.source.url,
            capturedAt: this.scope.source.capturedAt,
            body: 'Approved /tmp/browser.html',
            comments: [
                {
                    url: this.scope.source.url + '#issuecomment-1',
                    body: 'Also approved /tmp/mobile.html',
                },
            ],
            commentCount: 1,
            commentsComplete: true,
        };
        const source = this.artifact('issue.json', JSON.stringify(capture));
        this.scope.source.path = source.path;
        this.scope.source.sha256 = source.sha256;
        for (const platform of ['browser', 'mobile'] as const) {
            const page = new VisualPage();
            page.id = platform;
            page.platform = platform;
            page.screen = 'setup';
            page.state = 'off';
            page.theme = 'dark';
            page.locale = 'en';
            page.width = platform === 'browser' ? 1440 : 390;
            page.height = 844;
            const ref = new VisualReference();
            ref.id = platform;
            ref.locator = `/tmp/${platform}.html`;
            const original = this.artifact(platform + '.html', '<html>' + platform + '</html>');
            ref.sourcePath = original.path;
            ref.sha256 = original.sha256;
            ref.approvalUrl = this.scope.source.url + '#issuecomment-1';
            ref.role = 'approved';
            ref.pageId = page.id;
            this.scope.pages.push(page);
            this.scope.references.push(ref);
        }
        this.saveScope();
    }
    writeImage(): void {
        fs.writeFileSync(
            this.image,
            Buffer.from(
                'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC',
                'base64',
            ),
        );
    }
    record(phase: string): void {
        fs.writeFileSync(
            path.join(this.root, '.git/config'),
            `[wpwork "gh-1544"]\n phase = ${phase}\n kind = bug\n startedAt = 2026-12-11T00:00:00Z\n designDir = ${this.dir}\n[branch "dean/1544-fixture"]\n wpTicket = gh-1544\n`,
        );
    }
    writeConfig(selected = true): void {
        const fixture = new RepoConfigFixture();
        const config = fixture.load();
        // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
        const commands = config['commands'] as Record<string, Record<string, unknown>>;
        const checklist = {
            id: 'visual',
            doc: '.claude/review/visual.md',
            required: true,
            ...(selected ? { evidenceContract: 'visual-v1' } : {}),
        };
        commands['start-work'] = {
            maxDesignRounds: 1,
            designReviewMinFiles: 1,
            reviewerAgents: 1,
            prompts: { common: 'c', bug: 'b', feature: 'f' },
            checklists: [checklist],
        };
        commands['pr-gate']['checklists'] = [checklist];
        commands['pr-gate']['buildCommand'] = 'fixture build';
        commands['pr-gate']['maxReviewerRounds'] = 1;
        fs.mkdirSync(path.join(this.root, '.claude/review'), { recursive: true });
        fs.writeFileSync(path.join(this.root, checklist.doc), 'Visual checklist');
        fixture.writeTo(this.root, config);
    }
    artifact(name: string, text: string): VisualArtifact {
        const file = path.join(this.root, name);
        fs.writeFileSync(file, text);
        const result = new VisualArtifact();
        result.path = file;
        result.sha256 = createHash('sha256').update(text).digest('hex');
        return result;
    }
    saveScope(): void {
        fs.writeFileSync(path.join(this.dir, 'visual-scope.json'), JSON.stringify(this.scope));
    }
    async cli(bin: string, args: string[], stdin = ''): Promise<Result> {
        vi.spyOn(process, 'cwd').mockReturnValue(this.root);
        const out = new Output();
        const error = new Output();
        const exit = new Exit();
        await this.feature.container
            .get(PrGateCliApp)
            .run(new PrGateCliInvocation(bin, args, this.root, new Input(stdin), out, error, exit));
        return new Result(out.text, error.text, exit.code);
    }
    async brief(): Promise<Result> {
        const run = await this.cli('wp-review-design', ['gh', '1544']);
        if (run.code === null)
            this.head = JSON.parse(
                fs.readFileSync(path.join(this.dir, 'review-stage.json'), 'utf8'),
            ).headSha;
        return run;
    }
    render(): VisualRender {
        const result = new VisualRender();
        result.path = this.image;
        result.sha256 = createHash('sha256').update(fs.readFileSync(this.image)).digest('hex');
        result.inputSha256 = 'a'.repeat(64);
        result.fullPage = true;
        result.inspected = true;
        return result;
    }
    evidence(): VisualReviewEvidence {
        const anchor = this.stage === 'design' ? path.join(this.dir, 'design.json') : this.prAnchor;
        const frozen = JSON.parse(
            fs.readFileSync(new VisualReviewContract().frozenPath(anchor, 'visual', 1), 'utf8'),
        ) as FrozenVisualReview;
        const evidence = new VisualReviewEvidence();
        evidence.scopeHash = frozen.scopeHash;
        evidence.stage = this.stage;
        evidence.rationale = 'Independent complete comparison';
        evidence.sourceInventoryVerified = true;
        for (const ref of this.scope.references.filter((ref): boolean => ref.role === 'approved')) {
            const c = new VisualComparison();
            c.referenceId = ref.id;
            c.page = this.scope.pages.find((p): boolean => p.id === ref.pageId)!;
            c.referenceRender = this.render();
            c.referenceRender.inputSha256 = ref.sha256;
            c.actualRender = this.render();
            c.themeReferences = ['shared dark theme rendered'];
            c.fullShell = true;
            c.headSha = this.head;
            c.dirty = frozen.dirty;
            c.globalStyles = ['styles.scss'];
            c.assets = ['artwork.svg'];
            c.fixtureLimitations = 'none';
            for (const key of Object.keys(c.observations))
                Reflect.set(c.observations, key, `Compared ${key}: reference and actual match.`);
            c.decisionIds = this.scope.decisions.map((d): string => d.id);
            evidence.comparisons.push(c);
        }
        return evidence;
    }
    async submit(
        evidence: VisualReviewEvidence | undefined,
        status = 'green',
        id = 'visual',
    ): Promise<Result> {
        this.stamp.write(
            this.root,
            new ReviewIdentityStamp(
                id,
                'codex',
                'sess',
                'independent-reviewer',
                'default',
                this.root,
                new Date().toISOString(),
            ),
        );
        const args = ['--checklist', id];
        if (this.stage === 'design') args.push('--stage', 'design');
        return this.cli(
            'wp-write-review',
            args,
            JSON.stringify({
                id,
                status,
                agent: 'codex',
                model: 'test',
                output: 'Compared complete reference and actual compositions',
                visualEvidence: evidence,
            }),
        );
    }
    async finishDesign(): Promise<Result> {
        return this.cli('wp-finish-design', ['gh', '1544']);
    }
    beginImplementation(): void {
        this.record('IMPLEMENT');
        this.stage = 'pr';
        this.repo.write('screen.ts', 'export const actual=1;');
        this.head = this.repo.commitAll('implementation');
        this.feature.git.respond(
            ['-C', this.root, 'rev-parse', '--short', 'HEAD'],
            this.feature.git.ok(this.head.slice(0, 8) + '\n'),
        );
        this.feature.processes.respondToShell('fixture build', this.feature.processes.exited(0));
    }
    async prBrief(afterDesign?: () => void): Promise<Result> {
        expect((await this.submit(this.evidence())).code).toBeNull();
        expect((await this.finishDesign()).code).toBeNull();
        afterDesign?.();
        this.beginImplementation();
        const run = await this.cli('wp-review-upsert-pr', ['gh', '1544']);
        if (afterDesign !== undefined) return run;
        expect(run.error).toBe('');
        expect(run.code).toBeNull();
        const source = path.join(
            path.dirname(this.prAnchor),
            'instructions/visual.instructions.md',
        );
        fs.copyFileSync(source, path.join(path.dirname(this.prAnchor), 'visual.instructions.md'));
        return run;
    }
}
