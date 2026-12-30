import { specTempDirs } from '@webpieces/tooling-testkit';
import { describe, it, expect, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { AtomicFile, gitCheckout } from '@webpieces/tooling-common';
import { ReviewIdentityStamp, ReviewIdentityStampService, WorkRecordReader } from '@webpieces/repo-workflow-core';
import {
    BriefedFile,
    buildPrGateConfig,
    PR_STAGE,
    PrGateConfig,
    RepoRootFinder,
    ReviewerAgentPolicy,
    ReviewerBriefing,
    ReviewJsonService,
} from '@webpieces/rules-config';
import { PrGateFeature } from '../../__tests__/feature-harness';
import { ScriptedRepo } from '../../__tests__/scripted-repo';
import { WriteReviewCommand, WriteReviewOptions } from '../commands/write-review-command';
import { AiBranchName } from './git-readAiBranchName';
import { BranchNaming } from './branch-naming';
import { DesignLocator } from './design-locator';
import { DiffBasis } from './diff-basis';
import { ReviewReport, ReviewReportInput } from './review-report';
import { ReviewStageReceipt, ReviewStageReceiptService } from './review-stage-receipt';
import { ReviewerIdentityResolver } from './reviewer-identity';
import { BundleItem, DiffSize, ReviewerBundle, ReviewerSizer, ReviewerSizing } from './reviewer-sizing';
import { VerdictProvenanceService } from './verdict-provenance';

/**
 * Issue #1579: `commands.pr-gate.reviewerAgents` as size TIERS. The diff (generated files left out) picks the
 * agent count, the gate splits the owed checklists evenly across that many agents and prints exactly who
 * reads what, and a verdict from an agent assigned to a different bundle is refused. The program is the
 * shipped container with git answered by a {@link ScriptedRepo} (#1381) — no git, no nx, no real time.
 */

const FEATURE = 'dean-feat';

class FixedBranchName extends AiBranchName {
    constructor() {
        super(new BranchNaming(), null as never);
    }

    override async getFeatureName(): Promise<string> {
        return FEATURE;
    }
}

/** A scratch branch: its root, the basis to measure, and the files its one commit changed. */
class Branch {
    constructor(
        readonly root: string,
        readonly basis: DiffBasis,
        readonly changed: string[],
    ) {}
}

const TIERS = [
    { maxChangedLines: 10, agents: 1 },
    { maxChangedLines: 100, maxChangedFiles: 3, agents: 2 },
    { agents: 3 },
];

function tieredConfig(generatedPatterns: string[] = []): PrGateConfig {
    return buildPrGateConfig({
        mode: 'ON', buildCommand: 'x', mergeMode: 'NONE', maxReviewerRounds: 2,
        reviewerAgents: TIERS, generatedPatterns,
    });
}

let feature: PrGateFeature;

beforeEach(async () => {
    feature = await PrGateFeature.create();
});

function lines(n: number): string {
    return Array.from({ length: n }, (_v: unknown, i: number): string => `line ${i}`).join('\n') + '\n';
}

/** A branch off main whose one commit writes `files` (path → line count). */
function branchWith(files: Record<string, number>): Branch {
    const root = specTempDirs.make('wp-tiers-');
    const repo = ScriptedRepo.init(root, 'main', feature.git);
    fs.writeFileSync(path.join(root, '.gitignore'), '.webpieces/\n');
    repo.write('README.md', '# base\n');
    const base = repo.commitAll('base');
    repo.checkoutNewBranch('dean/feat');
    for (const file of Object.keys(files)) repo.write(file, lines(files[file]));
    const head = repo.commitAll('change');
    return new Branch(root, new DiffBasis(base, head), Object.keys(files).sort());
}

async function measure(files: Record<string, number>, config: PrGateConfig = tieredConfig()): Promise<DiffSize> {
    const branch = branchWith(files);
    return feature.container.get(ReviewerSizer).measure(branch.root, branch.basis, branch.changed, config);
}

describe('reviewerAgents tiers — the diff picks the agent count (#1579)', () => {
    it('loads the tier form with the largest tier as the upper bound, and the number form with no tiers', () => {
        const tiered = tieredConfig();
        expect(tiered.reviewer.tiers.map((t): number => t.agents)).toEqual([1, 2, 3]);
        expect(tiered.reviewer.maxAgents).toBe(3);
        const plain = buildPrGateConfig({ mode: 'ON', buildCommand: 'x', mergeMode: 'NONE', maxReviewerRounds: 2, reviewerAgents: 2 });
        expect(plain.reviewer.tiers).toEqual([]);
        expect(plain.reviewer.maxAgents).toBe(2);
    });

    it('chooses the first tier the changed-line count fits, inclusive at each boundary', async () => {
        const sizer = feature.container.get(ReviewerSizer);
        const tiers = tieredConfig().reviewer.tiers;
        const at = (changedLines: number, changedFiles = 1): number =>
            sizer.chooseTier(tiers, new DiffSize(changedLines, changedFiles, [], {}));
        expect(at(0)).toBe(0);
        expect(at(10)).toBe(0);
        expect(at(11)).toBe(1);
        expect(at(100)).toBe(1);
        expect(at(101)).toBe(2);
        // maxChangedFiles sits beside lines: 50 lines over 4 files does not fit tier 2's three-file limit.
        expect(at(50, 3)).toBe(1);
        expect(at(50, 4)).toBe(2);
        // The measurement itself: added + deleted per counted file.
        const size = await measure({ 'src/a.ts': 7, 'src/b.ts': 4 });
        expect(size.changedLines).toBe(11);
        expect(size.changedFiles).toBe(2);
        expect(sizer.chooseTier(tiers, size)).toBe(1);
    });

    it('leaves generated files out of the count: design.*, lockfiles, reviewDiffExclude and generatedPatterns', async () => {
        const config = tieredConfig(['**/openapi/**']);
        config.reviewDiffExclude = ['**/*.snap'];
        const size = await measure(
            {
                'src/fix.ts': 6,
                'apps/x/design.json': 5000,
                'apps/x/design.md': 900,
                'apps/x/design.html': 900,
                'pnpm-lock.yaml': 10477,
                'libs/api/openapi/spec.yaml': 3000,
                'src/__snapshots__/a.snap': 400,
                'src/__generated__/client.ts': 1200,
            },
            config,
        );
        expect(size.changedLines).toBe(6);
        expect(size.changedFiles).toBe(1);
        expect(size.excludedFiles.sort()).toEqual([
            'apps/x/design.html', 'apps/x/design.json', 'apps/x/design.md',
            'libs/api/openapi/spec.yaml', 'pnpm-lock.yaml',
            'src/__generated__/client.ts', 'src/__snapshots__/a.snap',
        ]);
        expect(feature.container.get(ReviewerSizer).chooseTier(config.reviewer.tiers, size)).toBe(0);
    });

    it('balances 5 checklists of unequal cost over 2 agents, each checklist exactly once', () => {
        const bundles = feature.container.get(ReviewerSizer).pack(
            [
                new BundleItem('a', 70, false),
                new BundleItem('b', 50, false),
                new BundleItem('c', 40, false),
                new BundleItem('d', 30, false),
                new BundleItem('e', 10, false),
            ],
            2,
        );
        expect(bundles.map((b: ReviewerBundle): number => b.cost)).toEqual([100, 100]);
        expect(bundles.map((b: ReviewerBundle): string[] => b.checklistIds)).toEqual([['a', 'd'], ['b', 'c', 'e']]);
        const all = bundles.flatMap((b: ReviewerBundle): string[] => b.checklistIds).sort();
        expect(all).toEqual(['a', 'b', 'c', 'd', 'e']);
    });

    it('never uses more agents than checklists, and gives a dedicated checklist a bundle of its own', () => {
        const sizer = feature.container.get(ReviewerSizer);
        expect(sizer.pack([new BundleItem('a', 5, false)], 3).length).toBe(1);
        const bundles = sizer.pack(
            [new BundleItem('ux', 1, true), new BundleItem('a', 5, false), new BundleItem('b', 5, false), new BundleItem('c', 5, false)],
            2,
        );
        expect(bundles.map((b: ReviewerBundle): string[] => b.checklistIds)).toEqual([['ux'], ['a', 'b', 'c']]);
    });

    it('costs a checklist as its doc size plus the changed lines of its in-scope files (optional ones are not bundled)', async () => {
        const branch = branchWith({ 'src/big.ts': 80, 'src/small.ts': 5 });
        fs.mkdirSync(path.join(branch.root, '.claude/review'), { recursive: true });
        fs.writeFileSync(path.join(branch.root, '.claude/review/long.md'), lines(40));
        const sizer = feature.container.get(ReviewerSizer);
        const size = await sizer.measure(branch.root, branch.basis, branch.changed, tieredConfig());
        const brief = (id: string, doc: string, files: string[], required = true): ReviewerBriefing => {
            const b = new ReviewerBriefing('webpieces-reviewer', id, branch.root);
            b.docPath = doc;
            b.required = required;
            b.myFiles = files.map((f: string): BriefedFile => new BriefedFile(f, ''));
            return b;
        };
        const bundles = sizer.bundleBriefings(
            branch.root,
            [
                brief('big', '', ['src/big.ts']),
                brief('docs', '.claude/review/long.md', ['src/small.ts']),
                brief('opt', '', ['src/big.ts'], false),
            ],
            2,
            size,
        );
        expect(bundles.map((b: ReviewerBundle): string => `${b.checklistIds.join('+')}=${b.cost}`)).toEqual(['big=80', 'docs=45']);
    });
});

describe('the printed roster (#1579)', () => {
    function input(root: string): ReviewReportInput {
        const i = new ReviewReportInput(root, FEATURE, path.join(root, 'summary.json'), 'gh 1579');
        i.applicableCount = 3;
        i.definedCount = 3;
        i.reviewer = new ReviewerAgentPolicy('webpieces-reviewer', 2);
        for (const id of ['a', 'b', 'c']) {
            const b = new ReviewerBriefing('webpieces-reviewer', id, root);
            b.required = true;
            b.myFiles = [new BriefedFile(`src/${id}.ts`, '')];
            i.briefings.push(b);
        }
        return i;
    }

    it('with tiers: reports the measurement, the tier and each agent\'s bundle', () => {
        const root = specTempDirs.make('wp-tiers-report-');
        const i = input(root);
        i.tiers = tieredConfig().reviewer.tiers;
        const sizing = new ReviewerSizing(new DiffSize(42, 3, ['pnpm-lock.yaml'], {}), 1, 2, 2);
        sizing.bundles = [new ReviewerBundle(1, ['a', 'c'], 60), new ReviewerBundle(2, ['b'], 55)];
        i.sizing = sizing;
        const out = feature.container.get(ReviewReport).render(i);
        expect(out).toContain('Diff size: 42 changed line(s) (added + deleted) over 3 file(s)');
        expect(out).toContain('1 generated file(s) left out: pnpm-lock.yaml');
        expect(out).toContain('Tier 2 of 3 (≤ 100 lines, ≤ 3 files) → 2 agent(s)');
        expect(out).toContain('Spawn EXACTLY 2 subagent(s) of type `webpieces-reviewer` in parallel (in ONE message)');
        expect(out).toContain('Agent 1 (estimated cost 60): writes verdicts for a, c');
        expect(out).toContain('Agent 2 (estimated cost 55): writes verdicts for b');
        expect(out).toContain('reviews 2 file(s): src/a.ts, src/c.ts');
        expect(out).not.toContain('AT MOST');
    });

    it('with a plain number: exactly today\'s "AT MOST N" wording, no tier roster', () => {
        const out = feature.container.get(ReviewReport).render(input(specTempDirs.make('wp-tiers-report-')));
        expect(out).toContain('AT MOST 2 subagent(s) of type `webpieces-reviewer` (commands.pr-gate.reviewerAgents = 2)');
        expect(out).not.toContain('Spawn EXACTLY');
        expect(out).not.toContain('Diff size:');
    });
});

describe('wp-write-review refuses a verdict from the wrong agent (#1579)', () => {
    const reviewJson = new ReviewJsonService();
    const receipts = new ReviewStageReceiptService(reviewJson);
    const stamps = new ReviewIdentityStampService();

    function briefedDir(): string {
        const dir = specTempDirs.make('wp-tiers-write-');
        const receipt = new ReviewStageReceipt('c0ffee', true, 'pnpm build', '', ['a', 'b', 'c']);
        receipt.scopeHashes = { a: 'sa', b: 'sb', c: 'sc' };
        receipt.round = 1;
        receipt.maxReviewerRounds = 2;
        receipt.reviewerAgentCap = 2;
        const sizing = new ReviewerSizing(new DiffSize(500, 4, [], {}), 1, 2, 2);
        sizing.bundles = [new ReviewerBundle(1, ['a', 'b'], 90), new ReviewerBundle(2, ['c'], 80)];
        receipt.reviewerSizing = sizing;
        receipts.write(dir, FEATURE, receipt);
        return dir;
    }

    function command(): WriteReviewCommand {
        return new WriteReviewCommand(
            new RepoRootFinder(), new FixedBranchName(), receipts, new ReviewerIdentityResolver(stamps),
            new VerdictProvenanceService(reviewJson, new AtomicFile()), reviewJson,
            new DesignLocator(gitCheckout, new WorkRecordReader()),
        );
    }

    async function submit(dir: string, id: string, agentId: string): Promise<void> {
        stamps.write(dir, new ReviewIdentityStamp(id, 'claude-code', 'sess-1', agentId, 'webpieces-reviewer', dir, new Date().toISOString()));
        const json = JSON.stringify({ id, status: 'green', agent: 'claude-code', model: 'm', output: `reviewed ${id}` });
        await command().run(new WriteReviewOptions(id, json, dir, PR_STAGE));
    }

    it('accepts each agent submitting its own bundle, and refuses agent 1 submitting agent 2\'s checklist', async () => {
        const dir = briefedDir();
        await submit(dir, 'a', 'agent-one');
        await submit(dir, 'b', 'agent-one');
        await expect(submit(dir, 'c', 'agent-one')).rejects.toThrow(
            '"c" was assigned to reviewer agent 2, but this verdict comes from the context that already submitted "a" for reviewer agent 1',
        );
        await submit(dir, 'c', 'agent-two');
        expect(fs.existsSync(reviewJson.checklistResultPath(reviewJson.summaryJsonPath(dir, FEATURE), 'c', 1))).toBe(true);
    });

    it('refuses the reverse order too — a bundle-2 agent reaching into bundle 1', async () => {
        const dir = briefedDir();
        await submit(dir, 'c', 'agent-two');
        await expect(submit(dir, 'a', 'agent-two')).rejects.toThrow('"a" was assigned to reviewer agent 1');
    });
});
