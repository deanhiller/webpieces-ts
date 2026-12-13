import { specTempDirs } from '@webpieces/tooling-testkit';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { AtomicFile, gitCheckout } from '@webpieces/tooling-common';
import { WorkRecordReader } from '@webpieces/repo-workflow-core';
import { DesignLocator } from './design-locator';
import { DesignDocReader } from './design-doc';
import { toError } from '@webpieces/tooling-common/to-error';
import { PR_STAGE, CK_ORANGE_FIXED, CK_OVERRIDDEN, ChecklistDefinition, ChecklistInstructionsService, DiffScope, REVIEWER_AGENTS_PLACEHOLDER, RepoRootFinder, RequiredChecklist, ReviewJsonService, ReviewerAgentPolicy, toChecklist } from '@webpieces/rules-config';
import { AiBranchName } from './git-readAiBranchName';
import { BranchNaming } from './branch-naming';
import { ChecklistDetector } from './checklist-detector';
import { ChecklistScan, ChecklistScanOptions, ChecklistScanner } from './checklist-scanner';
import { ChecklistScopeHasher } from './checklist-scope-hasher';
import { DiffBasisResolver } from './diff-basis';
import { PrContextWriter } from './pr-context-writer';
import { ReviewRoundStateService, ROUND_ACTION_FINISH, ROUND_ACTION_REVIEW } from './review-round-state';
import { ReviewStageReceipt, ReviewStageReceiptService } from './review-stage-receipt';
import { ReviewPolicyGate } from './review-policy-gate';
import { ReviewerVerdictGate } from './reviewer-verdict-gate';
import {
    STANDING_CARRIED, SubmittedVerdict, VerdictProvenance, VerdictProvenanceService, VerdictStanding,
} from './verdict-provenance';
import { WriteReviewFixesCommand, WriteReviewFixesOptions } from '../commands/write-review-fixes-command';
import { PrGateFeature, CapturedOutput } from '../../__tests__/feature-harness';
import { PrGateApp } from '../pr-gate-app';
import { RepoConfigFixture } from './repo-config-testkit';
import { WorkTicket } from './work-ticket';
import { QueuePriority } from '../buildd/build-daemon-protocol';
import { ScriptedRepo } from '../../__tests__/scripted-repo';

/**
 * Issue #1053 end to end: `maxReviewerRounds` is a HARD ceiling ("1 round means 1 round"), the final round
 * has no red — it has ORANGE, fixed once and never re-reviewed — the checklist set is frozen at the
 * briefing, and staleness never demands a review. Each spec replays a branch against the real scan, round
 * planner, fix recorder and finish gate, with verdicts written as `wp-write-review` writes them. The branch's
 * history is a {@link ScriptedRepo}: the shipped container's git edge answers from it, so no git runs (#1381).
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

const reviewJson = new ReviewJsonService();
const provenance = new VerdictProvenanceService(reviewJson, new AtomicFile());
const receipts = new ReviewStageReceiptService(reviewJson);
// The program and its scratch repository, fresh for every test. `rounds` is the production round planner
// from the shipped container, so its git is the scripted repository.
let feature: PrGateFeature;
let repoModel: ScriptedRepo;
let rounds: ReviewRoundStateService;

beforeEach(async () => {
    feature = await PrGateFeature.create();
    rounds = feature.container.get(ReviewRoundStateService);
});
const gate = new ReviewerVerdictGate(reviewJson, new ChecklistInstructionsService(reviewJson));
const POLICY = new ReviewerAgentPolicy('webpieces-reviewer', REVIEWER_AGENTS_PLACEHOLDER);

// One always-on checklist (no patterns: the WHOLE diff is its scope), one scoped to TypeScript, and one that
// only a later commit touching an .env file ever triggers — the #1355 shape.
const ISSUE = 'issue-requirements-reviewer';
const ERRORS = 'error-handling-reviewer';
const SECRETS = 'config-secrets-reviewer';
const CHECKLISTS: ChecklistDefinition[] = [
    toChecklist({ id: ISSUE, required: true }, POLICY),
    toChecklist({ id: ERRORS, patterns: ['**/*.ts'], required: true }, POLICY),
    toChecklist({ id: SECRETS, patterns: ['**/*.env'], required: true }, POLICY),
];

function scanner(): ChecklistScanner {
    const c = feature.container;
    return new ChecklistScanner(
        new FixedBranchName(), c.get(ChecklistDetector), c.get(DiffScope), c.get(DiffBasisResolver),
        c.get(PrContextWriter), reviewJson, c.get(ChecklistScopeHasher), provenance, receipts, rounds,
    );
}

function commit(dir: string, file: string, body: string): void {
    expect(dir).toBe(repoModel.root);
    repoModel.write(file, body);
    repoModel.commitAll(`edit ${file}`);
}

function summaryPath(dir: string): string {
    return reviewJson.summaryJsonPath(dir, FEATURE);
}

function repo(): string {
    const dir = specTempDirs.make('wp-orange-');
    repoModel = ScriptedRepo.init(dir, 'main', feature.git);
    fs.writeFileSync(path.join(dir, '.gitignore'), '.webpieces/\n');
    commit(dir, 'README.md', '# base\n');
    repoModel.checkoutNewBranch('dean/feat');
    commit(dir, 'store.ts', 'export function load(): string { try { return read(); } catch { return ""; } }\n');
    return dir;
}

/** Stage ② briefing `ids` for `round` of `maxRounds` at the current HEAD — the receipt it writes. */
async function brief(dir: string, round: number, maxRounds: number, ids: string[]): Promise<ReviewStageReceipt> {
    const scan = await scanner().scan(dir, CHECKLISTS, new ChecklistScanOptions(maxRounds, false, ''));
    const receipt = new ReviewStageReceipt(scan.basis.headSha, true, 'pnpm build', 'now', ids);
    receipt.scopeHashes = scan.scopeHashes;
    receipt.round = round;
    receipt.maxReviewerRounds = maxRounds;
    receipts.write(dir, FEATURE, receipt);
    return receipt;
}

/** A reviewer subagent's verdict, written exactly where and how `wp-write-review` writes it. */
function submit(dir: string, receipt: ReviewStageReceipt, id: string, status: string, output: string): void {
    const record = new VerdictProvenance(id, 'claude-code', 'sess-1', `agent-${id}-${receipt.round}`, 'webpieces-reviewer',
        receipt.headSha, receipt.scopeHashes[id] ?? '');
    record.round = receipt.round;
    provenance.write(summaryPath(dir), new SubmittedVerdict(id, status, 'claude', 'opus', output), record);
}

/** The author fixes `ids` and records it through the real `pnpm wp-write-review-fixes` command. */
async function fixAndRecord(dir: string, ids: string[], body: string): Promise<void> {
    commit(dir, 'store.ts', body);
    await record(dir, ids);
}

/** `pnpm wp-write-review-fixes` alone, over whatever HEAD is now. */
async function record(dir: string, ids: string[]): Promise<void> {
    const json = JSON.stringify({
        agent: 'claude', model: 'opus',
        responses: ids.map((id: string): Record<string, unknown> => ({ checklistId: id, resolution: `fixed ${id}: corrupt JSON now throws`, files: ['store.ts'] })),
    });
    const cmd = new WriteReviewFixesCommand(new RepoRootFinder(), new FixedBranchName(), receipts, rounds, new DesignLocator(gitCheckout, new WorkRecordReader()), new DesignDocReader());
    const out = vi.spyOn(process.stdout, 'write').mockImplementation((): boolean => true);
    // webpieces-disable no-unmanaged-exceptions -- restore stdout whatever the command does; the caller asserts on the outcome
    // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
    try {
        await cmd.run(new WriteReviewFixesOptions(json, dir, PR_STAGE));
    } finally {
        out.mockRestore();
    }
}

/** The scan exactly as `wp-finish-upsert-pr` hands it to its gate. */
function finishScan(dir: string, maxRounds: number): Promise<ChecklistScan> {
    return scanner().scan(dir, CHECKLISTS, new ChecklistScanOptions(maxRounds, true, ''));
}

async function planOf(dir: string, maxRounds: number): Promise<string> {
    const scan = await finishScan(dir, maxRounds);
    return (await rounds.plan(dir, scan.summaryPath, receipts.read(dir, FEATURE), maxRounds, scan.basis)).action;
}

function ids(list: readonly RequiredChecklist[]): string[] {
    return list.map((r: RequiredChecklist): string => r.id);
}

function standingOf(scan: ChecklistScan, id: string): VerdictStanding | undefined {
    return scan.standings.find((s: VerdictStanding): boolean => s.checklistId === id);
}

// The finish gate's refusal, or '' when it lets the PR through.
function refusal(scan: ChecklistScan): string {
    // webpieces-disable no-unmanaged-exceptions -- the refusal text IS the assertion subject
    // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
    try {
        gate.assertEveryReviewerRan(scan);
        return '';
    } catch (err: unknown) {
        const error = toError(err);
        return error.message;
    }
}

/** Persisted output of the pre-contract release, before any authentic verdict is submitted. */
async function legacyBrief(dir: string, round: number, cap: number, roster: string[]): Promise<ReviewStageReceipt> {
    const receipt = await brief(dir, round, cap, roster);
    const folder = path.dirname(summaryPath(dir));
    const file = path.join(folder, 'review-stage.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const key of ['reviewContractVersion', 'reviewPolicyVersion', 'reviewPolicies', 'evidenceContracts']) delete raw[key];
    fs.writeFileSync(file, JSON.stringify(raw));
    for (const name of fs.readdirSync(folder))
        if (/^review-selection-round\d+\.json$/.test(name)) fs.unlinkSync(path.join(folder, name));
    return receipt;
}

describe('upgrade with completed legacy rounds and carried original verdicts (#1559)', () => {
    it.each([false, true])('finishes round2 without rewriting earlier evidence (tampered verdict: %s)', async (tampered) => {
        const dir = repo();
        const one = await legacyBrief(dir, 1, 2, [ISSUE, ERRORS]);
        submit(dir, one, ISSUE, 'green', 'accepted original round1');
        submit(dir, one, ERRORS, 'red', 'throw on corrupt JSON');
        await fixAndRecord(dir, [ERRORS], 'export function load(): string { return read(); }\n');
        const two = await legacyBrief(dir, 2, 2, [ERRORS]);
        submit(dir, two, ERRORS, 'green', 'accepted original round2');
        const folder = path.dirname(summaryPath(dir));
        if (tampered) {
            const file = path.join(folder, `review-round1-${ISSUE}.json`);
            const verdict = JSON.parse(fs.readFileSync(file, 'utf8'));
            verdict.output = 'changed after the genuine submission';
            fs.writeFileSync(file, JSON.stringify(verdict));
        }
        const before = new Map(fs.readdirSync(folder).filter((name) => fs.statSync(path.join(folder, name)).isFile()).map((name) => [name, fs.readFileSync(path.join(folder, name))]));
        const scan = await finishScan(dir, 2);
        expect(refusal(scan) === '').toBe(!tampered);
        if (!tampered) {
            expect(scan.outstanding).toEqual([]);
            expect(standingOf(scan, ISSUE)?.fromSha).toBe(one.headSha);
            expect(() => new ReviewPolicyGate().assert(summaryPath(dir), dir)).not.toThrow();
            expect(await planOf(dir, 2)).toBe(ROUND_ACTION_FINISH);
        } else expect(standingOf(scan, ISSUE)?.standing).toBe('rejected');
        for (const [name, bytes] of before) expect(fs.readFileSync(path.join(folder, name))).toEqual(bytes);
        expect(fs.existsSync(path.join(folder, 'review-selection-round1.json'))).toBe(false);
    });
    it('the normal review stage advances a legacy workflow within its original budget and keeps carried reviews', async () => {
        const dir = repo();
        const configFixture = new RepoConfigFixture();
        const config = configFixture.load();
        const settings = (config['commands'] as Record<string, Record<string, unknown>>)['pr-gate'];
        settings['buildCommand'] = 'echo fresh-mocked-build';
        settings['maxReviewerRounds'] = 3;
        settings['reviewerAgents'] = 1;
        settings['checklists'] = [ISSUE, ERRORS].map((id) => ({ id, required: true, doc: `checklists/${id}.md`, patterns: ['**'] }));
        for (const id of [ISSUE, ERRORS]) repoModel.write(`checklists/${id}.md`, 'Check this change');
        configFixture.writeTo(dir, config);
        repoModel.commitAll('client policy');
        const one = await legacyBrief(dir, 1, 3, [ISSUE, ERRORS]);
        submit(dir, one, ISSUE, 'green', 'accepted original round1');
        submit(dir, one, ERRORS, 'red', 'throw on corrupt JSON');
        await fixAndRecord(dir, [ERRORS], 'export function load(): string { return read(); }\n');
        const two = await legacyBrief(dir, 2, 3, [ERRORS]);
        submit(dir, two, ERRORS, 'red', 'trim the value too');
        await fixAndRecord(dir, [ERRORS], 'export function load(): string { return read().trim(); }\n');
        const original = fs.readFileSync(path.join(path.dirname(summaryPath(dir)), `review-round1-${ISSUE}.provenance.json`));
        feature.git.respond(['status', '--porcelain'], feature.git.ok());
        feature.git.respond(['-C', dir, 'rev-parse', '--short', 'HEAD'], feature.git.ok(repoModel.headSha().slice(0, 8)));
        feature.processes.respondToShell('echo fresh-mocked-build', feature.processes.exited(0, 'passed'));
        const cwd = vi.spyOn(process, 'cwd').mockReturnValue(dir);
        const output = CapturedOutput.start();
        try {
            await feature.container.get(PrGateApp).reviewUpsertPr(new WorkTicket('none', ''), QueuePriority.NORMAL);
        } finally {
            output.stop();
            cwd.mockRestore();
        }
        const three = receipts.read(dir, FEATURE)!;
        expect(three.round).toBe(3);
        expect(three.maxReviewerRounds).toBe(3);
        expect(three.reviewersBriefed).toEqual([ERRORS]);
        submit(dir, three, ERRORS, 'green', 'fixed at final permitted round');
        const scan = await finishScan(dir, 3);
        expect(refusal(scan)).toBe('');
        expect(() => new ReviewPolicyGate().assert(summaryPath(dir), dir)).not.toThrow();
        expect(fs.readFileSync(path.join(path.dirname(summaryPath(dir)), `review-round1-${ISSUE}.provenance.json`))).toEqual(original);
        expect(fs.existsSync(path.join(path.dirname(summaryPath(dir)), 'review-selection-round1.json'))).toBe(false);
    });
    it('does not treat a missing earlier modern snapshot as legacy history', async () => {
        const dir = repo();
        const one = await brief(dir, 1, 2, [ISSUE, ERRORS]);
        submit(dir, one, ISSUE, 'green', 'accepted modern round1');
        submit(dir, one, ERRORS, 'red', 'throw on corrupt JSON');
        await fixAndRecord(dir, [ERRORS], 'export function load(): string { return read(); }\n');
        const two = await brief(dir, 2, 2, [ERRORS]);
        submit(dir, two, ERRORS, 'green', 'accepted modern round2');
        fs.unlinkSync(path.join(path.dirname(summaryPath(dir)), 'review-selection-round1.json'));
        await expect(finishScan(dir, 2)).rejects.toThrow('Original contract selection unknown');
        expect(() => new ReviewPolicyGate().assert(summaryPath(dir), dir)).toThrow('Original contract selection unknown');
    });
});

describe('maxReviewerRounds: 1 — round 1 is the final round, and it ends orange → fix → finish', () => {
    it('legacy accepted reviews and final author fixes finish after upgrade without migration', async () => {
        const dir = repo();
        const receipt = await brief(dir, 1, 1, [ISSUE, ERRORS]);
        const folder = path.dirname(summaryPath(dir));
        const file = path.join(folder, 'review-stage.json');
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        for (const key of [
            'reviewContractVersion',
            'reviewPolicyVersion',
            'reviewPolicies',
            'evidenceContracts',
        ])
            delete raw[key];
        fs.writeFileSync(file, JSON.stringify(raw));
        fs.unlinkSync(path.join(folder, 'review-selection-round1.json'));
        submit(dir, receipt, ISSUE, 'green', 'original genuine review');
        submit(dir, receipt, ERRORS, 'orange', 'throw on corrupt JSON');
        const originalVerdict = fs.readFileSync(path.join(folder, `review-round1-${ERRORS}.json`));
        const originalProvenance = fs.readFileSync(
            path.join(folder, `review-round1-${ERRORS}.provenance.json`),
        );
        await fixAndRecord(dir, [ERRORS], 'export function load(): string { return read(); }\n');
        const originalFixes = fs.readFileSync(path.join(folder, 'review-round1-fixes.json'));
        // Upgraded client policy must not impose visual contracts on the completed legacy round.
        const changed = CHECKLISTS.map((entry) =>
            Object.assign(
                Object.create(Object.getPrototypeOf(entry)) as ChecklistDefinition,
                entry,
                { evidenceContract: 'visual-v1' },
            ),
        );
        const scan = await scanner().scan(dir, changed, new ChecklistScanOptions(1, true, ''));
        expect(refusal(scan)).toBe('');
        expect(scan.outstanding).toEqual([]);
        expect(await planOf(dir, 1)).toBe(ROUND_ACTION_FINISH);
        expect(fs.readFileSync(path.join(folder, `review-round1-${ERRORS}.json`))).toEqual(
            originalVerdict,
        );
        expect(
            fs.readFileSync(path.join(folder, `review-round1-${ERRORS}.provenance.json`)),
        ).toEqual(originalProvenance);
        expect(fs.readFileSync(path.join(folder, 'review-round1-fixes.json'))).toEqual(
            originalFixes,
        );
        expect(fs.existsSync(path.join(folder, 'review-round2-errors.json'))).toBe(false);
    });

    it('refuses the orange once, then passes after the fix is recorded — with no second reviewer spawn', async () => {
        const dir = repo();
        const receipt = await brief(dir, 1, 1, [ISSUE, ERRORS]);
        submit(dir, receipt, ISSUE, 'yellow', 'ticket asks for a doc note too');
        submit(dir, receipt, ERRORS, 'orange', 'the catch-all treats a corrupt JSON file as absent');

        const before = refusal(await finishScan(dir, 1));
        expect(before).toContain('1 ORANGE');
        expect(before).toContain('pnpm wp-write-review-fixes');
        expect(before).not.toContain('You MUST run these');
        expect(await planOf(dir, 1)).toBe(ROUND_ACTION_FINISH);

        await fixAndRecord(dir, [ERRORS], 'export function load(): string { return read(); }\n');

        const after = await finishScan(dir, 1);
        expect(after.outstanding).toEqual([]);
        expect(refusal(after)).toBe('');
        const verdict = reviewJson.resolveVerdict(new RequiredChecklist(ERRORS, POLICY, '', []), after.results);
        expect(verdict.status).toBe(CK_ORANGE_FIXED);
        expect(verdict.detail).toMatch(/^orange at [0-9a-f]{8}, author-fixed in [0-9a-f]{8}, not re-reviewed: fixed error-handling-reviewer/);
        expect(after.orangeFixes[ERRORS]).toBe(verdict.detail);
        // …and stage ② agrees: no further round, ever.
        expect(await planOf(dir, 1)).toBe(ROUND_ACTION_FINISH);
    });

    it('the recorded fix keeps holding after later commits — staleness never re-opens the review', async () => {
        const dir = repo();
        const receipt = await brief(dir, 1, 1, [ISSUE, ERRORS]);
        submit(dir, receipt, ISSUE, 'green', 'ok');
        submit(dir, receipt, ERRORS, 'orange', 'throw on corrupt JSON');
        await fixAndRecord(dir, [ERRORS], 'export function load(): string { return read(); }\n');
        commit(dir, 'store.ts', 'export function load(): string { return read().trim(); }\n');
        commit(dir, 'NOTES.md', 'follow-up\n');

        const scan = await finishScan(dir, 1);
        expect(standingOf(scan, ISSUE)?.standing).toBe(STANDING_CARRIED);
        expect(scan.outstanding).toEqual([]);
        expect(refusal(scan)).toBe('');
        expect(await planOf(dir, 1)).toBe(ROUND_ACTION_FINISH);
    });

    it('never overwrites a record that still holds: a second wp-write-review-fixes is refused', async () => {
        const dir = repo();
        const receipt = await brief(dir, 1, 1, [ERRORS]);
        submit(dir, receipt, ERRORS, 'orange', 'throw on corrupt JSON');
        await fixAndRecord(dir, [ERRORS], 'export function load(): string { return read(); }\n');
        await expect(fixAndRecord(dir, [ERRORS], 'export function load(): string { return read() ?? ""; }\n'))
            .rejects.toThrow(/already recorded .* still holds/);
    });

    // The shape every PR update takes: wp-start-upsert-pr rebuilds the branch as ONE squash commit off main,
    // so the recorded fix commit leaves HEAD's history. Re-recording must be the way past it, never a loop.
    it('after a squash-update, the stale record stops counting, re-recording is accepted, and the old one is kept', async () => {
        const dir = repo();
        const receipt = await brief(dir, 1, 1, [ISSUE, ERRORS]);
        submit(dir, receipt, ISSUE, 'green', 'ok');
        submit(dir, receipt, ERRORS, 'orange', 'throw on corrupt JSON');
        await fixAndRecord(dir, [ERRORS], 'export function load(): string { return read(); }\n');
        repoModel.resetSoft('main');
        repoModel.commitIndex('Squash merge of dean/feat');

        expect(refusal(await finishScan(dir, 1))).toContain('1 ORANGE');
        await record(dir, [ERRORS]);
        expect(refusal(await finishScan(dir, 1))).toBe('');
        const fixes = rounds.fixesPath(summaryPath(dir), 1);
        expect(fs.existsSync(`${fixes}.superseded-1`)).toBe(true);
        expect(rounds.highestRound(summaryPath(dir))).toBe(1);
        expect(await planOf(dir, 1)).toBe(ROUND_ACTION_FINISH);
    });
});

describe('maxReviewerRounds: 2 — round 1 red → fix → round 2 (final) is orange-only', () => {
    it('re-briefs ONLY the red, keeps round 1 on disk, and the final orange ships once its fix is recorded', async () => {
        const dir = repo();
        const round1 = await brief(dir, 1, 2, [ISSUE, ERRORS]);
        submit(dir, round1, ISSUE, 'green', 'ok');
        submit(dir, round1, ERRORS, 'red', 'the catch-all hides corrupt JSON');
        await fixAndRecord(dir, [ERRORS], 'export function load(): string { try { return read(); } catch (e) { throw e; } }\n');

        const scan = await finishScan(dir, 2);
        const plan = await rounds.plan(dir, scan.summaryPath, receipts.read(dir, FEATURE), 2, scan.basis);
        expect(plan.action).toBe(ROUND_ACTION_REVIEW);
        expect(plan.round).toBe(2);
        expect(plan.redChecklistIds).toEqual([ERRORS]);

        const round2 = await brief(dir, 2, 2, [ERRORS]);
        submit(dir, round2, ERRORS, 'orange', 'rethrowing loses the file path; wrap it');
        expect(await planOf(dir, 2)).toBe(ROUND_ACTION_FINISH);
        expect(refusal(await finishScan(dir, 2))).toContain('1 ORANGE');

        await fixAndRecord(dir, [ERRORS], 'export function load(): string { return read(); }\n');
        const done = await finishScan(dir, 2);
        expect(refusal(done)).toBe('');
        expect(fs.existsSync(reviewJson.checklistResultPath(summaryPath(dir), ERRORS, 1))).toBe(true);
        expect(fs.existsSync(rounds.fixesPath(summaryPath(dir), 1))).toBe(true);
        expect(fs.existsSync(rounds.fixesPath(summaryPath(dir), 2))).toBe(true);
        expect(await planOf(dir, 2)).toBe(ROUND_ACTION_FINISH);
    });

    it('round 1 all green + a later commit → no round 2 is ever demanded (staleness never re-reviews)', async () => {
        const dir = repo();
        const receipt = await brief(dir, 1, 2, [ISSUE, ERRORS]);
        submit(dir, receipt, ISSUE, 'green', 'ok');
        submit(dir, receipt, ERRORS, 'yellow', 'consider a typed error');
        commit(dir, 'store.ts', 'export function load(): string { return read(); }\n');

        const scan = await finishScan(dir, 2);
        expect(standingOf(scan, ERRORS)?.standing).toBe(STANDING_CARRIED);
        expect(scan.outstanding).toEqual([]);
        expect(refusal(scan)).toBe('');
        expect(await planOf(dir, 2)).toBe(ROUND_ACTION_FINISH);
    });
});

describe('the checklist set is FROZEN at the briefing', () => {
    it('a checklist first triggered after the briefing is "not reviewed", never owed, and does not block', async () => {
        const dir = repo();
        const receipt = await brief(dir, 1, 1, [ISSUE, ERRORS]);
        submit(dir, receipt, ISSUE, 'green', 'ok');
        submit(dir, receipt, ERRORS, 'green', 'ok');
        commit(dir, 'deploy.env', 'API_KEY=placeholder\n');

        const scan = await finishScan(dir, 1);
        expect(ids(scan.notBriefed)).toEqual([SECRETS]);
        expect(ids(scan.applicable)).not.toContain(SECRETS);
        expect(scan.outstanding).toEqual([]);
        expect(refusal(scan)).toBe('');
        expect(await planOf(dir, 1)).toBe(ROUND_ACTION_FINISH);
    });

    it('before any round starts the set is NOT frozen: the scan still matches the diff', async () => {
        const dir = repo();
        commit(dir, 'deploy.env', 'API_KEY=placeholder\n');
        const scan = await finishScan(dir, 1);
        expect(ids(scan.applicable)).toContain(SECRETS);
        expect(scan.notBriefed).toEqual([]);
    });
});

describe('the round is derived from the files — there is no separate counter to reset', () => {
    it('with the receipt gone, the round, roster and reviewed HEAD come back from the round files', async () => {
        const dir = repo();
        const receipt = await brief(dir, 1, 1, [ISSUE, ERRORS]);
        submit(dir, receipt, ISSUE, 'green', 'ok');
        submit(dir, receipt, ERRORS, 'orange', 'throw on corrupt JSON');
        fs.rmSync(receipts.receiptPath(dir, FEATURE));

        const snap = rounds.snapshot(summaryPath(dir), null);
        expect(snap.round).toBe(1);
        expect(snap.roster).toEqual([ERRORS, ISSUE].sort());
        expect(snap.headSha).toBe(receipt.headSha);
        expect(snap.complete).toBe(true);
    });
});

/** Issue #1053 section E (shipped in #1052): a human override is honoured even when staleness is judged first. */
describe('an in-session human override wins over staleness (regression)', () => {
    it('a STALE red whose checklist carries a human override counts', async () => {
        const dir = repo();
        const receipt = await brief(dir, 1, 2, [ISSUE, ERRORS]);
        submit(dir, receipt, ISSUE, 'green', 'ok');
        submit(dir, receipt, ERRORS, 'red', 'the catch-all hides corrupt JSON');
        commit(dir, 'store.ts', 'export function load(): string { return read(); }\n');
        fs.writeFileSync(path.join(path.dirname(summaryPath(dir)), `override-${ERRORS}.json`), JSON.stringify({
            checklistId: ERRORS, authorizedBy: 'human, in-session', authorizedAt: '2026-09-27T12:00:00Z',
            reason: 'Dean: ship it, tracked in a follow-up',
        }));

        const scan = await finishScan(dir, 2);
        expect(standingOf(scan, ERRORS)?.standing).toBe(STANDING_CARRIED);
        expect(standingOf(scan, ERRORS)?.reason).toContain('human override');
        expect(reviewJson.resolveVerdict(new RequiredChecklist(ERRORS, POLICY, '', []), scan.results).status).toBe(CK_OVERRIDDEN);
        expect(ids(scan.outstanding)).not.toContain(ERRORS);
    });
});
