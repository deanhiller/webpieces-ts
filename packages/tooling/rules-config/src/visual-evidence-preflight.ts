import { ArtifactJsonReader } from './artifact-json-reader';
import { InformAiError } from '@webpieces/tooling-common';
import { VisualReviewContract } from './visual-review-contract';
import { VisualArtifactContract } from './visual-artifact-contract';
import { VisualApplicationContract } from './visual-application-contract';
import { VisualSourceInventory } from './visual-source-inventory';
import { ReviewVerdictHash } from './review-verdict-hash';
import {
    FrozenVisualReview,
    VisualWorkIdentity,
    VisualArtifact,
    VisualReviewScope,
} from './visual-review-data';

/** Client-owned preparation can call this public structure-only route before paying for reviewers. */
export class VisualEvidencePreflight {
    // eslint-disable-next-line @typescript-eslint/max-params
    validate(
        scopeFile: string,
        expectationsFile: string,
        identity: VisualWorkIdentity,
        manifestFile = '',
        headSha = '',
        dirty = false,
        capturesFile = '',
    ): string {
        const contract = new VisualReviewContract();
        const artifacts = new VisualArtifactContract();
        const scope = contract.readScope(scopeFile, identity);
        const expected = contract.readScope(expectationsFile, identity);
        new VisualSourceInventory().assertIssue(scope, identity);
        if (new ReviewVerdictHash().content(scope) !== new ReviewVerdictHash().content(expected))
            throw new InformAiError(
                'Visual scope differs from client-authoritative expected inventory.',
            );
        for (const reference of expected.references)
            if (reference.authority === undefined || reference.availability === undefined)
                throw new InformAiError(
                    'Independent references require explicit authority and availability.',
                );
        for (const page of expected.pages)
            if (
                !expected.references.some(
                    (reference): boolean =>
                        reference.pageId === page.id &&
                        reference.role === 'approved' &&
                        reference.authority === 'composition',
                )
            )
                throw new InformAiError(
                    `Expected page ${page.id} lacks approved ticket-specific composition authority.`,
                );
        if (scope.pages.length > 0)
            new VisualApplicationContract().expected(
                scope.expectedApplication,
                scopeFile,
                (artifact): void => artifacts.validate(artifact, false),
            );
        if (manifestFile !== '') {
            const frozen = new FrozenVisualReview();
            frozen.scope = scope;
            frozen.headSha = headSha;
            frozen.dirty = dirty;
            frozen.applicationManifest = artifacts.identity(manifestFile);
            // Validate the capture inputs, not an invented inspected comparison or reviewer verdict.
            new VisualApplicationContract().validateManifest(frozen, (artifact): void =>
                artifacts.validate(artifact, false),
            );
        }
        if (capturesFile !== '') this.captures(capturesFile, scope, manifestFile, headSha, dirty);
        return `visual-v1 structure preflight passed: ${scope.pages.length} pages, ${scope.references.length} references. Pixel inspection and human approval are not certified.`;
    }
    private captures(
        file: string,
        scope: VisualReviewScope,
        manifest: string,
        head: string,
        dirty: boolean,
    ): void {
        // webpieces-disable no-any-unknown -- client capture-index entries are untrusted until checked below
        const raw: unknown = new ArtifactJsonReader().value(file);
        if (!Array.isArray(raw))
            throw new InformAiError('Capture index must be an array of reference/actual pairs.');
        const ids = new Set<string>();
        const artifacts = new VisualArtifactContract();
        for (const entry of raw) {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry))
                throw new InformAiError('Invalid capture pair.');
            const id = Reflect.get(entry, 'referenceId');
            const reference = scope.references.find(
                (value): boolean => value.id === id && value.role === 'approved',
            );
            if (!reference || ids.has(id))
                throw new InformAiError(
                    `Unknown or duplicate approved capture pair: ${String(id)}.`,
                );
            ids.add(id);
            const page = scope.pages.find((value): boolean => value.id === reference.pageId);
            if (
                new ReviewVerdictHash().content(Reflect.get(entry, 'page')) !==
                new ReviewVerdictHash().content(page)
            )
                throw new InformAiError(
                    `Capture page differs from authoritative scope: ${String(id)}.`,
                );
            for (const name of ['referenceRender', ...(manifest === '' ? [] : ['actualRender'])]) {
                const render = Reflect.get(entry, name);
                artifacts.validate(render as VisualArtifact, true);
                const input =
                    name === 'referenceRender'
                        ? reference.sha256
                        : artifacts.identity(manifest).sha256;
                if (Reflect.get(render, 'inputSha256') !== input)
                    throw new InformAiError(`Stale/wrong ${name} input hash: ${String(id)}.`);
            }
            if (
                manifest !== '' &&
                (Reflect.get(entry, 'headSha') !== head || Reflect.get(entry, 'dirty') !== dirty)
            )
                throw new InformAiError(
                    `Capture HEAD/dirty differs from current manifest: ${String(id)}.`,
                );
        }
        const missing = scope.references.filter(
            (value): boolean => value.role === 'approved' && !ids.has(value.id),
        );
        if (missing.length > 0)
            throw new InformAiError(
                `Missing capture pairs: ${missing.map((value): string => value.id).join(', ')}.`,
            );
    }
}
