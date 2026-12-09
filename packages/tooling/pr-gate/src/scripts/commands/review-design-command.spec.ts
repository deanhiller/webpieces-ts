import 'reflect-metadata';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { checkoutLayout, specTempDirs } from '@webpieces/tooling-testkit';
import { ReviewIdentityStamp, ReviewIdentityStampService } from '@webpieces/repo-workflow-core';

import { PrGateFeature } from '../../__tests__/feature-harness';
import { RepoConfigFixture } from '../workflow/repo-config-testkit';
import { PrGateCliApp } from '../pr-gate-cli-app';
import { PrGateCliExit, PrGateCliInvocation, PrGateCliOutput, PrGateCliStdin } from '../pr-gate-cli-invocation';

/**
 * The design phase (#1529), run the way an agent runs it: `pnpm wp-review-design`, the reviewers'
 * `pnpm wp-write-review --stage design`, `pnpm wp-write-review-fixes --stage design` and `pnpm
 * wp-finish-design`, through the shipped container's CLI app. The work record sits in the checkout's real
 * `.git/config` (laid out without git); only git is scripted, and every assertion is on what LEFT the
 * program — exit code, stdout/stderr, the git argv, the files written, and the work-phases.log lines.
 */

const PROMPTS = { common: 'c', bug: 'b', feature: 'f' };
const CHECKLIST = { id: 'design-compat', doc: '.claude/design-review/backwards-compat-design.md', patterns: ['packages/**'], required: true };
const START_WORK = { maxDesignRounds: 2, designReviewMinFiles: 2, reviewerAgents: 1, prompts: PROMPTS, checklists: [CHECKLIST] };
const STAMP = 'rounds:2,minFiles:2,agents:1';

class Stdin extends PrGateCliStdin {
    constructor(private readonly text: string) {
        super();
    }

    override read(): string {
        return this.text;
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
let designDir = '';
let feature: PrGateFeature;

// webpieces-disable no-any-unknown -- the start-work block of the fixture config, opaque JSON
function writeConfig(startWork: Record<string, unknown>): void {
    const fixture = new RepoConfigFixture();
    const config = fixture.load();
    // webpieces-disable no-any-unknown -- narrowing one nested section of the opaque config document
    (config['commands'] as Record<string, unknown>)['start-work'] = startWork;
    fixture.writeTo(primary, config);
    const doc = path.join(primary, CHECKLIST.doc);
    fs.mkdirSync(path.dirname(doc), { recursive: true });
    fs.writeFileSync(doc, '# design compat\n');
}

// What wp-start-work left: the branch tagged with its ticket, and the ticket's record in DESIGN.
function recordWork(phase: string): void {
    fs.writeFileSync(path.join(primary, '.git', 'config'),
        `[wpwork "gh-1529"]\n\tphase = ${phase}\n\tkind = feature\n\tstartedAt = 2026-12-09T00:00:00Z\n\tdesignDir = ${designDir}\n`
        + '[branch "dean/1529-x"]\n\twpTicket = gh-1529\n');
}

function writeDesign(files: string[], title = 'Design review'): void {
    fs.mkdirSync(designDir, { recursive: true });
    fs.writeFileSync(path.join(designDir, 'design.json'), JSON.stringify({
        kind: 'feature', title, problem: 'p', design: 'd', testPlan: 't', projectsToChange: [],
        filesToChange: files.map((f: string) => ({ path: f, change: 'modify', why: 'w' })),
    }));
}

async function cli(bin: string, argv: string[], stdin = ''): Promise<Run> {
    const stdout = new Captured();
    const stderr = new Captured();
    const exit = new Exit();
    await feature.container.get(PrGateCliApp).run(new PrGateCliInvocation(bin, argv, primary, new Stdin(stdin), stdout, stderr, exit));
    return new Run(stdout.bytes, stderr.bytes, exit.code);
}

// What the PreToolUse hook stamps for a reviewer SUBAGENT's `pnpm wp-write-review` call.
async function submit(status: string, output: string): Promise<Run> {
    new ReviewIdentityStampService().write(primary,
        new ReviewIdentityStamp(CHECKLIST.id, 'claude-code', 'sess-1', 'agent-7', 'webpieces-reviewer', primary, new Date().toISOString()));
    const verdict = JSON.stringify({ id: CHECKLIST.id, status, agent: 'claude', model: 'opus', output });
    return cli('wp-write-review', ['--checklist', CHECKLIST.id, '--stage', 'design'], verdict);
}

function phaseLog(): string {
    const file = path.join(primary, '.webpieces', 'logs', 'work-phases.log');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

function phaseWrites(): string[] {
    return feature.git.commandLines().filter((line: string): boolean => line.startsWith('git config wpwork.'));
}

beforeEach(async () => {
    tmp = specTempDirs.makeReal('wp-design-');
    primary = path.join(tmp, 'repo');
    designDir = path.join(primary, '.webpieces', 'design-review', 'dean-1529-x');
    checkoutLayout.primary(primary, 'dean/1529-x');
    feature = await PrGateFeature.create();
    feature.git.respondToPrefix(['config'], feature.git.ok());
});

afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
});

describe('wp-review-design — skipping straight to IMPLEMENT', () => {
    it('below designReviewMinFiles: moves to IMPLEMENT, renders design.md, logs the skip, and prints the ticket instruction', async () => {
        writeConfig(START_WORK);
        recordWork('DESIGN');
        writeDesign(['packages/a.ts']);

        const run = await cli('wp-review-design', ['gh', '1529']);

        expect(run.exit).toBeNull();
        expect(phaseWrites()).toEqual(['git config wpwork.gh-1529.phase IMPLEMENT']);
        const designMd = path.join(designDir, 'design.md');
        expect(fs.readFileSync(designMd, 'utf8')).toContain('# Design review');
        expect(run.stdout).toContain('below commands.start-work.designReviewMinFiles (2)');
        expect(run.stdout).toContain(
            `Update your ticket \`gh 1529\` in your ticketing system (for example GitHub Issues, Jira) with the design in ${designMd}.`);
        expect(phaseLog()).toMatch(new RegExp(`cfg=${STAMP} DESIGN_SKIPPED declared=1`));
        expect(phaseLog()).toMatch(new RegExp(`cfg=${STAMP} IMPLEMENT via=skip from=DESIGN`));
    });

    it('when no design checklist matches the declared paths', async () => {
        writeConfig(START_WORK);
        recordWork('DESIGN');
        writeDesign(['docs/a.md', 'docs/b.md']);

        const run = await cli('wp-review-design', ['gh', '1529']);

        expect(run.stdout).toContain('no required design checklist');
        expect(phaseWrites()).toEqual(['git config wpwork.gh-1529.phase IMPLEMENT']);
    });

    it('expands a declared project to <its dir>/** through architecture/dependencies.json', async () => {
        writeConfig(START_WORK);
        recordWork('DESIGN');
        fs.mkdirSync(path.join(primary, 'architecture'), { recursive: true });
        fs.writeFileSync(path.join(primary, 'architecture', 'dependencies.json'), JSON.stringify({
            projects: { 'pr-gate': { responsibilitiesFile: 'packages/tooling/pr-gate/responsibilities.md' } },
        }));
        fs.mkdirSync(designDir, { recursive: true });
        fs.writeFileSync(path.join(designDir, 'design.json'), JSON.stringify({
            kind: 'bug', title: 't', problem: 'p', design: 'd', testPlan: 't',
            projectsToChange: [{ project: 'pr-gate', why: 'w' }], filesToChange: [{ path: 'docs/x.md', change: 'add', why: 'w' }],
        }));

        const run = await cli('wp-review-design', ['gh', '1529']);

        expect(run.exit).toBeNull();
        const instructions = fs.readFileSync(path.join(designDir, 'instructions', 'design-compat.instructions.md'), 'utf8');
        expect(instructions).toContain('`packages/tooling/pr-gate/**`');
    });

    it('refuses a design.json that does not parse, printing the shape to write', async () => {
        writeConfig(START_WORK);
        recordWork('DESIGN');
        fs.mkdirSync(designDir, { recursive: true });
        fs.writeFileSync(path.join(designDir, 'design.json'), '{"kind":"chore"}');

        const run = await cli('wp-review-design', ['gh', '1529']);

        expect(run.exit).not.toBeNull();
        expect(run.stderr + run.stdout).toContain('"kind" must be one of bug | feature');
        expect(run.stderr + run.stdout).toContain('"filesToChange"');
        expect(phaseWrites()).toEqual([]);
    });

    it('refuses while commands.start-work is OFF', async () => {
        writeConfig({ maxDesignRounds: 0 });
        recordWork('DESIGN');

        const run = await cli('wp-review-design', ['gh', '1529']);

        expect(run.exit).not.toBeNull();
        expect(run.stderr + run.stdout).toContain('commands.start-work is OFF');
    });
});

describe('wp-review-design → wp-write-review --stage design → wp-finish-design', () => {
    it('briefs the matching checklist, takes the reviewer\'s verdict, and moves the work to IMPLEMENT', async () => {
        writeConfig(START_WORK);
        recordWork('DESIGN');
        writeDesign(['packages/a.ts', 'packages/b.ts']);

        const review = await cli('wp-review-design', ['gh', '1529']);

        expect(review.exit).toBeNull();
        expect(phaseWrites()).toEqual(['git config wpwork.gh-1529.phase DESIGN_REVIEW']);
        const instructionsFile = path.join(designDir, 'instructions', 'design-compat.instructions.md');
        expect(review.stdout).toContain(instructionsFile);
        expect(review.stdout).toContain('pnpm wp-finish-design gh 1529');
        const instructions = fs.readFileSync(instructionsFile, 'utf8');
        expect(instructions).toContain(path.join(designDir, 'design.json'));
        expect(instructions).toContain('pnpm wp-write-review --checklist design-compat --stage design --check');
        expect(phaseLog()).toMatch(new RegExp(`cfg=${STAMP} DESIGN_REVIEW round=1 briefed=design-compat`));

        const verdict = await submit('green', 'no compat shims planned');
        expect(verdict.exit).toBeNull();
        expect(fs.existsSync(path.join(designDir, 'review-round1-design-compat.json'))).toBe(true);
        expect(fs.existsSync(path.join(designDir, 'review-round1-design-compat.provenance.json'))).toBe(true);

        const finish = await cli('wp-finish-design', ['gh', '1529']);

        expect(finish.exit).toBeNull();
        expect(phaseWrites()).toEqual(['git config wpwork.gh-1529.phase DESIGN_REVIEW', 'git config wpwork.gh-1529.phase IMPLEMENT']);
        expect(finish.stdout).toContain('This work is now in IMPLEMENT');
        expect(fs.readFileSync(path.join(designDir, 'design.md'), 'utf8')).toContain('**design-compat** (round 1): green — no compat shims planned');
        expect(phaseLog()).toMatch(/DESIGN_VERDICTS round=1 design-compat=green/);
        expect(phaseLog()).toMatch(/IMPLEMENT via=review rounds=1/);
    });

    it('a RED with a round left refuses finish; a revised design + recorded fixes re-briefs it; the final ORANGE never deadlocks', async () => {
        writeConfig(START_WORK);
        recordWork('DESIGN');
        writeDesign(['packages/a.ts', 'packages/b.ts']);
        await cli('wp-review-design', ['gh', '1529']);
        await submit('red', 'adds a config fallback');

        const refused = await cli('wp-finish-design', ['gh', '1529']);
        expect(refused.exit).not.toBeNull();
        expect(refused.stderr + refused.stdout).toContain('found red on design-compat');
        expect(phaseLog()).toMatch(/DESIGN_VERDICTS round=1 design-compat=red/);

        const unrevised = await cli('wp-review-design', ['gh', '1529']);
        expect(unrevised.stdout).toContain(`Revise ${path.join(designDir, 'design.json')}`);

        writeDesign(['packages/a.ts', 'packages/b.ts'], 'Design review, no fallback');
        const fixes = JSON.stringify({ agent: 'claude', model: 'opus', responses: [{ checklistId: CHECKLIST.id, resolution: 'dropped the fallback', files: ['design.json'] }] });
        const recorded = await cli('wp-write-review-fixes', ['--stage', 'design'], fixes);
        expect(recorded.exit).toBeNull();

        const round2 = await cli('wp-review-design', ['gh', '1529']);
        expect(round2.stdout).toContain('design review round 2 of 2');
        expect(round2.stdout).toContain('FINAL design round');

        expect((await submit('red', 'still wrong')).exit).not.toBeNull();
        expect((await submit('orange', 'name the deleted key in the error')).exit).toBeNull();

        const finish = await cli('wp-finish-design', ['gh', '1529']);
        expect(finish.exit).toBeNull();
        expect(finish.stdout).toContain('design-compat: name the deleted key in the error');
        expect(phaseWrites().at(-1)).toBe('git config wpwork.gh-1529.phase IMPLEMENT');
    });

    it('rejects a verdict file nobody submitted through wp-write-review', async () => {
        writeConfig(START_WORK);
        recordWork('DESIGN');
        writeDesign(['packages/a.ts', 'packages/b.ts']);
        await cli('wp-review-design', ['gh', '1529']);
        fs.writeFileSync(path.join(designDir, 'review-round1-design-compat.json'),
            JSON.stringify({ id: CHECKLIST.id, status: 'green', agent: 'claude', model: 'opus', output: 'by hand' }));

        const finish = await cli('wp-finish-design', ['gh', '1529']);

        expect(finish.exit).not.toBeNull();
        expect(finish.stderr + finish.stdout).toContain('was not submitted through pnpm wp-write-review');
        expect(phaseWrites()).toEqual(['git config wpwork.gh-1529.phase DESIGN_REVIEW']);
    });
});
