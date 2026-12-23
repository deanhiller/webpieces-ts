import { ProcessCallDto, specTempDirs } from '@webpieces/tooling-testkit';
import { ReviewPoolContract } from '@webpieces/rules-config';
import 'reflect-metadata';
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkRecordReader } from '@webpieces/repo-workflow-core';
import { loadAndValidate } from '@webpieces/rules-config';
import { CapturedOutput, PrGateFeature } from '../../pr-gate/src/__tests__/feature-harness';
import { IndependentVisualFixture } from './__tests__/independent-visual-fixture';

let f: IndependentVisualFixture;
let capture: CapturedOutput;
const branch = 'dean/1544-fixture';
beforeEach(async () => {
    // These specs model a run with no Claude transcripts. Run from inside Claude Code, the inherited
    // CLAUDE_CODE_SESSION_ID would send finish's provenance check looking for that live session's
    // transcripts under the isolated HOME, where there are none — so the run must not inherit it.
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', '');
    capture = CapturedOutput.start();
    f = new IndependentVisualFixture(await PrGateFeature.create());
    f.select(1, 1);
    config((commands): void => {
        for (const name of ['start-work', 'pr-gate']) {
            commands[name].uxReview = {
                mode: 'ON',
                onWhileOnBranch: branch,
                reviewerAgents: 1,
                maxReviewerRounds: 2,
            };
            commands[name].checklists.find(
                (entry): boolean => entry.id === 'visual',
            )!.reviewerPool = 'ux';
        }
        commands['start-work'].experiment = Object.assign(new ClientSwitch(), {
            mode: 'ON',
            onWhileOnBranch: branch,
        });
    });
});
afterEach(() => {
    capture.stop();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
});

// External client JSON, exactly as supplied to the real loader and application boundary.
function config(change: (commands: Record<string, ClientStage>) => void): void {
    const file = path.join(f.root, 'webpieces.config.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    change(raw.commands);
    fs.writeFileSync(file, JSON.stringify(raw));
}
function receipt(stage = f.stage): PoolReceipt {
    return JSON.parse(
        fs.readFileSync(
            path.join(stage === 'design' ? f.dir : path.dirname(f.prAnchor), 'review-stage.json'),
            'utf8',
        ),
    );
}

describe('exact original branch experiments and independent pools through shipped CLI DAG', () => {
    it('briefs engineering1 plus UX1 with separate design limits1 and2', async () => {
        const briefing = await f.brief();
        expect(briefing.error).toBe('');
        expect(briefing.out).toContain('engineering 1 / cap 1; UX 1 / cap 1; total 2');
        const r = receipt();
        expect(r.reviewerAgentCap).toBe(1);
        expect(r.maxReviewerRounds).toBe(1);
        expect(r.pools.engineering).toEqual({ agents: 1, limit: 1, round: 1 });
        expect(r.pools.ux).toEqual({ agents: 1, limit: 2, round: 1 });
        expect((await f.verdict('engineering')).error).toBe('');
        expect((await f.verdict('visual', 'red')).error).toBe('');
    });
    it.each(['failure', 'cancellation'])('retries event1 after pre-briefing build %s without spending either pool budget', async (ending: string) => {
        const base = f.repo.answer(new ProcessCallDto('git', ['merge-base', 'main', 'HEAD'], f.root, 'run')).stdout.trim();
        await f.brief();
        await f.verdict('engineering');
        await f.verdict('visual', 'green', 'mock-ux', f.evidence());
        await f.finishDesign();
        f.feature.processes.respondToShell('fixture build', ending === 'failure' ? f.feature.processes.exited(1) : f.feature.processes.killed('SIGTERM'));
        f.beginImplementation();
        f.manifest();
        f.currentActor = 'mock-author';
        expect((await f.cli('wp-review-upsert-pr', ['gh', '1544'])).code).toBe(1);
        const dir = path.dirname(f.prAnchor);
        expect(fs.existsSync(path.join(dir, 'review-stage.json'))).toBe(false);
        expect(fs.existsSync(path.join(dir, 'review-selection-round1.json'))).toBe(false);
        f.repo.write('screen.ts', 'export const actual=2; // fixed build');
        f.head = f.repo.commitAll('repair pre-briefing build failure');
        f.manifest();
        expect((await f.sanctionedUpdate(base)).error).toBe('');
        f.feature.processes.respondToShell('fixture build', f.feature.processes.exited(0));
        expect((await f.cli('wp-review-upsert-pr', ['gh', '1544'])).error).toBe('');
        expect(receipt().round, capture.stdout).toBe(1);
        expect(receipt().pools.engineering).toEqual({ agents: 1, limit: 1, round: 1 });
        expect(receipt().pools.ux).toEqual({ agents: 1, limit: 2, round: 1 });
        expect(receipt().reviewersBriefed).toEqual(['engineering', 'visual']);
        await f.verdict('engineering');
        expect((await f.verdict('visual', 'green', 'mock-ux', f.evidence())).error).toBe('');
        f.publishing();
        expect((await f.finish()).error).toBe('');
    });
    it.each([false, true])('enforces UX-only design/PR with engineering0 and unmatched ordinary=%s', async (unmatched: boolean) => {
        config((commands): void => {
            for (const stage of ['start-work', 'pr-gate']) {
                commands[stage].reviewerAgents = 0;
                const engineering = commands[stage].checklists.find((entry): boolean => entry.id === 'engineering')!;
                Reflect.set(engineering, 'patterns', ['unrelated/**']);
                if (!unmatched)
                    commands[stage].checklists = commands[stage].checklists.filter((entry): boolean => entry.id === 'visual');
            }
        });
        expect((await f.brief()).error).toBe('');
        expect(receipt().reviewersBriefed).toEqual(['visual']);
        expect(receipt().pools.engineering).toEqual({ agents: 0, limit: 1, round: 0 });
        expect(receipt().pools.ux).toEqual({ agents: 1, limit: 2, round: 1 });
        expect((await f.finishDesign()).error).toContain('visual');
        expect((await f.verdict('visual', 'green', 'mock-ux', f.evidence())).error).toBe('');
        expect((await f.finishDesign()).error).toBe('');
        f.beginImplementation();
        f.manifest();
        f.currentActor = 'mock-author';
        expect((await f.cli('wp-review-upsert-pr', ['gh', '1544'])).error).toBe('');
        expect(receipt().reviewersBriefed).toEqual(['visual']);
        expect(receipt().pools.engineering.round).toBe(0);
        f.publishing();
        expect((await f.finish()).error).toContain('visual');
        expect((await f.verdict('visual', 'red')).error).toBe('');
        config((commands): void => { commands['pr-gate'].reviewerAgents = 1; });
        expect((await f.repair()).error).toBe('');
        expect((await f.cli('wp-review-upsert-pr', ['gh', '1544'])).error).toBe('');
        expect(receipt().pools.engineering).toEqual({ agents: 0, limit: 1, round: 0 });
        expect(receipt().reviewerAgentCap).toBe(0);
        expect(receipt().pools.ux.round).toBe(2);
        expect((await f.verdict('visual', 'green', 'mock-ux', f.evidence())).error).toBe('');
        config((commands): void => { commands['pr-gate'].reviewerAgents = 0; });
        expect((await f.finish()).error).toBe('');
        const audit = JSON.parse(fs.readFileSync(path.join(path.dirname(f.prAnchor), 'provenance.json'), 'utf8'));
        expect(audit.reviewers.some((entry): boolean => entry.id === 'visual')).toBe(true);
        expect(capture.stdout).toContain('engineering 0 / cap 0; UX 1 / cap 1; total 1');
    });
    it.each(['design', 'pr'])('diagnoses required engineering0 capacity before selected %s UX work', async (stage: string) => {
        if (stage === 'pr') {
            await f.brief();
            await f.verdict('engineering');
            await f.verdict('visual', 'green', 'mock-ux', f.evidence());
            await f.finishDesign();
            f.beginImplementation();
            f.manifest();
        }
        config((commands): void => {
            commands[stage === 'pr' ? 'pr-gate' : 'start-work'].reviewerAgents = 0;
        });
        f.currentActor = 'mock-author';
        const result = await f.cli(stage === 'pr' ? 'wp-review-upsert-pr' : 'wp-review-design', ['gh', '1544']);
        expect(result.code).toBe(1);
        expect(result.error).toContain('Selected engineering checklists require positive reviewerAgents');
        expect(result.error).toContain(path.join(f.root, 'webpieces.config.json'));
        expect(result.error).toContain(`original branch ${branch}`);
        expect(result.error).toContain('engineering rounds 1; UX rounds 2');
        expect(result.error).toContain('engineering');
        expect(f.feature.processes.shellCalls).toHaveLength(0);
    });
    it('preserves legacy engineering0 suppression without any UX pool', async () => {
        config((commands): void => {
            for (const stage of ['start-work', 'pr-gate']) {
                commands[stage].reviewerAgents = 0;
                commands[stage].checklists = commands[stage].checklists.filter((entry): boolean => entry.id === 'engineering');
                Reflect.deleteProperty(commands[stage], 'uxReview');
            }
            Reflect.deleteProperty(commands['start-work'], 'experiment');
        });
        expect((await f.cli('wp-review-design', ['gh', '1544'])).error).toBe('');
        f.beginImplementation();
        f.currentActor = 'mock-author';
        expect((await f.cli('wp-review-upsert-pr', ['gh', '1544'])).error).toBe('');
        expect(receipt().round).toBe(0);
        expect(capture.stdout).toContain('ALL REVIEWERS SUPPRESSED');
        f.publishing();
        expect((await f.finish()).error).toBe('');
    });
    it('carries engineering original identity/SHA while only UX advances to2', async () => {
        await f.implementation();
        expect((await f.verdict('engineering')).error).toBe('');
        expect((await f.verdict('visual', 'red')).error).toBe('');
        const dir = path.dirname(f.prAnchor);
        const engineering = fs.readFileSync(
            path.join(dir, 'review-round1-engineering.provenance.json'),
            'utf8',
        );
        expect((await f.repair()).error).toBe('');
        expect((await f.cli('wp-review-upsert-pr', ['gh', '1544'])).error).toBe('');
        const r = receipt();
        expect(r.round).toBe(2);
        expect(r.maxReviewerRounds).toBe(1);
        expect(r.reviewersBriefed).toEqual(['visual']);
        expect(r.pools.engineering.round).toBe(1);
        expect(r.pools.ux.round).toBe(2);
        expect(capture.stdout).toContain('engineering 0 / cap 1; UX 1 / cap 1; total 1');
        expect(capture.stdout).not.toMatch(/GLOBAL REVIEW ROUND 2 OF 1/);
        expect(
            fs.readFileSync(path.join(dir, 'review-round1-engineering.provenance.json'), 'utf8'),
        ).toBe(engineering);
        expect((await f.verdict('visual', 'green', 'mock-ux', f.evidence())).error).toBe('');
        f.publishing();
        expect((await f.finish()).error).toBe('');
    });
    it('makes explicit OFF release pending UX without changing original proofs; ON resumes consumed round', async () => {
        await f.implementation();
        expect((await f.verdict('engineering')).error).toBe('');
        const dir = path.dirname(f.prAnchor);
        const original = fs.readFileSync(path.join(dir, 'review-selection-round1.json'), 'utf8');
        config((commands): void => {
            commands['pr-gate'].uxReview.mode = 'OFF';
        });
        fs.rmSync(path.join(dir, 'visual-application.json'));
        f.publishing();
        expect((await f.finish()).error).toBe('');
        const audit = JSON.parse(
            fs.readFileSync(path.join(dir, 'experiment-disabled-incomplete.json'), 'utf8'),
        );
        expect(audit.status).toBe('disabled/incomplete');
        expect(audit.independentlyAccepted).toBe(false);
        expect(fs.readFileSync(path.join(dir, 'review-selection-round1.json'), 'utf8')).toBe(
            original,
        );
        config((commands): void => {
            commands['pr-gate'].uxReview.mode = 'ON';
        });
        f.manifest();
        const result = await f.cli('wp-review-upsert-pr', ['gh', '1544']);
        expect(result.error).toBe('');
        expect(receipt().pools.ux.round).toBe(1);
        expect((await f.finish()).code).toBe(1);
    });
    it('retains selected pool budgets and original verdicts through sanctioned update', async () => {
        await f.implementation();
        await f.verdict('engineering');
        await f.verdict('visual', 'green', 'mock-ux', f.evidence());
        const dir = path.dirname(f.prAnchor);
        const policy = fs.readFileSync(path.join(dir, 'review-selection-round1.json'), 'utf8');
        const engineering = fs.readFileSync(path.join(dir, 'review-round1-engineering.provenance.json'), 'utf8');
        vi.stubEnv('TMPDIR', specTempDirs.makeReal('wp-pool-update-'));
        f.repo.commitAll('sanctioned selected pool update');
        expect((await f.sanctionedUpdate()).code).toBeNull();
        expect((await f.cli('wp-review-upsert-pr', ['gh', '1544'])).error).toBe('');
        expect(receipt().pools.originalBranch).toBe(branch);
        expect(receipt().pools.engineering.round).toBe(1);
        expect(receipt().pools.ux.round).toBe(1);
        expect(fs.readFileSync(path.join(dir, 'review-selection-round1.json'), 'utf8')).toBe(policy);
        expect(fs.readFileSync(path.join(dir, 'review-round1-engineering.provenance.json'), 'utf8')).toBe(engineering);
        f.publishing();
        expect((await f.finish()).error).toBe('');
    });
    it('preserves final UX ORANGE as incomplete despite author fixes', async () => {
        await f.implementation();
        await f.verdict('engineering');
        await f.verdict('visual', 'red');
        expect((await f.repair()).error).toBe('');
        expect((await f.cli('wp-review-upsert-pr', ['gh', '1544'])).error).toBe('');
        expect((await f.verdict('visual', 'orange')).error).toBe('');
        f.publishing();
        expect((await f.finish()).error).toContain('INCOMPLETE independent visual acceptance');
        config((commands): void => {
            commands['pr-gate'].uxReview.mode = 'OFF';
        });
        expect((await f.finish()).error).toBe('');
    });
    it.each(['mock-author', 'mock-engineering'])(
        'rejects shared UX context %s',
        async (actor: string) => {
            await f.implementation();
            await f.verdict('engineering');
            const result = await f.verdict('visual', 'green', actor, f.evidence());
            expect(result.code).toBe(1);
            expect(result.error).toMatch(/author|shares reviewer identity/);
        },
    );
    it('deactivates the new design experiment mid-review without asserting acceptance', async () => {
        expect((await f.brief()).error).toBe('');
        await f.verdict('engineering');
        await f.verdict('visual', 'red');
        config((commands): void => {
            commands['start-work'].experiment.mode = 'OFF';
        });
        expect((await f.finishDesign()).error).toBe('');
        expect(
            fs.readFileSync(path.join(f.dir, 'design-disabled-incomplete.md'), 'utf8'),
        ).toContain('disabled/incomplete');
        expect(fs.existsSync(path.join(f.dir, 'review-round1-visual.json'))).toBe(true);
    });
    it.each(['other/task', 'dean/1544-fixtureSquash', 'HEAD'])(
        'ignores caller branch env on real Git %s',
        (actual: string) => {
            fs.writeFileSync(
                path.join(f.root, '.git/HEAD'),
                actual === 'HEAD' ? 'a'.repeat(40) : `ref: refs/heads/${actual}`,
            );
            vi.stubEnv('GITHUB_HEAD_REF', branch);
            vi.stubEnv('WEBPIECES_BRANCH', branch);
            const loaded = loadAndValidate(f.root);
            expect(loaded.commands.startWork.enabled).toBe(false);
            expect(loaded.prGate.checklists.map((entry): string => entry.id)).toEqual([
                'engineering',
            ]);
        },
    );
    it('supports explicit global ON/null with the same independently frozen pools', async () => {
        config((commands): void => {
            for (const stage of ['start-work', 'pr-gate'])
                commands[stage].uxReview.onWhileOnBranch = null;
            commands['start-work'].experiment.onWhileOnBranch = null;
        });
        await f.implementation();
        expect(receipt().pools.ux.limit).toBe(2);
        expect(receipt().pools.engineering.limit).toBe(1);
        await f.verdict('engineering');
        config((commands): void => {
            commands['pr-gate'].uxReview.mode = 'OFF';
        });
        f.publishing();
        expect((await f.finish()).error).toBe('');
    });
    it('does not activate a global selector on detached HEAD from caller environment', () => {
        config((commands): void => {
            commands['start-work'].experiment.onWhileOnBranch = null;
            commands['pr-gate'].uxReview.onWhileOnBranch = null;
        });
        fs.writeFileSync(path.join(f.root, '.git/HEAD'), 'a'.repeat(40));
        vi.stubEnv('GITHUB_HEAD_REF', branch);
        expect(loadAndValidate(f.root).commands.startWork.enabled).toBe(false);
        expect(loadAndValidate(f.root).prGate.checklists.map((entry): string => entry.id)).toEqual([
            'engineering',
        ]);
    });
    it('cannot release frozen pending UX by moving the selector', async () => {
        await f.implementation();
        await f.verdict('engineering');
        config((commands): void => {
            commands['pr-gate'].uxReview.onWhileOnBranch = 'another/task';
        });
        f.publishing();
        expect((await f.finish()).error).toContain('Frozen experiment checklist missing');
    });
    it.each([null, 'another/task'])(
        'OFF wins after selector changes to %s and retains original consumed budget',
        async (selector: string | null) => {
            await f.implementation();
            await f.verdict('engineering');
            config((commands): void => {
                commands['pr-gate'].uxReview.onWhileOnBranch = selector;
                commands['pr-gate'].uxReview.mode = 'OFF';
            });
            f.publishing();
            expect((await f.finish()).error).toBe('');
            expect(receipt().pools.ux.round).toBe(1);
        },
    );
    it.each(['OFF', 'nonmatching'])(
        'finishes ordinary engineering without fresh GUI inputs when UX is %s',
        async (selection: string) => {
            config((commands): void => {
                commands['start-work'].experiment.mode = 'OFF';
                commands['pr-gate'].uxReview.mode = selection === 'OFF' ? 'OFF' : 'ON';
                if (selection === 'nonmatching')
                    commands['pr-gate'].uxReview.onWhileOnBranch = 'another/task';
            });
            for (const name of ['visual-scope.json', 'visual-expectations.json'])
                fs.rmSync(path.join(f.dir, name));
            f.beginImplementation();
            f.currentActor = 'mock-author';
            expect((await f.cli('wp-review-upsert-pr', ['gh', '1544'])).error).toBe('');
            expect(receipt().reviewersBriefed).toEqual(['engineering']);
            expect((await f.verdict('engineering')).error).toBe('');
            f.publishing();
            expect((await f.finish()).error).toBe('');
        },
    );
    it('keeps engineering gating active during explicit UX OFF', async () => {
        await f.implementation();
        config((commands): void => {
            commands['pr-gate'].uxReview.mode = 'OFF';
        });
        f.publishing();
        const result = await f.finish();
        expect(result.code).toBe(1);
        expect(result.error).toContain('engineering');
    });
    it('diagnoses UX pool context demand before the build', async () => {
        config((commands): void => {
            commands['pr-gate'].checklists.push(
                Object.assign(new ClientChecklist(), commands['pr-gate'].checklists[1], {
                    id: 'visual-extra',
                }),
            );
        });
        await f.brief();
        await f.verdict('engineering');
        await f.verdict('visual', 'green', 'mock-ux', f.evidence());
        await f.finishDesign();
        f.beginImplementation();
        const result = await f.cli('wp-review-upsert-pr', ['gh', '1544']);
        expect(result.error).toContain('Selected ux reviewer groups require 2 distinct contexts');
    });
    it('advances only the design UX budget and preserves engineering design provenance', async () => {
        expect((await f.brief()).error).toBe('');
        await f.verdict('engineering');
        await f.verdict('visual', 'red');
        const engineering = fs.readFileSync(
            path.join(f.dir, 'review-round1-engineering.provenance.json'),
            'utf8',
        );
        const file = path.join(f.dir, 'design.json');
        const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
        doc.design += ' Correct the required illustration and action hierarchy.';
        fs.writeFileSync(file, JSON.stringify(doc));
        f.currentActor = 'mock-author';
        expect(
            (
                await f.cli(
                    'wp-write-review-fixes',
                    ['--stage', 'design'],
                    JSON.stringify({
                        agent: 'fixture',
                        model: 'external-mock',
                        responses: [
                            {
                                checklistId: 'visual',
                                resolution: 'Corrected design composition.',
                                files: ['screen.ts'],
                            },
                        ],
                    }),
                )
            ).error,
        ).toBe('');
        expect((await f.brief()).error).toBe('');
        expect(receipt().pools.ux.round).toBe(2);
        expect(receipt().pools.engineering.round).toBe(1);
        expect((await f.verdict('visual', 'green', 'mock-ux', f.evidence())).error).toBe('');
        expect((await f.finishDesign()).error).toBe('');
        expect(
            fs.readFileSync(path.join(f.dir, 'review-round1-engineering.provenance.json'), 'utf8'),
        ).toBe(engineering);
    });
    it('carries DESIGN_DISABLED through ordinary PR review/finish, then resumes original design budget on ON', async () => {
        f.feature.git.respondToPrefix(['config'], (call) => {
            if (call.args[1] === 'wpwork.gh-1544.phase') {
                const file = path.join(f.root, '.git/config');
                fs.writeFileSync(
                    file,
                    fs
                        .readFileSync(file, 'utf8')
                        .replace(/ phase = \w+/, ` phase = ${call.args[2]}`),
                );
            }
            return f.feature.git.ok();
        });
        await f.brief();
        await f.verdict('engineering');
        await f.verdict('visual', 'red');
        const selection = fs.readFileSync(path.join(f.dir, 'review-selection-round1.json'), 'utf8');
        config((commands): void => {
            commands['start-work'].experiment.mode = 'OFF';
            commands['pr-gate'].uxReview.mode = 'OFF';
        });
        f.currentActor = 'mock-author';
        expect((await f.finishDesign()).error).toBe('');
        expect(new WorkRecordReader().forBranch(f.root, branch)?.phase).toBe('DESIGN_DISABLED');
        f.stage = 'pr';
        f.repo.write('screen.ts', 'export const actual=1;');
        f.head = f.repo.commitAll('implement while design experiment explicitly off');
        f.feature.git.respond(
            ['-C', f.root, 'rev-parse', '--short', 'HEAD'],
            f.feature.git.ok(f.head.slice(0, 8) + '\n'),
        );
        f.feature.processes.respondToShell('fixture build', f.feature.processes.exited(0));
        expect((await f.cli('wp-review-upsert-pr', ['gh', '1544'])).error).toBe('');
        f.publishing();
        expect((await f.finish()).error).toContain('engineering');
        expect((await f.verdict('engineering')).error).toBe('');
        expect((await f.finish()).error).toBe('');
        expect(f.publishedBodies.join('\n')).toContain('disabled/incomplete');
        expect(new WorkRecordReader().forBranch(f.root, branch)?.phase).toBe('DESIGN_DISABLED');
        config((commands): void => {
            commands['start-work'].experiment.mode = 'ON';
        });
        expect((await f.cli('wp-review-upsert-pr', ['gh', '1544'])).error).toContain(
            'Resume its original design',
        );
        f.stage = 'design';
        expect((await f.brief()).error).toBe('');
        expect(receipt('design').pools.ux.round).toBe(1);
        expect(fs.readFileSync(path.join(f.dir, 'review-selection-round1.json'), 'utf8')).toBe(
            selection,
        );
    });
    it('releases only design UX gating and resumes its original second round after ON', async () => {
        f.feature.git.respondToPrefix(['config'], (call) => {
            if (call.args[1] === 'wpwork.gh-1544.phase') {
                const file = path.join(f.root, '.git/config');
                fs.writeFileSync(
                    file,
                    fs
                        .readFileSync(file, 'utf8')
                        .replace(/ phase = \w+/, ` phase = ${call.args[2]}`),
                );
            }
            return f.feature.git.ok();
        });
        await f.brief();
        await f.verdict('engineering');
        await f.verdict('visual', 'red');
        config((commands): void => {
            commands['start-work'].uxReview.mode = 'OFF';
        });
        f.currentActor = 'mock-author';
        expect((await f.finishDesign()).error).toBe('');
        expect(new WorkRecordReader().forBranch(f.root, branch)?.phase).toBe('DESIGN_UX_DISABLED');
        expect(fs.readFileSync(path.join(f.dir, 'design.md'), 'utf8')).toContain(
            'disabled/incomplete',
        );
        config((commands): void => {
            commands['start-work'].uxReview.mode = 'ON';
        });
        expect((await f.cli('wp-review-upsert-pr', ['gh', '1544'])).error).toContain(
            'Resume its original design',
        );
        const design = path.join(f.dir, 'design.json');
        const doc = JSON.parse(fs.readFileSync(design, 'utf8'));
        doc.design += ' Correct scoped UX findings.';
        fs.writeFileSync(design, JSON.stringify(doc));
        expect(
            (
                await f.cli(
                    'wp-write-review-fixes',
                    ['--stage', 'design'],
                    JSON.stringify({
                        agent: 'fixture',
                        model: 'external-mock',
                        responses: [
                            {
                                checklistId: 'visual',
                                resolution: 'Corrected UX design.',
                                files: ['screen.ts'],
                            },
                        ],
                    }),
                )
            ).error,
        ).toBe('');
        expect((await f.brief()).error).toBe('');
        expect(receipt().pools.engineering.round).toBe(1);
        expect(receipt().pools.ux.round).toBe(2);
        expect((await f.verdict('visual', 'green', 'mock-ux', f.evidence())).error).toBe('');
        expect((await f.finishDesign()).error).toBe('');
        expect(new WorkRecordReader().forBranch(f.root, branch)?.phase).toBe('IMPLEMENT');
    });
    it('retains completed design bytes when the experiment is later OFF', async () => {
        await f.implementation();
        const file = path.join(f.dir, 'design.md');
        const original = fs.readFileSync(file, 'utf8');
        config((commands): void => {
            commands['start-work'].experiment.mode = 'OFF';
        });
        f.stage = 'design';
        expect((await f.finishDesign()).error).toBe('');
        expect(fs.readFileSync(file, 'utf8')).toBe(original);
    });
    it('preflights missing pairs through the public route before reviewer inspection', async () => {
        await f.implementation();
        const captures = path.join(path.dirname(f.prAnchor), 'client-capture-index.json');
        fs.writeFileSync(captures, '[]');
        const result = await f.cli('wp-visual-evidence', [
            '--scope',
            path.join(f.dir, 'visual-scope.json'),
            '--expectations',
            path.join(f.dir, 'visual-expectations.json'),
            '--design',
            path.join(f.dir, 'design.json'),
            '--manifest',
            path.join(path.dirname(f.prAnchor), 'visual-application.json'),
            '--head',
            f.head,
            '--captures',
            captures,
        ]);
        expect(result.error).toContain('Missing capture pairs: browser, mobile');
    });
    it('checks ordinary engineering author separation before costly review in a selected pool run', async () => {
        await f.implementation();
        f.currentActor = 'mock-author';
        const result = await f.cli('wp-write-review', ['--check', '--checklist', 'engineering']);
        expect(result.error).toContain('implementation author');
    });
    it.each(['{bad', 'null', '3'])(
        'reports actionable public capture JSON errors for %s',
        async (body: string) => {
            const captures = path.join(f.dir, 'client-capture-index.json');
            fs.writeFileSync(captures, body);
            const result = await f.cli('wp-visual-evidence', [
                '--scope',
                path.join(f.dir, 'visual-scope.json'),
                '--expectations',
                path.join(f.dir, 'visual-expectations.json'),
                '--design',
                path.join(f.dir, 'design.json'),
                '--captures',
                captures,
            ]);
            expect(result.code).toBe(1);
            expect(result.error).toMatch(/Invalid JSON artifact|Capture index must be an array/);
            expect(result.error).not.toContain('SyntaxError');
        },
    );
    it.each(['--captures', '--manifest'])(
        'reports a missing public %s input without raw filesystem errors',
        async (flag: string) => {
            const result = await f.cli('wp-visual-evidence', [
                '--scope',
                path.join(f.dir, 'visual-scope.json'),
                '--expectations',
                path.join(f.dir, 'visual-expectations.json'),
                '--design',
                path.join(f.dir, 'design.json'),
                flag,
                path.join(f.dir, 'missing.json'),
            ]);
            expect(result.code).toBe(1);
            expect(result.error).toContain('inaccessible');
            expect(result.error).not.toContain('ENOENT');
        },
    );
    it.each(['originalBranch', 'configPath'])(
        'rejects malformed persisted pool %s before review',
        async (field: string) => {
            await f.implementation();
            const file = path.join(path.dirname(f.prAnchor), 'review-stage.json');
            const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
            raw.pools.selector.onWhileOnBranch = null;
            raw.pools[field] = {};
            fs.writeFileSync(file, JSON.stringify(raw));
            const result = await f.cli('wp-write-review', [
                '--check',
                '--checklist',
                'engineering',
            ]);
            expect(result.error).toContain('Original reviewer pool contract is malformed');
        },
    );
    it('rejects inherited-looking assignment IDs in the public frozen-pool reader', async () => {
        await f.implementation();
        const state = JSON.parse(
            fs.readFileSync(path.join(path.dirname(f.prAnchor), 'review-stage.json'), 'utf8'),
        ).pools;
        expect(() => new ReviewPoolContract().budget(state, 'constructor')).toThrow(
            'lacks its frozen reviewer pool',
        );
    });
    it('validates client evidence through the public CLI without creating reviewer artifacts', async () => {
        const result = await f.cli('wp-visual-evidence', [
            '--scope',
            path.join(f.dir, 'visual-scope.json'),
            '--expectations',
            path.join(f.dir, 'visual-expectations.json'),
            '--design',
            path.join(f.dir, 'design.json'),
        ]);
        expect(result.error).toBe('');
        expect(result.out).toContain('structure preflight passed');
        expect(fs.existsSync(path.join(f.dir, 'review-stage.json'))).toBe(false);
        expect(fs.existsSync(path.join(f.dir, 'review-round1-visual.json'))).toBe(false);
    });
    it('reports stale source manifests through public evidence preflight', async () => {
        await f.implementation();
        fs.writeFileSync(path.join(f.root, 'screen.ts'), 'export const actual=3;');
        const result = await f.cli('wp-visual-evidence', [
            '--scope',
            path.join(f.dir, 'visual-scope.json'),
            '--expectations',
            path.join(f.dir, 'visual-expectations.json'),
            '--design',
            path.join(f.dir, 'design.json'),
            '--manifest',
            path.join(path.dirname(f.prAnchor), 'visual-application.json'),
            '--head',
            f.head,
        ]);
        expect(result.error).toMatch(/hash mismatch|HEAD\/dirty/);
    });
    it('keeps malformed optional author observation inert after new experimental OFF', async () => {
        await f.implementation();
        config((commands): void => {
            commands['pr-gate'].uxReview.mode = 'OFF';
        });
        const authors = path.join(
            path.dirname(f.stamp.stampPath(f.root, 'visual')),
            'authors-gh-1544.json',
        );
        fs.writeFileSync(authors, 'null');
        const event = f.adapter.toEvent(
            {
                tool_name: 'apply_patch',
                tool_input: {
                    command: `*** Begin Patch\n*** Update File: ${path.join(f.root, 'screen.ts')}\n@@\n-old\n+new\n*** End Patch`,
                },
                cwd: f.root,
                session_id: 'external-session',
                agent_id: 'external-author',
            },
            f.root,
        );
        expect(() => f.stamper.observeEdit(event, f.root)).not.toThrow();
        expect(fs.readFileSync(authors, 'utf8')).toBe('null');
    });
    it('keeps current nonmatching UX observation inert, while active UX fails closed', () => {
        const authors = path.join(
            path.dirname(f.stamp.stampPath(f.root, 'visual')),
            'authors-gh-1544.json',
        );
        fs.mkdirSync(path.dirname(authors), { recursive: true });
        fs.writeFileSync(authors, 'null');
        const event = f.adapter.toEvent(
            {
                tool_name: 'apply_patch',
                tool_input: {
                    command: `*** Begin Patch\n*** Update File: ${path.join(f.root, 'screen.ts')}\n@@\n-old\n+new\n*** End Patch`,
                },
                cwd: f.root,
                session_id: 'external-session',
                agent_id: 'external-author',
            },
            f.root,
        );
        expect(() => f.stamper.observeEdit(event, f.root)).toThrow();
        config((commands): void => {
            commands['pr-gate'].uxReview.onWhileOnBranch = 'other/task';
            commands['start-work'].uxReview.onWhileOnBranch = 'other/task';
            commands['start-work'].experiment.onWhileOnBranch = 'other/task';
        });
        expect(() => f.stamper.observeEdit(event, f.root)).not.toThrow();
        expect(fs.readFileSync(authors, 'utf8')).toBe('null');
    });
    it('rejects invalid selector/capacity before work', async () => {
        config((commands): void => {
            commands['pr-gate'].uxReview.onWhileOnBranch = 'dean/*';
            commands['pr-gate'].uxReview.reviewerAgents = 0;
        });
        const result = await f.cli('wp-review-upsert-pr', ['gh', '1544']);
        expect(result.code).toBe(1);
        expect(result.error).toContain('one exact original Git branch');
        expect(result.error).toContain('explicit positive integer');
    });
});

class ClientChecklist {
    id!: string;
    reviewerPool?: string;
}
class ClientSwitch {
    mode!: string;
    onWhileOnBranch!: string | null;
    reviewerAgents!: number;
    maxReviewerRounds!: number;
}
class ClientStage {
    reviewerAgents!: number;
    uxReview!: ClientSwitch;
    experiment!: ClientSwitch;
    checklists!: ClientChecklist[];
}
class PoolCounter {
    agents!: number;
    limit!: number;
    round!: number;
}
class PoolReceipt {
    round!: number;
    maxReviewerRounds!: number;
    reviewerAgentCap!: number;
    reviewersBriefed!: string[];
    pools!: { engineering: PoolCounter; ux: PoolCounter; originalBranch: string };
}
