import 'reflect-metadata';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';

import {
    ReviewJsonService,
    ReviewVerdictHash,
    VisualDecision,
    VisualReviewContract,
    RequiredChecklist,
    ReviewerAgentPolicy,
} from '@webpieces/rules-config';

import { PrGateFeature } from '../../__tests__/feature-harness';

import { VisualFixture } from '../../__tests__/visual-fixture';
let f: VisualFixture;
beforeEach(async () => {
    f = new VisualFixture(await PrGateFeature.create());
});
afterEach(() => {
    vi.restoreAllMocks();
});

describe('source CLI visual evidence contract at both stages', () => {
    it.each(['{', 'null', '[]'])(
        'malformed selection JSON %s is a contextual rejection at actual design finish',
        async (bytes: string) => {
            f.writeConfig(false);
            await f.brief();
            await f.submit(undefined);
            const file = path.join(f.dir, 'review-selection-round1.json');
            fs.writeFileSync(file, bytes);
            const finish = await f.finishDesign();
            expect(finish.code).toBe(1);
            expect(finish.error).toContain('Invalid JSON artifact');
            expect(finish.error).toContain(file);
            expect(finish.error).not.toContain('TypeError');
        },
    );
    it.each(['green', 'yellow'])(
        'explicit none survives later visual policy at design finish (%s)',
        async (status: string) => {
            f.writeConfig(false);
            expect((await f.brief()).code).toBeNull();
            expect((await f.submit(undefined, status)).code).toBeNull();
            f.writeConfig(true);
            expect((await f.finishDesign()).code).toBeNull();
            const receipt = JSON.parse(
                fs.readFileSync(path.join(f.dir, 'review-stage.json'), 'utf8'),
            );
            expect(receipt.evidenceContracts).toEqual({});
            expect(
                fs.existsSync(
                    new VisualReviewContract().frozenPath(
                        path.join(f.dir, 'design.json'),
                        'visual',
                        1,
                    ),
                ),
            ).toBe(false);
        },
    );
    it('PR max1 retains explicit none through repeated current-policy refresh', async () => {
        f.writeConfig(false);
        await f.brief();
        expect((await f.submit(undefined)).code).toBeNull();
        expect((await f.finishDesign()).code).toBeNull();
        f.beginImplementation();
        expect((await f.cli('wp-review-upsert-pr', ['gh', '1544'])).code).toBeNull();
        expect((await f.submit(undefined)).code).toBeNull();
        const file = f.reviewJson.checklistResultPath(f.prAnchor, 'visual', 1);
        const original = fs.readFileSync(file, 'utf8');
        f.writeConfig(true);
        for (let update = 0; update < 2; update++) {
            expect((await f.cli('wp-review-upsert-pr', ['gh', '1544'])).code).toBeNull();
            const finish = await f.cli('wp-finish-upsert-pr', ['gh', '1544']);
            expect(finish.error).not.toMatch(/never ran|Missing frozen|NO PR —/);
            expect(finish.error).toContain('summary.json');
        }
        expect(fs.readFileSync(file, 'utf8')).toBe(original);
    });
    it('selected visual remains required after opt-out; missing supporting artifact is rejected, never an absent review', async () => {
        await f.brief();
        await f.prBrief();
        expect((await f.submit(f.evidence())).code).toBeNull();
        f.writeConfig(false);
        fs.unlinkSync(new VisualReviewContract().frozenPath(f.prAnchor, 'visual', 1));
        const finish = await f.cli('wp-finish-upsert-pr', ['gh', '1544']);
        expect(finish.code).toBe(1);
        expect(finish.error).toContain('Missing frozen visual');
        expect(finish.error).toContain('existing review');
        expect(finish.error).not.toContain('never ran');
    });
    // webpieces-disable no-any-unknown -- deliberately malformed JSON values exercise the persisted policy boundary
    it.each([undefined, null, [], { visual: 4 }])(
        'unknown/malformed policy %j cannot become explicit none',
        async (selection: unknown) => {
            f.writeConfig(false);
            await f.brief();
            await f.submit(undefined);
            const receiptPath = path.join(f.dir, 'review-stage.json');
            const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
            receipt.evidenceContracts = selection;
            fs.writeFileSync(receiptPath, JSON.stringify(receipt));
            fs.unlinkSync(path.join(f.dir, 'review-selection-round1.json'));
            const finish = await f.finishDesign();
            expect(finish.code).toBe(1);
            expect(finish.error).toMatch(/Original contract/);
        },
    );
    it('generated design instructions freeze all body/comment references and require actual rendered comparisons', async () => {
        expect((await f.brief()).code).toBeNull();
        const instructions = fs.readFileSync(
            path.join(f.dir, 'instructions/visual.instructions.md'),
            'utf8',
        );
        expect(instructions).toContain('BODY AND EVERY COMMENT');
        expect(instructions).toContain('browser and mobile');
        expect(instructions).toContain('visualEvidence');
        expect((await f.submit(undefined)).error).toContain('visualEvidence');
    });
    it('rejects a source locator omitted from BOTH expected inventory and verdict, including issue comments', async () => {
        f.scope.references.pop();
        f.scope.pages.pop();
        f.saveScope();
        const run = await f.brief();
        expect(run.code).toBe(1);
        expect(run.error).toMatch(/missing mobile|missing from expected scope/);
    });
    it.each(['browser', 'mobile'])(
        'refuses a missing %s comparison instead of accepting a shared-theme verdict',
        async (platform) => {
            expect((await f.brief()).code).toBeNull();
            const e = f.evidence();
            e.comparisons = e.comparisons.filter((c) => c.referenceId !== platform);
            expect((await f.submit(e)).error).toContain('EVERY approved');
        },
    );
    it('refuses truncated/source-only HTML as a rendered inspection', async () => {
        await f.brief();
        const e = f.evidence();
        const html = f.artifact('truncated.html', '<html>truncated base64…');
        e.comparisons[0].referenceRender.path = html.path;
        e.comparisons[0].referenceRender.sha256 = html.sha256;
        expect((await f.submit(e)).error).toContain('Rendered image required');
    });
    it('no-visible-change rationale cannot discard approved visual pages', async () => {
        await f.brief();
        const e = f.evidence();
        e.applicability = 'no-visible-change';
        e.comparisons = [];
        expect((await f.submit(e)).error).toContain('cannot discard approved');
    });
    it('accepts complete design pairs and carries their immutable scope/hashes into design.md and implementation inputs', async () => {
        await f.brief();
        await f.prBrief();
        const md = fs.readFileSync(path.join(f.dir, 'design.md'), 'utf8');
        expect(md).toContain('Resolved visual evidence contract');
        const scope = JSON.parse(
            fs.readFileSync(path.join(f.dir, 'visual-design-resolved.json'), 'utf8'),
        );
        expect(scope.scope.references).toHaveLength(2);
        const prompt = fs.readFileSync(
            path.join(path.dirname(f.prAnchor), 'visual.instructions.md'),
            'utf8',
        );
        expect(prompt).toContain('ACTUAL application full-shell');
        const submitted = await f.submit(f.evidence());
        expect(submitted.error).toBe('');
        expect(submitted.code).toBeNull();
    });
    it.each(['fullShell', 'headSha', 'viewport', 'styles', 'sourceHash'])(
        'refuses incomplete/mismatched final actual %s evidence',
        async (field) => {
            await f.brief();
            await f.prBrief();
            const e = f.evidence();
            const c = e.comparisons[0];
            if (field === 'fullShell') c.fullShell = false;
            if (field === 'headSha') c.headSha = 'wrong';
            if (field === 'viewport') c.page = { ...c.page, width: 999 };
            if (field === 'styles') c.globalStyles = [];
            if (field === 'sourceHash') c.referenceRender.inputSha256 = 'c'.repeat(64);
            expect((await f.submit(e)).code).toBe(1);
        },
    );
    it('persisted evidence is included in the ONE public hash; editing it makes design finish refuse', async () => {
        await f.brief();
        expect((await f.submit(f.evidence())).code).toBeNull();
        const file = path.join(f.dir, 'review-round1-visual.json');
        const verdict = JSON.parse(fs.readFileSync(file, 'utf8'));
        const hash = new ReviewVerdictHash().canonical(verdict);
        verdict.visualEvidence.rationale = 'changed after review';
        expect(new ReviewVerdictHash().canonical(verdict)).not.toBe(hash);
        fs.writeFileSync(file, JSON.stringify(verdict));
        const finish = await f.finishDesign();
        expect(finish.code).toBe(1);
        expect(finish.error).toContain('EDITED');
    });
    it('final-round incomplete review stays ORANGE and author-only, without another review round', async () => {
        await f.brief();
        expect((await f.submit(undefined, 'orange')).code).toBeNull();
        expect((await f.finishDesign()).code).toBeNull();
        const md = fs.readFileSync(path.join(f.dir, 'design.md'), 'utf8');
        expect(md).toContain('not independently recertified');
        expect((await f.submit(f.evidence())).error).toContain('already has a verdict');
    });
    it('persisted positive evidence must still satisfy expected scope on read', async () => {
        await f.brief();
        await f.prBrief();
        expect((await f.submit(f.evidence())).code).toBeNull();
        const p = f.reviewJson.checklistResultPath(f.prAnchor, 'visual', 1);
        const verdict = JSON.parse(fs.readFileSync(p, 'utf8'));
        verdict.visualEvidence.comparisons.pop();
        fs.writeFileSync(p, JSON.stringify(verdict));
        const req = new RequiredChecklist(
            'visual',
            new ReviewerAgentPolicy('webpieces-reviewer', 1),
            '',
            [],
        );
        req.evidenceContract = 'visual-v1';
        const results = f.feature.container
            .get(ReviewJsonService)
            .loadChecklistResults(f.prAnchor, [req]);
        expect(results[0].problem).toContain('EVERY approved');
    });
    it('actual PR finish refuses incomplete positive evidence before publishing', async () => {
        await f.brief();
        await f.prBrief();
        expect((await f.submit(f.evidence())).code).toBeNull();
        const file = f.reviewJson.checklistResultPath(f.prAnchor, 'visual', 1);
        const verdict = JSON.parse(fs.readFileSync(file, 'utf8'));
        verdict.visualEvidence.comparisons.pop();
        fs.writeFileSync(file, JSON.stringify(verdict));
        const finish = await f.cli('wp-finish-upsert-pr', ['gh', '1544']);
        expect(finish.code).toBe(1);
        expect(finish.error).toMatch(/EVERY approved|NOT COUNTED|EDITED/);
        expect(f.feature.processes.commandLines().some((cmd) => cmd.includes('pr create'))).toBe(
            false,
        );
    });
    it('source changes/deletion after briefing refuse even when the retained render still exists', async () => {
        await f.brief();
        const e = f.evidence();
        fs.writeFileSync(f.scope.references[0].sourcePath, 'changed approved original');
        expect((await f.submit(e)).error).toContain('hash mismatch');
    });
    it('a context-only mobile reference cannot substitute for approved mobile coverage', async () => {
        f.scope.references[1].role = 'context';
        f.scope.references[1].reason = 'Trying to discard mobile';
        f.saveScope();
        expect((await f.brief()).error).toContain('no source reference');
    });
    it('scoped approved design/theme exceptions are preserved and cannot silently disappear', async () => {
        const decision = new VisualDecision();
        decision.id = 'composition';
        decision.referenceIds = ['browser'];
        decision.conflict = 'Mock background differs from default';
        decision.resolution = 'Use explicitly approved mock composition';
        decision.approvalUrl = f.scope.source.url + '#issuecomment-1';
        decision.attributes = ['background'];
        f.scope.decisions.push(decision);
        f.saveScope();
        await f.brief();
        const incomplete = f.evidence();
        incomplete.comparisons[0].decisionIds = [];
        expect((await f.submit(incomplete)).error).toContain('silently waived');
        const complete = await f.submit(f.evidence());
        expect(complete.error).toBe('');
        expect(complete.code).toBeNull();
    });
    it('missing scoped human approval is refused before briefing', async () => {
        const decision = new VisualDecision();
        decision.id = 'waived';
        decision.referenceIds = ['browser'];
        decision.conflict = 'theme';
        decision.resolution = 'ignore';
        decision.attributes = ['background'];
        f.scope.decisions.push(decision);
        f.saveScope();
        expect((await f.brief()).error).toContain('decision.approvalUrl');
    });
    it('process-only tasks retain contextual artifacts and require an independent nonvisual rationale', async () => {
        for (const ref of f.scope.references) {
            ref.role = 'context';
            ref.reason = 'Incident regression context; this task changes tooling only';
            ref.pageId = '';
        }
        f.scope.pages = [];
        f.saveScope();
        await f.brief();
        const e = f.evidence();
        e.applicability = 'no-visible-change';
        e.rationale = 'Tooling source only; approved UI belongs to another task';
        expect((await f.submit(e)).code).toBeNull();
    });
    it('magic-only truncated raster artifacts cannot count as inspected renders', async () => {
        fs.writeFileSync(f.image, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]));
        await f.brief();
        expect((await f.submit(f.evidence())).error).toContain('Rendered image required');
    });
    it.each(['mock.html', 'docs/mock.html', '../mock.png'])(
        'captures relative artifact %s even when omitted from BOTH inventories',
        async (locator) => {
            const capture = JSON.parse(fs.readFileSync(f.scope.source.path, 'utf8'));
            capture.comments[0].body += ` Also inspect [reference](${locator})`;
            fs.writeFileSync(f.scope.source.path, JSON.stringify(capture));
            f.scope.source.sha256 = createHash('sha256')
                .update(fs.readFileSync(f.scope.source.path))
                .digest('hex');
            f.saveScope();
            expect((await f.brief()).error).toContain(`missing from expected scope: ${locator}`);
        },
    );
    it('publication retains reviewed/current HEAD and scope/render hashes with honest later-change disclosure', async () => {
        await f.brief();
        await f.prBrief();
        const evidence = f.evidence();
        const audit = new VisualReviewContract().publication(
            f.prAnchor,
            'visual',
            1,
            evidence,
            'later-author-head',
        );
        expect(audit).toContain(f.head);
        expect(audit).toContain('later-author-head');
        expect(audit).toContain(evidence.scopeHash);
        expect(audit).toContain(evidence.comparisons[0].referenceRender.sha256);
        expect(audit).toContain('author-only; not independently recertified');
    });
    it('does not invent image references from .webpieces paths or nonimage suffixes', async () => {
        const capture = JSON.parse(fs.readFileSync(f.scope.source.path, 'utf8'));
        capture.body += ' /Users/example/.webpieces/design-review/design.json and mock.png.backup';
        fs.writeFileSync(f.scope.source.path, JSON.stringify(capture));
        f.scope.source.sha256 = createHash('sha256')
            .update(fs.readFileSync(f.scope.source.path))
            .digest('hex');
        f.saveScope();
        expect((await f.brief()).error).toBe('');
    });
    it('retains exact absolute artifact URLs with ports', async () => {
        const locator = 'https://localhost:3000/mock.html';
        const capture = JSON.parse(fs.readFileSync(f.scope.source.path, 'utf8'));
        capture.body = `Approved [reference](${locator})`;
        f.scope.references[0].locator = locator;
        fs.writeFileSync(f.scope.source.path, JSON.stringify(capture));
        f.scope.source.sha256 = createHash('sha256')
            .update(fs.readFileSync(f.scope.source.path))
            .digest('hex');
        f.saveScope();
        expect((await f.brief()).error).toBe('');
    });
    it('refuses an omitted absolute artifact URL with a port using its exact locator', async () => {
        const locator = 'https://localhost:3000/extra.png';
        const capture = JSON.parse(fs.readFileSync(f.scope.source.path, 'utf8'));
        capture.body += ` Also approved ${locator}`;
        fs.writeFileSync(f.scope.source.path, JSON.stringify(capture));
        f.scope.source.sha256 = createHash('sha256')
            .update(fs.readFileSync(f.scope.source.path))
            .digest('hex');
        f.saveScope();
        expect((await f.brief()).error).toContain(`missing from expected scope: ${locator}`);
    });
    it('rehashed resolved-wrapper scope tampering refuses in actual PR briefing', async () => {
        await f.brief();
        const result = await f.prBrief(() => {
            const file = path.join(f.dir, 'visual-design-resolved.json');
            const resolved = JSON.parse(fs.readFileSync(file, 'utf8'));
            resolved.scope.pages[0].width++;
            resolved.scopeHash = new ReviewVerdictHash().content([
                resolved.scope,
                resolved.workIdentity,
            ]);
            fs.writeFileSync(file, JSON.stringify(resolved));
        });
        expect(result.code).toBe(1);
        expect(result.error).toMatch(/original independent scope/);
    });
    it('original independent verdict tampering after design finish refuses at handoff', async () => {
        await f.brief();
        const result = await f.prBrief(() => {
            const file = path.join(f.dir, 'review-round1-visual.json');
            const original = JSON.parse(fs.readFileSync(file, 'utf8'));
            original.visualEvidence.rationale = 'Tampered after independent finish';
            fs.writeFileSync(file, JSON.stringify(original));
        });
        expect(result.code).toBe(1);
        expect(result.error).toMatch(/original independent design verdict hash/);
    });
    it('foreign/replayed design work identity refuses even with a rehashed wrapper', async () => {
        await f.brief();
        const result = await f.prBrief(() => {
            const file = path.join(f.dir, 'visual-design-resolved.json');
            const resolved = JSON.parse(fs.readFileSync(file, 'utf8'));
            resolved.workIdentity.ticket = 'gh-9999';
            resolved.scopeHash = new ReviewVerdictHash().content([
                resolved.scope,
                resolved.workIdentity,
            ]);
            fs.writeFileSync(file, JSON.stringify(resolved));
        });
        expect(result.code).toBe(1);
        expect(result.error).toMatch(/Foreign\/replayed resolved design work identity/);
    });
    it('captured evidence for a foreign ticket cannot be briefed', async () => {
        const capture = JSON.parse(fs.readFileSync(f.scope.source.path, 'utf8'));
        f.scope.source.url = 'https://github.com/example/repo/issues/9999';
        capture.url = f.scope.source.url;
        fs.writeFileSync(f.scope.source.path, JSON.stringify(capture));
        f.scope.source.sha256 = createHash('sha256')
            .update(fs.readFileSync(f.scope.source.path))
            .digest('hex');
        f.saveScope();
        expect((await f.brief()).error).toContain('foreign/replayed issue evidence');
    });
    it('original design provenance and source/render hashes are rechecked when PR positives load', async () => {
        await f.brief();
        await f.prBrief();
        expect((await f.submit(f.evidence())).code).toBeNull();
        const file = path.join(f.dir, 'review-round1-visual.provenance.json');
        fs.appendFileSync(file, ' ');
        const finish = await f.cli('wp-finish-upsert-pr', ['gh', '1544']);
        expect(finish.code).toBe(1);
        expect(finish.error).toMatch(/hash mismatch|NOT COUNTED/);
    });
    it('rehashing BOTH wrapper and original frozen scope cannot bypass the independent verdict hash', async () => {
        await f.brief();
        const result = await f.prBrief(() => {
            const file = path.join(f.dir, 'visual-design-resolved.json');
            const frozenFile = new VisualReviewContract().frozenPath(
                path.join(f.dir, 'design.json'),
                'visual',
                1,
            );
            const resolved = JSON.parse(fs.readFileSync(file, 'utf8'));
            const frozen = JSON.parse(fs.readFileSync(frozenFile, 'utf8'));
            resolved.scope.pages[0].width++;
            frozen.scope = resolved.scope;
            resolved.scopeHash = new ReviewVerdictHash().content([
                resolved.scope,
                resolved.workIdentity,
            ]);
            frozen.scopeHash = resolved.scopeHash;
            fs.writeFileSync(file, JSON.stringify(resolved));
            fs.writeFileSync(frozenFile, JSON.stringify(frozen));
        });
        expect(result.code).toBe(1);
        expect(result.error).toContain('evidence.scopeHash');
    });
    it('valid independently finished evidence from a foreign repository cannot be replayed', async () => {
        const foreign = new VisualFixture(await PrGateFeature.create());
        await foreign.brief();
        expect((await foreign.submit(foreign.evidence())).code).toBeNull();
        expect((await foreign.finishDesign()).code).toBeNull();
        await f.brief();
        const result = await f.prBrief(() =>
            fs.copyFileSync(
                path.join(foreign.dir, 'visual-design-resolved.json'),
                path.join(f.dir, 'visual-design-resolved.json'),
            ),
        );
        expect(result.code).toBe(1);
        expect(result.error).toContain('Foreign/replayed resolved design work identity');
    });
    it('the original design artifact hash cannot change after independently finished handoff', async () => {
        await f.brief();
        const result = await f.prBrief(() =>
            fs.appendFileSync(path.join(f.dir, 'design.json'), ' '),
        );
        expect(result.code).toBe(1);
        expect(result.error).toContain('hash mismatch');
    });
    it('resolved handoff cannot drop an independently recorded ORANGE finding', async () => {
        const configPath = path.join(f.root, 'webpieces.config.json');
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        const other = { ...config.commands['start-work'].checklists[0], id: 'other' };
        config.commands['start-work'].checklists.push(other);
        fs.writeFileSync(configPath, JSON.stringify(config));
        await f.brief();
        expect((await f.submit(f.evidence())).code).toBeNull();
        expect((await f.submit(undefined, 'orange', 'other')).code).toBeNull();
        expect((await f.finishDesign()).code).toBeNull();
        const file = path.join(f.dir, 'visual-design-resolved.json');
        const resolved = JSON.parse(fs.readFileSync(file, 'utf8'));
        resolved.verdicts = resolved.verdicts.filter((entry) => entry.id !== 'other');
        fs.writeFileSync(file, JSON.stringify(resolved));
        f.beginImplementation();
        const result = await f.cli('wp-review-upsert-pr', ['gh', '1544']);
        expect(result.code).toBe(1);
        expect(result.error).toContain('omitted original independent verdicts or ORANGE');
    });
});
