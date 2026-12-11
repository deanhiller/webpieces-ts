import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { InformAiError } from '@webpieces/tooling-common';
import { ReviewVerdictHash } from './review-verdict-hash';
import { VisualImageStructure } from './visual-image-structure';
import {
    FrozenVisualReview,
    VisualArtifact,
    VisualDesignVerdict,
    VisualPage,
    VisualReference,
    VisualReviewScope,
    VisualReviewEvidence,
    VISUAL_CONTRACT,
    VISUAL_SCOPE_FILE,
    VISUAL_RESOLVED_FILE,
} from './visual-review-data';

const SHA = /^[a-f0-9]{64}$/;
const PAGE_KEYS = ['id', 'platform', 'screen', 'state', 'theme', 'locale', 'width', 'height'];
const OBSERVATIONS = [
    'geometry',
    'background',
    'copy',
    'hierarchy',
    'artwork',
    'borders',
    'focusSelection',
    'back',
];

/** Shared by generated briefings, reviewer submission and persisted verdict/provenance validation. */
export class VisualReviewContract {
    frozenPath(anchor: string, id: string, round: number): string {
        return path.join(path.dirname(anchor), `visual-round${round}-${id}.json`);
    }

    /** Freeze independently captured issue/design scope BEFORE a reviewer gets its instructions. */
    freeze(
        anchor: string,
        id: string,
        round: number,
        context: FrozenVisualReview,
        scopeSource: string,
    ): string {
        const scopePath =
            scopeSource === '' ? path.join(path.dirname(anchor), VISUAL_SCOPE_FILE) : scopeSource;
        const scope = this.readScope(scopePath);
        if (
            context.stage === 'pr' &&
            scope.references.some(
                (reference: VisualReference): boolean => reference.role === 'approved',
            ) &&
            context.designResolution === null
        )
            throw new InformAiError(
                'Approved visual pages require the resolved independent design-review handoff before implementation review.',
            );
        context.scope = scope;
        context.scopeHash = new ReviewVerdictHash().content(scope);
        const target = this.frozenPath(anchor, id, round);
        if (fs.existsSync(target)) {
            const previous = this.object(this.read(target), 'frozen visual contract');
            if (
                previous['scopeHash'] !== context.scopeHash ||
                previous['headSha'] !== context.headSha
            )
                throw new InformAiError(
                    `Visual scope changed inside immutable review round ${round}; preserve its original reviewer scope.`,
                );
            return target;
        }
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, JSON.stringify(context, null, 2) + '\n');
        return target;
    }

    readScope(file: string): VisualReviewScope {
        if (!fs.existsSync(file))
            throw new InformAiError(
                `Visual evidence contract needs ${file}. Capture the live issue body and exhaustive approved reference/page inventory before briefing.`,
            );
        const container = this.object(this.read(file), 'visual scope');
        const raw =
            'scope' in container
                ? this.object(container['scope'], 'resolved design scope')
                : container;
        if ('scope' in container && container['scopeHash'] !== new ReviewVerdictHash().content(raw))
            throw new InformAiError('Resolved design scope hash mismatch.');
        this.keys(raw, ['contract', 'source', 'references', 'pages', 'decisions'], 'visual scope');
        this.equal(raw['contract'], VISUAL_CONTRACT, 'scope.contract');
        const source = this.object(raw['source'], 'scope.source');
        this.keys(source, ['path', 'sha256', 'url', 'capturedAt'], 'scope.source');
        this.https(source['url'], 'source.url');
        this.nonempty(source['capturedAt'], 'source.capturedAt');
        this.artifact(source, false);
        const references = this.array(raw['references'], 'scope.references');
        const pages = this.array(raw['pages'], 'scope.pages');
        // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
        const pageIds = pages.map(
            (item: unknown): string => this.page(this.object(item, 'page')).id,
        );
        this.unique(pageIds, 'page IDs');
        // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
        const referenceIds = references.map((item: unknown): string =>
            this.reference(item, pageIds),
        );
        this.unique(referenceIds, 'reference IDs');
        // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
        if (
            references.some(
                (item: unknown): boolean => this.object(item, 'reference')['role'] === 'approved',
            )
        ) {
            // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
            for (const platform of ['browser', 'mobile'])
                if (
                    !pages.some(
                        (item: unknown): boolean =>
                            this.object(item, 'page')['platform'] === platform,
                    )
                )
                    throw new InformAiError(
                        `Approved visual scope requires BOTH browser and mobile compositions; missing ${platform}.`,
                    );
        }
        this.inventory(this.issueCapture(source), references);
        this.decisions(raw['decisions'], referenceIds);
        // Every declared page is independently covered: dropping its reference AND comparison is refused.
        for (const id of pageIds) {
            // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
            if (
                !references.some(
                    (r: unknown): boolean =>
                        Reflect.get(this.object(r, 'reference'), 'pageId') === id &&
                        Reflect.get(this.object(r, 'reference'), 'role') === 'approved',
                )
            )
                throw new InformAiError(
                    `Visual page ${id} has no source reference; expected page scope cannot disappear with the comparison.`,
                );
        }
        // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
        return raw as unknown as VisualReviewScope;
    }

    /** A missing/invalid positive verdict refuses; a red/orange can honestly record incomplete evidence. */
    // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
    validate(
        anchor: string,
        id: string,
        round: number,
        // webpieces-disable no-any-unknown -- untrusted verdict evidence is validated structurally before use
        evidence: unknown,
        status: string,
        required: boolean,
    ): void {
        const file = this.frozenPath(anchor, id, round);
        if (!fs.existsSync(file)) {
            if (required)
                throw new InformAiError(`Missing frozen visual evidence contract: ${file}`);
            if (evidence !== undefined)
                throw new InformAiError(
                    'visualEvidence was not briefed for this checklist; configure evidenceContract: "visual-v1" first.',
                );
            return;
        }
        const rawFrozen = this.object(this.read(file), 'frozen visual review');
        // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
        const frozen = rawFrozen as unknown as FrozenVisualReview;
        if (new ReviewVerdictHash().content(frozen.scope) !== frozen.scopeHash)
            throw new InformAiError('Frozen visual scope hash mismatch.');
        if (status !== 'green' && status !== 'yellow') return;
        const raw = this.object(evidence, 'visualEvidence (required for green/yellow)');
        this.evidenceHeader(raw, frozen);
        const comparisons = this.array(raw['comparisons'], 'evidence.comparisons');
        // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
        const ids = comparisons.map((value: unknown): string =>
            this.nonempty(this.object(value, 'comparison')['referenceId'], 'referenceId'),
        );
        this.unique(ids, 'comparison reference IDs');
        const approved = frozen.scope.references.filter(
            (r: VisualReference): boolean => r.role === 'approved',
        );
        if (raw['applicability'] === 'no-visible-change') {
            this.nonempty(raw['rationale'], 'no-visible-change rationale');
            if (approved.length > 0 || frozen.scope.pages.length > 0)
                throw new InformAiError(
                    'no-visible-change cannot discard approved references or declared page scope.',
                );
        } else this.equal(raw['applicability'], 'visual', 'evidence.applicability');
        if (
            ids.length !== approved.length ||
            approved.some((r: VisualReference): boolean => !ids.includes(r.id))
        )
            throw new InformAiError(
                'Visual evidence must pair EVERY approved source reference; theme-only or missing browser/mobile comparisons cannot pass.',
            );
        for (const item of comparisons) this.comparison(item, frozen);
        this.artifact(frozen.scope.source, false);
        if (frozen.designResolution !== null) this.artifact(frozen.designResolution, false);
    }

    /** Published audit data is separate from immutable reviewer output/provenance. */
    publication(
        anchor: string,
        id: string,
        round: number,
        evidence: VisualReviewEvidence | undefined,
        currentHead: string,
    ): string {
        const file = this.frozenPath(anchor, id, round);
        if (!fs.existsSync(file)) return '';
        const frozen = this.object(this.read(file), 'frozen visual contract');
        const disclosure =
            frozen['headSha'] === currentHead
                ? 'Evidence certifies only the reviewed HEAD and retained artifact identities below; later repairs are author-only; not independently recertified.'
                : 'Current HEAD differs from reviewed HEAD: later changes are author-only; not independently recertified. Original findings and missing evidence remain disclosed.';
        return (
            `\n\n#### Structured visual evidence audit\nReviewed HEAD: ${String(frozen['headSha'])}\nCurrent HEAD: ${currentHead}\nScope SHA256: ${String(frozen['scopeHash'])}\nFrozen manifest SHA256: ${this.artifactIdentity(file).sha256}\n${disclosure}\n\nExpected source/page/decision identities:\n\n` +
            '```json\n' +
            JSON.stringify(frozen['scope'], null, 2) +
            '\n```\n' +
            'Independent verdict evidence (including retained render hashes and unresolved gaps):\n\n```json\n' +
            JSON.stringify(evidence ?? null, null, 2) +
            '\n```\n'
        );
    }

    artifactIdentity(file: string): VisualArtifact {
        const result = new VisualArtifact();
        result.path = path.resolve(file);
        result.sha256 = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
        return result;
    }

    /** Resolved design handoff retains every original scope, verdict hash and honest ORANGE status. */
    resolveDesign(anchor: string, verdicts: readonly VisualDesignVerdict[]): string {
        const snapshots = verdicts
            .map((v): string => this.frozenPath(anchor, v.checklistId, v.round))
            .filter((file): boolean => fs.existsSync(file));
        if (snapshots.length === 0) return '';
        const first = this.object(this.read(snapshots[0]), 'frozen design');
        for (const file of snapshots)
            if (this.object(this.read(file), 'frozen design')['scopeHash'] !== first['scopeHash'])
                throw new InformAiError('Design checklists disagree about visual scope.');
        const target = path.join(path.dirname(anchor), VISUAL_RESOLVED_FILE);
        const record = {
            scope: first['scope'],
            scopeHash: first['scopeHash'],
            design: this.artifactIdentity(anchor),
            verdicts: verdicts.map((v): object => ({
                id: v.checklistId,
                round: v.round,
                status: v.status,
                output: v.output,
                provenance: this.artifactIdentity(
                    path.join(
                        path.dirname(anchor),
                        `review-round${v.round}-${v.checklistId}.provenance.json`,
                    ),
                ),
            })),
            resolvedAt: new Date().toISOString(),
        };
        fs.writeFileSync(target, JSON.stringify(record, null, 2) + '\n');
        return (
            `\n## Resolved visual evidence contract\n\nManifest: ${target}\nScope SHA256: ${String(first['scopeHash'])}\n` +
            'Ticket-specific composition and shared-theme decisions remain separate authorities. ORANGE or later author changes are author-only, not independently recertified.\n'
        );
    }

    instructions(file: string, stage: string): string[] {
        const frozen = this.object(this.read(file), 'visual contract');
        return [
            '## REQUIRED structured visual evidence — visual-v1',
            '',
            `Frozen expected source/design scope: ${file}`,
            `scopeHash: ${String(frozen['scopeHash'])}`,
            '',
            'Read the captured LIVE issue BODY AND EVERY COMMENT, the entire reference inventory and every page/platform scope. Verify inventory completeness independently; silently reclassifying an approved mock as context is a false verdict.',
            'Render every approved HTML reference, including base64 documents, in a background browser and actually open the retained images. Raw/truncated HTML, source-only reads or shared-theme-only checks cannot pass.',
            stage === 'design'
                ? 'Before coding, inspect BOTH browser and mobile proposed compositions against shared theme/components. Explicitly resolve conflicts; preserve ticket composition authority and scoped live human approvals.'
                : 'Compare every approved mock with final ACTUAL application full-shell renders at matching browser/mobile screen/state/viewport/theme/locale. Record HEAD, dirty state, global styles/assets and fixture limitations.',
            'Add visualEvidence to the verdict: {contract:"visual-v1",scopeHash,stage,applicability:"visual"|"no-visible-change",rationale,sourceInventoryVerified:true,comparisons:[],unresolved:[]}.',
            'Each comparison has referenceId,page (exact frozen page),referenceRender:{path,sha256,inputSha256,inspected:true,fullPage:true},actualRender (same render shape for pr),themeReferences,observations:{geometry,background,copy,hierarchy,artwork,borders,focusSelection,back},fullShell,headSha,dirty,globalStyles,assets,fixtureLimitations,decisionIds.',
            'Record concrete observations, not only image paths. Source/render files must be accessible and match hashes. Metadata validates identity/completeness, never pixel truth or human approval validity.',
            'Missing/inaccessible references, one absent platform, mismatch, conflict or incomplete full-shell comparison MUST be red before the cap, ORANGE on the final round. Never GREEN/YELLOW. Use unresolved gaps and output for the concrete fix; do not invent a new round.',
            'no-visible-change requires explicit independent rationale and an expected scope with no approved references/pages; every source locator still needs its context-classification rationale.',
            '',
        ];
    }

    // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
    private issueCapture(source: Record<string, unknown>): string {
        const capture = this.object(this.read(String(source['path'])), 'captured live issue');
        this.keys(
            capture,
            ['url', 'capturedAt', 'body', 'comments', 'commentCount', 'commentsComplete'],
            'captured live issue',
        );
        this.equal(capture['url'], source['url'], 'captured issue URL');
        this.equal(capture['capturedAt'], source['capturedAt'], 'capture timestamp');
        this.equal(capture['commentsComplete'], true, 'all live issue comments captured');
        const comments = this.array(capture['comments'], 'captured comments');
        this.equal(capture['commentCount'], comments.length, 'captured commentCount');
        const bodies = [this.nonempty(capture['body'], 'captured issue body')];
        for (const value of comments) {
            const comment = this.object(value, 'captured comment');
            this.keys(comment, ['url', 'body'], 'captured comment');
            this.https(comment['url'], 'captured comment URL');
            bodies.push(this.nonempty(comment['body'], 'captured comment body'));
        }
        return bodies.join('\n');
    }

    /** Reader boundary used by recovery consumers too; returns no alternative schema. */
    // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
    read(file: string): unknown {
        // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
        return JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    }

    // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
    private evidenceHeader(raw: Record<string, unknown>, frozen: FrozenVisualReview): void {
        this.keys(
            raw,
            [
                'contract',
                'scopeHash',
                'stage',
                'applicability',
                'rationale',
                'sourceInventoryVerified',
                'comparisons',
                'unresolved',
            ],
            'visualEvidence',
        );
        this.equal(raw['contract'], VISUAL_CONTRACT, 'evidence.contract');
        this.equal(raw['scopeHash'], frozen.scopeHash, 'evidence.scopeHash');
        this.equal(raw['stage'], frozen.stage, 'evidence.stage');
        this.equal(
            raw['sourceInventoryVerified'],
            true,
            'sourceInventoryVerified: reviewer must compare captured issue body against exhaustive inventory',
        );
        if (this.array(raw['unresolved'], 'unresolved').length !== 0)
            throw new InformAiError(
                'Unresolved visual gaps/conflicts cannot receive green/yellow.',
            );
        this.nonempty(raw['rationale'], 'evidence.rationale');
    }

    // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
    private comparison(value: unknown, frozen: FrozenVisualReview): void {
        const c = this.object(value, 'comparison');
        this.keys(
            c,
            [
                'referenceId',
                'page',
                'referenceRender',
                'actualRender',
                'themeReferences',
                'observations',
                'fullShell',
                'headSha',
                'dirty',
                'globalStyles',
                'assets',
                'fixtureLimitations',
                'decisionIds',
            ],
            'comparison',
        );
        const reference = frozen.scope.references.find(
            (r: VisualReference): boolean => r.id === c['referenceId'],
        );
        if (reference === undefined || reference.role !== 'approved')
            throw new InformAiError('Comparison does not name an approved reference.');
        const expected = frozen.scope.pages.find(
            (p: VisualPage): boolean => p.id === reference.pageId,
        );
        if (
            expected === undefined ||
            new ReviewVerdictHash().content(
                this.page(this.object(c['page'], 'comparison.page')),
            ) !== new ReviewVerdictHash().content(expected)
        )
            throw new InformAiError(
                'Reference/actual page, state, viewport, platform, theme or locale mismatch.',
            );
        this.referenceSource(reference);
        this.render(c['referenceRender'], reference.sha256);
        this.actualProvenance(c, frozen);
        this.strings(c['themeReferences'], 'shared themeReferences', true);
        const observations = this.object(c['observations'], 'observations');
        this.keys(observations, OBSERVATIONS, 'observations');
        for (const field of OBSERVATIONS)
            this.nonempty(observations[field], `concrete observations.${field}`);
        const decisions = this.strings(c['decisionIds'], 'decisionIds', false);
        if (
            decisions.some(
                (id: string): boolean => !frozen.scope.decisions.some((d): boolean => d.id === id),
            )
        )
            throw new InformAiError('Unknown design decision ID in comparison.');
        for (const d of frozen.scope.decisions.filter((d): boolean =>
            d.referenceIds.includes(reference.id),
        )) {
            if (!decisions.includes(d.id))
                throw new InformAiError(
                    `Design/theme conflict ${d.id} was silently waived or omitted.`,
                );
        }
    }

    // webpieces-disable no-any-unknown -- validated comparison JSON remains opaque at the artifact boundary
    private actualProvenance(c: Record<string, unknown>, frozen: FrozenVisualReview): void {
        if (frozen.stage === 'pr') {
            this.render(c['actualRender'], '');
            this.equal(c['fullShell'], true, 'actual fullShell');
            this.equal(c['headSha'], frozen.headSha, 'actual headSha');
            this.equal(c['dirty'], frozen.dirty, 'actual dirty state');
            this.strings(c['globalStyles'], 'actual globalStyles', true);
            this.strings(c['assets'], 'actual assets', true);
            this.nonempty(
                c['fixtureLimitations'],
                'actual fixtureLimitations (write "none" explicitly when none)',
            );
        }
    }

    // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
    private render(value: unknown, inputHash: string): void {
        const render = this.object(value, 'render');
        this.keys(render, ['path', 'sha256', 'inputSha256', 'inspected', 'fullPage'], 'render');
        this.equal(
            render['inspected'],
            true,
            'render.inspected (raw/truncated HTML is not rendered inspection)',
        );
        this.equal(render['fullPage'], true, 'render.fullPage');
        if (!SHA.test(String(render['inputSha256'])))
            throw new InformAiError('Render inputSha256 must identify its exact input.');
        if (inputHash !== '')
            this.equal(render['inputSha256'], inputHash, 'reference render inputSha256');
        this.artifact(render, true);
    }

    // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
    private reference(value: unknown, pages: string[]): string {
        const r = this.object(value, 'reference');
        this.keys(
            r,
            ['id', 'locator', 'sourcePath', 'sha256', 'approvalUrl', 'role', 'reason', 'pageId'],
            'reference',
        );
        const id = this.nonempty(r['id'], 'reference.id');
        this.nonempty(r['locator'], 'reference.locator');
        if (r['role'] === 'approved') {
            if (!SHA.test(String(r['sha256'])))
                throw new InformAiError(
                    'Approved reference needs exact sha256; inaccessible reference remains incomplete.',
                );
            this.https(r['approvalUrl'], 'reference.approvalUrl');
            this.referenceSource(r);
            if (!pages.includes(String(r['pageId'])))
                throw new InformAiError(
                    `Approved reference ${id} lacks declared page/platform scope.`,
                );
        } else {
            if (!['context', 'proposal', 'superseded'].includes(String(r['role'])))
                throw new InformAiError(
                    'reference.role must be approved, context, proposal or superseded.',
                );
            this.nonempty(r['reason'], 'context classification rationale');
        }
        return id;
    }

    /** Extract every HTML/image locator from the captured issue, including ones omitted from BOTH lists. */
    // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
    private inventory(body: string, references: unknown[]): void {
        const absolute =
            /(?:https?:\/\/|file:\/\/\/)[^\s`<>"()[\]{}=,;*]+?\.(?:html?|png|jpe?g|webp|svg)(?![a-z0-9_/-]|\.[a-z0-9])(?:[?#][^\s`<>"()[\]{}]*)?/gi;
        const relative =
            /[^\s`<>"()[\]{}=,:;*]+?\.(?:html?|png|jpe?g|webp|svg)(?![a-z0-9_/-]|\.[a-z0-9])(?:[?#][^\s`<>"()[\]{}]*)?/gi;
        const locators: string[] = [];
        const remainder = body.replace(absolute, (locator: string): string => {
            locators.push(locator);
            return ' ';
        });
        locators.push(...[...remainder.matchAll(relative)].map((m): string => m[0]));
        for (const locator of new Set(locators)) {
            // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
            if (
                !references.some(
                    (r: unknown): boolean => this.object(r, 'reference')['locator'] === locator,
                )
            )
                throw new InformAiError(
                    `Captured issue reference is missing from expected scope: ${locator}. Retain it as approved or classify context with a reviewer-checked rationale.`,
                );
        }
    }

    // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
    private decisions(value: unknown, references: string[]): void {
        const decisions = this.array(value, 'scope.decisions');
        const ids: string[] = [];
        for (const value of decisions) {
            const d = this.object(value, 'design decision');
            this.keys(
                d,
                ['id', 'referenceIds', 'conflict', 'resolution', 'approvalUrl', 'attributes'],
                'design decision',
            );
            ids.push(this.nonempty(d['id'], 'decision.id'));
            for (const key of ['conflict', 'resolution']) this.nonempty(d[key], `decision.${key}`);
            this.https(d['approvalUrl'], 'decision.approvalUrl');
            if (
                this.strings(d['referenceIds'], 'decision.referenceIds', true).some(
                    (id: string): boolean => !references.includes(id),
                )
            )
                // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
                throw new InformAiError('Scoped exception names an unknown reference.');
            this.strings(d['attributes'], 'decision.attributes', true);
        }
        this.unique(ids, 'decision IDs');
    }

    // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
    private page(raw: Record<string, unknown>): VisualPage {
        this.keys(raw, PAGE_KEYS, 'page');
        for (const key of ['id', 'screen', 'state', 'theme', 'locale'])
            this.nonempty(raw[key], `page.${key}`);
        if (raw['platform'] !== 'browser' && raw['platform'] !== 'mobile')
            throw new InformAiError('page.platform must be browser or mobile.');
        for (const key of ['width', 'height'])
            if (!Number.isInteger(raw[key]) || Number(raw[key]) <= 0)
                throw new InformAiError(`page.${key} must be a positive viewport dimension.`);
        // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
        return raw as unknown as VisualPage;
    }

    // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
    private artifact(raw: VisualArtifact | Record<string, unknown>, image: boolean): void {
        const file = String(Reflect.get(raw, 'path'));
        const hash = Reflect.get(raw, 'sha256');
        if (!path.isAbsolute(file) || !fs.existsSync(file) || !fs.statSync(file).isFile())
            throw new InformAiError(`Visual artifact inaccessible: ${file}`);
        const bytes = fs.readFileSync(file);
        if (!SHA.test(String(hash)) || createHash('sha256').update(bytes).digest('hex') !== hash)
            throw new InformAiError(`Visual artifact hash mismatch: ${file}`);
        if (image && !new VisualImageStructure().valid(bytes))
            throw new InformAiError(
                `Rendered image required; source/HTML/PDF alone is incomplete: ${file}`,
            );
    }

    // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
    private referenceSource(reference: VisualReference | Record<string, unknown>): void {
        const source = new VisualArtifact();
        source.path = String(Reflect.get(reference, 'sourcePath'));
        source.sha256 = String(Reflect.get(reference, 'sha256'));
        this.artifact(source, false);
    }

    // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
    private object(value: unknown, label: string): Record<string, unknown> {
        if (typeof value !== 'object' || value === null || Array.isArray(value))
            throw new InformAiError(`${label} must be an object.`);
        // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
        return value as Record<string, unknown>;
    }

    // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
    private array(value: unknown, label: string): unknown[] {
        if (!Array.isArray(value)) throw new InformAiError(`${label} must be an array.`);
        return value;
    }

    // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
    private strings(value: unknown, label: string, required: boolean): string[] {
        // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
        const items = this.array(value, label).map((item: unknown): string =>
            this.nonempty(item, label),
        );
        if (required && items.length === 0)
            throw new InformAiError(`${label} must name at least one artifact/observation.`);
        return items;
    }

    // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
    private keys(raw: Record<string, unknown>, allowed: string[], label: string): void {
        // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
        const unknown = Object.keys(raw).filter((key: string): boolean => !allowed.includes(key));
        // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
        if (unknown.length > 0)
            throw new InformAiError(`${label} unknown fields: ${unknown.join(', ')}.`);
    }

    private unique(values: string[], label: string): void {
        if (new Set(values).size !== values.length) throw new InformAiError(`Duplicate ${label}.`);
    }

    // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
    private nonempty(value: unknown, label: string): string {
        if (typeof value !== 'string' || value.trim() === '')
            throw new InformAiError(`${label} must be a non-empty string.`);
        return value;
    }

    // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
    private equal(actual: unknown, expected: unknown, label: string): void {
        if (actual !== expected)
            throw new InformAiError(`${label} must match ${String(expected)}.`);
    }

    // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
    private https(value: unknown, label: string): void {
        const text = this.nonempty(value, label);
        if (!/^https:\/\/[^\s/]+\/.+/.test(text))
            throw new InformAiError(`${label} must identify a live HTTPS approval/source URL.`);
    }
}
