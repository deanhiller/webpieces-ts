import * as fs from 'fs';
import { InformAiError } from '@webpieces/tooling-common';
import { FrozenVisualReview, VisualArtifact } from './visual-review-data';
import { ReviewVerdictHash } from './review-verdict-hash';

/** Selected runtime provenance binds declared application inputs, never screenshot pixel semantics. */
export class VisualApplicationContract {
    // webpieces-disable no-any-unknown -- JSON runtime manifest is checked at the evidence boundary
    validate(
        comparison: Record<string, unknown>,
        frozen: FrozenVisualReview,
        artifact: (value: VisualArtifact) => void,
    ): void {
        const expected = frozen.scope.expectedApplication;
        const source = frozen.applicationManifest;
        if (expected === undefined || source === undefined)
            throw new InformAiError('Missing frozen expected application shell/source provenance.');
        artifact(source);
        // webpieces-disable no-any-unknown -- fields below are checked before use as evidence
        const manifest = JSON.parse(fs.readFileSync(source.path, 'utf8')) as Record<
            string,
            unknown
        >;
        const hash = new ReviewVerdictHash();
        if (manifest['headSha'] !== frozen.headSha || manifest['dirty'] !== frozen.dirty)
            throw new InformAiError(
                `Application source HEAD/dirty ${String(manifest['headSha'])}/${String(manifest['dirty'])} must match frozen reviewed ${frozen.headSha}/${frozen.dirty}.`,
            );
        if (
            hash.content(manifest['application']) !== hash.content(expected) ||
            hash.content(comparison['application']) !== hash.content(expected)
        )
            throw new InformAiError(
                'Actual application shell/styles/assets must match client-authoritative expected identity.',
            );
        if (!expected.shellId) throw new InformAiError('Expected shellId required.');
        artifact(expected.shell);
        for (const inventory of [expected.globalStyles, expected.assets]) {
            if (!Array.isArray(inventory) || inventory.length === 0)
                throw new InformAiError(
                    'Expected application styles/assets require authoritative artifact inventories.',
                );
            for (const input of inventory) artifact(input);
        }
        const inputs = manifest['inputs'];
        if (!Array.isArray(inputs) || inputs.length === 0)
            throw new InformAiError(
                'Application source manifest requires exact runtime input artifacts.',
            );
        for (const input of inputs) artifact(input as VisualArtifact);
        if (
            !Array.isArray(expected.sourcePaths) ||
            expected.sourcePaths.length === 0 ||
            hash.content([...expected.sourcePaths].sort()) !==
                hash.content(inputs.map((input: VisualArtifact): string => input.path).sort())
        )
            throw new InformAiError(
                'Runtime input inventory must match every client-authoritative sourcePath; arbitrary manifest inputs cannot certify final application source.',
            );
        const render = comparison['actualRender'];
        if (
            !render ||
            typeof render !== 'object' ||
            Reflect.get(render, 'inputSha256') !== source.sha256
        )
            throw new InformAiError(
                'Actual render inputSha256 must match frozen application source manifest SHA256.',
            );
    }
}
