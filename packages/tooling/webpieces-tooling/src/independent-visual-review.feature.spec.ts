import 'reflect-metadata';
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VisualComparison, VisualDecision, VisualReviewContract } from '@webpieces/rules-config';
import { specTempDirs } from '@webpieces/tooling-testkit';
import { CapturedOutput, PrGateFeature } from '../../pr-gate/src/__tests__/feature-harness';
import {
    IndependentVisualFixture,
    TRAILPOST_FIXTURES,
} from './__tests__/independent-visual-fixture';

let f: IndependentVisualFixture;
let capture: CapturedOutput;
beforeEach(async () => {
    // These specs model a run with no Claude transcripts. Run from inside Claude Code, the inherited
    // CLAUDE_CODE_SESSION_ID would send finish's provenance check looking for that live session's
    // transcripts under the isolated HOME, where there are none — so the run must not inherit it.
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', '');
    capture = CapturedOutput.start();
    f = new IndependentVisualFixture(await PrGateFeature.create());
    f.select();
});
afterEach(() => {
    capture.stop();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
});

describe('client-selected independent visual acceptance through hook and CLI', () => {
    it.each(['screen.ts', 'webpieces.config.json'])(
        'keeps nonopted %s edits and publication usable with corrupt optional telemetry',
        async (file: string) => {
            f.writeConfig(false);
            const authors = path.join(
                path.dirname(f.stamp.stampPath(f.root, 'visual')),
                'authors-gh-1544.json',
            );
            fs.mkdirSync(path.dirname(authors), { recursive: true });
            fs.writeFileSync(authors, '{corrupt external observation');
            const event = f.adapter.toEvent(
                {
                    tool_name: 'apply_patch',
                    tool_input: {
                        command: `*** Begin Patch\n*** Update File: ${path.join(f.root, file)}\n@@\n-old\n+new\n*** End Patch`,
                    },
                    session_id: 'mock-harness-session',
                    agent_id: 'mock-author',
                    cwd: f.root,
                },
                f.root,
            );
            expect((): void => f.stamper.observeEdit(event, f.root)).not.toThrow();
            expect((await f.brief()).error).toBe('');
            expect((await f.verdict('visual')).error).toBe('');
            expect((await f.finishDesign()).error).toBe('');
            f.beginImplementation();
            f.currentActor = 'mock-author';
            expect((await f.cli('wp-review-upsert-pr', ['gh', '1544'])).error).toBe('');
            expect((await f.verdict('visual')).error).toBe('');
            f.publishing();
            expect((await f.finish()).error).toBe('');
            expect(fs.readFileSync(authors, 'utf8')).toBe('{corrupt external observation');
        },
    );
    it('allows config repair but refuses selected source edits and publication after current opt-out with corrupt author state', async () => {
        await f.implementation();
        await f.verdict('engineering');
        await f.verdict('visual', 'green', 'mock-ux', f.evidence());
        f.writeConfig(false);
        const authors = path.join(
            path.dirname(f.stamp.stampPath(f.root, 'visual')),
            'authors-gh-1544.json',
        );
        fs.writeFileSync(authors, 'null');
        const event = f.adapter.toEvent(
            {
                tool_name: 'apply_patch',
                tool_input: {
                    command: `*** Begin Patch\n*** Update File: ${path.join(f.root, 'webpieces.config.json')}\n@@\n-old\n+new\n*** End Patch`,
                },
                session_id: 'mock-harness-session',
                agent_id: 'mock-author',
                cwd: f.root,
            },
            f.root,
        );
        expect((): void => f.stamper.observeEdit(event, f.root)).not.toThrow();
        const sourceEvent = f.adapter.toEvent(
            {
                tool_name: 'apply_patch',
                tool_input: {
                    command: `*** Begin Patch\n*** Update File: ${path.join(f.root, 'screen.ts')}\n@@\n-old\n+new\n*** End Patch`,
                },
                session_id: 'mock-harness-session',
                agent_id: 'mock-author',
                cwd: f.root,
            },
            f.root,
        );
        expect((): void => f.stamper.observeEdit(sourceEvent, f.root)).toThrow(
            'Invalid author identity state',
        );
        f.publishing();
        expect((await f.finish()).error).toContain('Invalid author identity state');
        expect(fs.readFileSync(authors, 'utf8')).toBe('null');
    });
    it.each(['{', 'null', '[]', '42'])(
        'reports contextual malformed application manifest %s through submission',
        async (bytes: string) => {
            await f.brief();
            await f.verdict('engineering');
            await f.verdict('visual', 'green', 'mock-ux', f.evidence());
            await f.finishDesign();
            f.beginImplementation();
            const file = path.join(path.dirname(f.prAnchor), 'visual-application.json');
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, bytes);
            f.currentActor = 'mock-author';
            await f.cli('wp-review-upsert-pr', ['gh', '1544']);
            const result = await f.verdict('visual', 'green', 'mock-ux', f.evidence());
            expect(result.code).toBe(1);
            expect(result.error).toContain('Invalid JSON artifact:');
            expect(result.error).toContain('visual-application-round1-visual.json');
        },
    );
    it.each(['null', '42', '[]', '"primitive"'])(
        'reports invalid runtime artifact %s through submission',
        async (bytes: string) => {
            await f.brief();
            await f.verdict('engineering');
            await f.verdict('visual', 'green', 'mock-ux', f.evidence());
            await f.finishDesign();
            f.beginImplementation();
            f.manifest();
            const file = path.join(path.dirname(f.prAnchor), 'visual-application.json');
            const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
            manifest.inputs = [JSON.parse(bytes)];
            fs.writeFileSync(file, JSON.stringify(manifest));
            f.currentActor = 'mock-author';
            await f.cli('wp-review-upsert-pr', ['gh', '1544']);
            const result = await f.verdict('visual', 'green', 'mock-ux', f.evidence());
            expect(result.code).toBe(1);
            expect(result.error).toContain('Invalid application artifact in');
            expect(result.error).toContain('visual-application-round1-visual.json');
        },
    );
    it.each(['{', 'null', '[]', '42'])(
        'reports malformed historical policy state %s through submission',
        async (bytes: string) => {
            await f.implementation();
            const evidence = f.evidence();
            const file = path.join(path.dirname(f.prAnchor), 'review-selection-round1.json');
            fs.writeFileSync(file, bytes);
            const result = await f.verdict('visual', 'green', 'mock-ux', evidence);
            expect(result.code).toBe(1);
            expect(result.error).toContain(`Invalid JSON artifact: ${file}`);
        },
    );
    it.each(['{', 'null', '{}', '42', '[null]'])(
        'reports malformed observed author state %s through briefing',
        async (bytes: string) => {
            const file = path.join(
                path.dirname(f.stamp.stampPath(f.root, 'visual')),
                'authors-gh-1544.json',
            );
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, bytes);
            const result = await f.brief();
            expect(result.code).toBe(1);
            expect(result.error).toContain(`Invalid author identity state: ${file}`);
        },
    );
    it.each(['null', '42', '[]'])(
        'refuses malformed expected application %s before briefing',
        async (bytes: string) => {
            Reflect.set(f.scope, 'expectedApplication', JSON.parse(bytes));
            f.saveExpected();
            expect((await f.brief()).error).toContain('Invalid expectedApplication in');
        },
    );
    it.each(['shell', 'globalStyles', 'assets'])(
        'refuses malformed expected %s artifact before briefing',
        async (field: string) => {
            Reflect.set(f.scope.expectedApplication!, field, field === 'shell' ? null : [null]);
            f.saveExpected();
            expect((await f.brief()).error).toContain('Invalid application artifact in');
        },
    );
    it('normalizes the same Codex context across main-session and child-agent transport', async () => {
        f.currentSession = 'same-codex-context';
        f.currentActor = '';
        await f.brief();
        f.currentSession = 'parent-session';
        expect(
            (await f.verdict('visual', 'green', 'same-codex-context', f.evidence())).error,
        ).toContain('implementation author');
    });
    it('normalizes a child Codex reviewer that resumes as the implementation main session', async () => {
        await f.brief();
        await f.verdict('engineering');
        await f.verdict('visual', 'green', 'mock-ux', f.evidence());
        await f.finishDesign();
        f.beginImplementation();
        f.manifest();
        f.currentSession = 'mock-ux';
        f.currentActor = '';
        expect((await f.cli('wp-review-upsert-pr', ['gh', '1544'])).error).toBe('');
        f.currentSession = 'parent-session';
        expect((await f.verdict('visual', 'green', 'mock-ux', f.evidence())).error).toContain(
            'implementation author',
        );
    });
    it('scopes Claude session-local child identities rather than colliding across parent sessions', async () => {
        f.currentHarness = 'claude-code';
        f.currentActor = 'local-child';
        f.currentSession = 'claude-author-session';
        await f.brief();
        f.currentSession = 'claude-review-session';
        expect((await f.verdict('visual', 'green', 'local-child', f.evidence())).error).toBe('');
    });
    it('keeps clientA grouped non-GUI workflows usable with one identity and two verdicts', async () => {
        f.writeConfig(false);
        const file = path.join(f.root, 'webpieces.config.json');
        const config = JSON.parse(fs.readFileSync(file, 'utf8'));
        for (const stage of ['start-work', 'pr-gate'])
            config.commands[stage].checklists.push({
                id: 'engineering',
                doc: '.claude/review/visual.md',
                required: true,
            });
        fs.writeFileSync(file, JSON.stringify(config));
        await f.brief();
        await f.verdict('engineering', 'green', 'mock-grouped');
        await f.verdict('visual', 'green', 'mock-grouped');
        expect((await f.finishDesign()).error).toBe('');
        f.beginImplementation();
        f.currentActor = 'mock-author';
        expect((await f.cli('wp-review-upsert-pr', ['gh', '1544'])).error).toBe('');
        expect((await f.verdict('engineering', 'green', 'mock-grouped')).error).toBe('');
        expect((await f.verdict('visual', 'green', 'mock-grouped')).error).toBe('');
        f.publishing();
        expect((await f.finish()).error).toBe('');
        expect(f.publishedBodies.join('\n')).toContain(
            '1 distinct authenticated reviewer agent(s); 2 checklist verdict(s)',
        );
    });
    it('refuses PR selected-group cap conflict before running the expensive build edge', async () => {
        await f.brief();
        await f.verdict('engineering');
        await f.verdict('visual', 'green', 'mock-ux', f.evidence());
        await f.finishDesign();
        f.beginImplementation();
        f.manifest();
        const file = path.join(f.root, 'webpieces.config.json');
        const config = JSON.parse(fs.readFileSync(file, 'utf8'));
        config.commands['pr-gate'].reviewerAgents = 1;
        fs.writeFileSync(file, JSON.stringify(config));
        f.currentActor = 'mock-author';
        expect((await f.cli('wp-review-upsert-pr', ['gh', '1544'])).error).toContain(
            'require 2 distinct contexts',
        );
        expect(
            f.feature.processes
                .commandLines()
                .some((command: string): boolean => command.includes('fixture build')),
        ).toBe(false);
    });
    it('cannot replace authenticated dedicated reviewer identity with agent/model labels', async () => {
        await f.brief();
        f.deliverHooks = false;
        expect((await f.verdict('visual', 'green', 'mock-ux', f.evidence())).error).toMatch(
            /identity|stamp|harness/,
        );
    });
    it('reports TWO actual identities separately from THREE checklist verdicts', async () => {
        const file = path.join(f.root, 'webpieces.config.json');
        const config = JSON.parse(fs.readFileSync(file, 'utf8'));
        for (const stage of ['start-work', 'pr-gate'])
            config.commands[stage].checklists.push({
                id: 'engineering-extra',
                doc: '.claude/review/visual.md',
                required: true,
            });
        fs.writeFileSync(file, JSON.stringify(config));
        await f.implementation();
        await f.verdict('engineering');
        await f.verdict('engineering-extra', 'green', 'mock-engineering');
        await f.verdict('visual', 'green', 'mock-ux', f.evidence());
        f.publishing();
        expect((await f.finish()).error).toBe('');
        expect(f.publishedBodies.join('\n')).toContain(
            '2 distinct authenticated reviewer agent(s); 3 checklist verdict(s)',
        );
    });
    it('keeps inaccessible required composition visible as incomplete rather than reclassifying it', async () => {
        f.scope.references[0].availability = 'inaccessible';
        f.scope.references[0].reason = 'Approved source temporarily inaccessible';
        f.scope.references[0].sourcePath = path.join(f.root, 'missing-approved.html');
        f.saveExpected();
        expect((await f.brief()).error).toBe('');
        expect((await f.verdict('visual', 'green', 'mock-ux', f.evidence())).error).toContain(
            'inaccessible',
        );
        expect((await f.verdict('visual', 'red')).error).toBe('');
    });
    it('preserves author-only final ORANGE for a historically unselected client after new policy selection', async () => {
        f.writeConfig(false);
        await f.brief();
        await f.verdict('visual', 'orange');
        f.select(2);
        expect((await f.finishDesign()).error).toBe('');
        const receipt = JSON.parse(
            fs.readFileSync(path.join(f.dir, 'review-selection-round1.json'), 'utf8'),
        );
        expect(receipt.reviewPolicies).toEqual({});
        expect(receipt.evidenceContracts).toEqual({});
    });
    it('diagnoses missing actual author-hook delivery without fabricating provenance', async () => {
        f.deliverHooks = false;
        expect((await f.brief()).error).toContain('fresh author-context hook stamp');
    });
    it('allows reviewer-created temporary verdict file but rejects actual in-worktree source authorship', async () => {
        await f.implementation();
        await f.verdict('engineering');
        const temporary = path.join(specTempDirs.makeReal('wp-reviewer-input-'), 'verdict.json');
        const payload = {
            tool_name: 'apply_patch',
            tool_input: {
                command: `*** Begin Patch\n*** Add File: ${temporary}\n+review input\n*** End Patch`,
            },
            session_id: 'mock-harness-session',
            agent_id: 'mock-ux',
            agent_type: 'default',
            cwd: f.root,
        };
        const event = f.adapter.toEvent(payload, f.root);
        expect(event.files.length).toBe(1);
        f.stamper.observeEdit(event, f.root);
        fs.writeFileSync(
            temporary,
            JSON.stringify({
                id: 'visual',
                status: 'green',
                agent: 'fixture',
                model: 'mock harness',
                output: 'Inspected complete paired renders',
                visualEvidence: f.evidence(),
            }),
        );
        f.currentActor = 'mock-ux';
        expect(
            (await f.cli('wp-write-review', ['--checklist', 'visual', '--file', temporary])).error,
        ).toBe('');
        f.publishing();
        expect((await f.finish()).error).toBe('');
    });
    it('treats an observed source edit as authorship, not an independent reviewer', async () => {
        await f.implementation();
        const source = path.join(f.root, 'screen.ts');
        const event = f.adapter.toEvent(
            {
                tool_name: 'apply_patch',
                tool_input: {
                    command: `*** Begin Patch\n*** Update File: ${source}\n@@\n-export const actual=1;\n+export const actual=2;\n*** End Patch`,
                },
                session_id: 'mock-harness-session',
                agent_id: 'mock-ux',
                agent_type: 'default',
                cwd: f.root,
            },
            f.root,
        );
        f.stamper.observeEdit(event, f.root);
        fs.writeFileSync(source, 'export const actual=2;');
        expect((await f.verdict('visual', 'green', 'mock-ux', f.evidence())).error).toContain(
            'implementation author',
        );
    });
    it('does not carry unrelated-branch authorship into this task', async () => {
        await f.implementation();
        f.repo.checkoutNewBranch('dean/unrelated-task');
        const event = f.adapter.toEvent(
            {
                tool_name: 'apply_patch',
                tool_input: {
                    command: `*** Begin Patch\n*** Add File: ${path.join(f.root, 'unrelated.ts')}\n+unrelated\n*** End Patch`,
                },
                session_id: 'mock-harness-session',
                agent_id: 'mock-ux',
                cwd: f.root,
            },
            f.root,
        );
        f.stamper.observeEdit(event, f.root);
        f.repo.checkoutNewBranch('dean/1544-fixture');
        expect((await f.verdict('visual', 'green', 'mock-ux', f.evidence())).error).toBe('');
    });
    it('preserves nonopted grouped non-GUI publication through current policy changes and repeated updates', async () => {
        f.writeConfig(false);
        await f.brief();
        expect((await f.verdict('visual')).error).toBe('');
        expect((await f.finishDesign()).error).toBe('');
        f.beginImplementation();
        f.currentActor = 'mock-author';
        expect((await f.cli('wp-review-upsert-pr', ['gh', '1544'])).error).toBe('');
        expect((await f.verdict('visual')).error).toBe('');
        const file = path.join(path.dirname(f.prAnchor), 'review-round1-visual.json');
        const original = fs.readFileSync(file, 'utf8');
        f.select(2);
        vi.stubEnv('TMPDIR', specTempDirs.makeReal('wp-isolated-sweep-'));
        for (let update = 0; update < 2; update++) {
            f.currentActor = 'mock-author';
            f.repo.commitAll('sanctioned config update');
            expect((await f.sanctionedUpdate()).code).toBeNull();
            expect((await f.cli('wp-review-upsert-pr', ['gh', '1544'])).error).toBe('');
            expect(fs.readFileSync(file, 'utf8')).toBe(original);
        }
        f.publishing();
        expect((await f.finish()).error).toBe('');
    });
    it('preserves selected continuation under current opt-out and repeated sanctioned updates', async () => {
        await f.implementation();
        await f.verdict('engineering');
        await f.verdict('visual', 'green', 'mock-ux', f.evidence());
        const file = path.join(path.dirname(f.prAnchor), 'review-round1-visual.provenance.json');
        const original = fs.readFileSync(file, 'utf8');
        f.writeConfig(false);
        vi.stubEnv('TMPDIR', specTempDirs.makeReal('wp-isolated-sweep-'));
        for (let update = 0; update < 2; update++) {
            f.repo.commitAll('sanctioned current policy update');
            f.currentActor = 'mock-author';
            expect((await f.sanctionedUpdate()).code).toBeNull();
            expect((await f.cli('wp-review-upsert-pr', ['gh', '1544'])).error).toBe('');
            expect(fs.readFileSync(file, 'utf8')).toBe(original);
        }
        f.publishing();
        expect((await f.finish()).error).toBe('');
    });
    it('refuses altered application source after a positive comparison without relabeling old evidence', async () => {
        await f.implementation();
        await f.verdict('engineering');
        await f.verdict('visual', 'green', 'mock-ux', f.evidence());
        f.repo.write('screen.ts', 'export const actual=99; // later altered UI');
        f.repo.commitAll('later altered runtime');
        expect((await f.finish()).error).toMatch(/hash mismatch|existing review/);
        expect(f.publishedBodies).toEqual([]);
    });
    it('refuses persisted visual tampering and original assignment-policy tampering at finish', async () => {
        await f.implementation();
        await f.verdict('engineering');
        await f.verdict('visual', 'green', 'mock-ux', f.evidence());
        const dir = path.dirname(f.prAnchor);
        const file = path.join(dir, 'review-round1-visual.json');
        const original = fs.readFileSync(file, 'utf8');
        const verdict = JSON.parse(original);
        verdict.visualEvidence.comparisons.pop();
        fs.writeFileSync(file, JSON.stringify(verdict));
        expect((await f.finish()).code).toBe(1);
        fs.writeFileSync(file, original);
        for (const name of ['review-stage.json', 'review-selection-round1.json']) {
            const target = path.join(dir, name);
            const receipt = JSON.parse(fs.readFileSync(target, 'utf8'));
            receipt.reviewPolicies = {};
            fs.writeFileSync(target, JSON.stringify(receipt));
        }
        expect((await f.finish()).error).toContain('differs from independent provenance');
    });
    it('accepts focused independent correction within the original finite budget, carrying engineering', async () => {
        await f.implementation();
        await f.verdict('engineering');
        await f.verdict('visual', 'red');
        const engineering = fs.readFileSync(
            path.join(path.dirname(f.prAnchor), 'review-round1-engineering.json'),
            'utf8',
        );
        expect((await f.repair()).error).toBe('');
        expect((await f.finish()).code).toBe(1);
        expect((await f.cli('wp-review-upsert-pr', ['gh', '1544'])).error).toBe('');
        const receipt = JSON.parse(
            fs.readFileSync(path.join(path.dirname(f.prAnchor), 'review-stage.json'), 'utf8'),
        );
        expect(receipt.round).toBe(2);
        expect(receipt.reviewersBriefed).toEqual(['visual']);
        expect(receipt.maxReviewerRounds).toBe(2);
        expect((await f.verdict('visual', 'green', 'mock-ux', f.evidence())).error).toBe('');
        expect(
            fs.readFileSync(
                path.join(path.dirname(f.prAnchor), 'review-round1-engineering.json'),
                'utf8',
            ),
        ).toBe(engineering);
        f.publishing();
        expect((await f.finish()).error).toBe('');
        expect(f.publishedBodies.join('\n')).toContain('independent');
    });
    it('keeps final PR ORANGE incomplete after real author fixes and current policy opt-out', async () => {
        f.select(1);
        await f.implementation();
        await f.verdict('engineering');
        await f.verdict('visual', 'orange');
        expect((await f.repair()).error).toBe('');
        f.writeConfig(false);
        const result = await f.finish();
        expect(result.error).toContain('INCOMPLETE independent visual acceptance');
        expect(f.publishedBodies).toEqual([]);
    });
    it.each([true, false])(
        'rejects shared identity in either submission order (%s)',
        async (uxFirst: boolean) => {
            await f.brief();
            const first = uxFirst ? 'visual' : 'engineering';
            const second = uxFirst ? 'engineering' : 'visual';
            expect(
                (
                    await f.verdict(
                        first,
                        'green',
                        'mock-shared',
                        first === 'visual' ? f.evidence() : undefined,
                    )
                ).code,
            ).toBeNull();
            expect(
                (
                    await f.verdict(
                        second,
                        'green',
                        'mock-shared',
                        second === 'visual' ? f.evidence() : undefined,
                    )
                ).error,
            ).toContain('shares reviewer identity');
            expect((await f.finishDesign()).code).toBe(1);
        },
    );
    it('rejects actual implementation-author context even when a harness subagent', async () => {
        await f.brief();
        expect((await f.verdict('visual', 'green', 'mock-author', f.evidence())).error).toContain(
            'implementation author',
        );
    });
    it('diagnoses selected groups above cap before build or merge work', async () => {
        f.select(2, 1);
        expect((await f.brief()).error).toContain('require 2 distinct contexts');
        expect(f.feature.processes.commandLines()).toEqual([]);
    });
    it('generates dedicated grouping, rendered composition and bounded closure instructions', async () => {
        await f.brief();
        const text = fs.readFileSync(
            path.join(f.dir, 'instructions/visual.instructions.md'),
            'utf8',
        );
        for (const phrase of [
            'DEDICATED',
            'INDEPENDENT repair acceptance',
            'BODY AND EVERY COMMENT',
            'Raw/truncated HTML',
            'browser and mobile',
        ])
            expect(text).toContain(phrase);
    });
    it('briefs expected application inventory in design and PR separately from runtime capture', async () => {
        await f.implementation();
        const expected = f.scope.expectedApplication!;
        expect(expected.shell.path).not.toBe('');
        expect(expected.shell.sha256).toMatch(/^[a-f0-9]{64}$/);
        expect(expected.globalStyles).not.toHaveLength(0);
        expect(expected.assets).not.toHaveLength(0);
        expect(expected.sourcePaths).not.toHaveLength(0);
        const design = fs.readFileSync(
            path.join(f.dir, 'instructions/visual.instructions.md'),
            'utf8',
        );
        const pr = fs.readFileSync(
            path.join(path.dirname(f.prAnchor), 'instructions/visual.instructions.md'),
            'utf8',
        );
        for (const text of [design, pr]) {
            expect(text).toContain(
                `Expected application shell/style/asset/source inventory: ${JSON.stringify(expected)}.`,
            );
            expect(text).toContain('expected inventory is not actual runtime evidence');
        }
        const frozen = JSON.parse(
            fs.readFileSync(new VisualReviewContract().frozenPath(f.prAnchor, 'visual', 1), 'utf8'),
        );
        expect(frozen.applicationManifest.path).toContain('visual-application');
        expect(frozen.applicationManifest.sha256).toMatch(/^[a-f0-9]{64}$/);
        expect(pr).toContain(
            `Actual implementation runtime capture manifest artifact: ${JSON.stringify(frozen.applicationManifest)}.`,
        );
        expect(design).not.toContain('Actual implementation runtime capture manifest artifact:');
        expect(design).not.toContain('actualRender.inputSha256 must match');
    });
    it.each(['mobile', 'browser'])('refuses missing actual %s pair', async (platform: string) => {
        await f.implementation();
        const evidence = f.evidence();
        evidence.comparisons = evidence.comparisons.filter(
            (entry: VisualComparison): boolean => entry.page.platform !== platform,
        );
        expect((await f.verdict('visual', 'green', 'mock-ux', evidence)).error).toContain(
            'EVERY approved',
        );
        expect((await f.finish()).code).toBe(1);
    });
    it('refuses a second browser reference omitted from BOTH scope and verdict', async () => {
        const ref = structuredClone(f.scope.references[0]);
        ref.id = 'browser-second';
        f.scope.references.push(ref);
        f.saveExpected();
        f.scope.references.pop();
        f.saveScope();
        expect((await f.brief()).error).toContain('client-authoritative expected inventory');
    });
    it('retains illustrated-vs-plain-card exercise and refuses incomplete comparison', async () => {
        expect(
            fs
                .readFileSync(path.join(TRAILPOST_FIXTURES, 'approved-mobile.png'))
                .equals(fs.readFileSync(path.join(TRAILPOST_FIXTURES, 'faulty-mobile.png'))),
        ).toBe(false);
        await f.implementation();
        expect((await f.verdict('engineering')).code).toBeNull();
        expect((await f.verdict('visual')).error).toContain('visualEvidence');
        expect((await f.verdict('visual', 'red')).code).toBeNull();
        expect((await f.finish()).code).toBe(1);
    });
    it.each(['source-only', 'theme-only'])(
        'refuses %s as composition comparison',
        async (kind: string) => {
            await f.implementation();
            const evidence = f.evidence();
            if (kind === 'source-only')
                Object.assign(
                    evidence.comparisons[0].referenceRender,
                    f.artifact(
                        'embedded.html',
                        '<html><img src="data:image/png;base64,truncated"></html>',
                    ),
                );
            else evidence.comparisons = [];
            expect((await f.verdict('visual', 'green', 'mock-ux', evidence)).error).toMatch(
                /Rendered image required|EVERY approved/,
            );
        },
    );
    it.each(['shell', 'sourceHash', 'imageHash', 'styles', 'asset'])(
        'refuses wrong application %s',
        async (field: string) => {
            await f.implementation();
            const evidence = structuredClone(f.evidence());
            const c = evidence.comparisons[0];
            if (field === 'shell') c.application!.shellId = 'foreign-shell';
            if (field === 'sourceHash') c.actualRender.inputSha256 = 'f'.repeat(64);
            if (field === 'imageHash') c.actualRender.sha256 = 'f'.repeat(64);
            if (field === 'styles') c.application!.globalStyles = [];
            if (field === 'asset') c.application!.assets[0].sha256 = 'f'.repeat(64);
            expect((await f.verdict('visual', 'green', 'mock-ux', evidence)).code).toBe(1);
        },
    );
    it('final selected ORANGE cannot finish design by author certification', async () => {
        f.select(1);
        await f.brief();
        await f.verdict('engineering');
        await f.verdict('visual', 'orange');
        expect((await f.finishDesign()).error).toContain(
            'Incomplete independent visual acceptance',
        );
        expect(fs.existsSync(path.join(f.dir, 'visual-design-resolved.json'))).toBe(false);
    });
    it('accepts complete independent paired design with scoped human exception structurally', async () => {
        const d = new VisualDecision();
        d.id = 'approved-copy';
        d.referenceIds = ['browser'];
        d.attributes = ['copy'];
        d.conflict = 'Delivery copy differs from reusable theme demo';
        d.resolution = 'Use ticket-specific narrative';
        d.approvalUrl = f.scope.source.url + '#issuecomment-1';
        f.scope.decisions.push(d);
        f.saveExpected();
        await f.implementation();
        expect((await f.verdict('engineering')).code).toBeNull();
        expect((await f.verdict('visual', 'green', 'mock-ux', f.evidence())).error).toBe('');
        f.publishing();
        const published = await f.finish();
        expect(published.error).toBe('');
        expect(published.code).toBeNull();
        expect(f.publishedBodies.join('\n')).toContain(
            '2 distinct authenticated reviewer agent(s); 2 checklist verdict(s)',
        );
    });
});
