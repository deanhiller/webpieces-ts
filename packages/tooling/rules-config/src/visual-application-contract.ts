import { InformAiError } from '@webpieces/tooling-common';
import {
    FrozenVisualReview,
    VisualArtifact,
    VisualApplicationIdentity,
} from './visual-review-data';
import { ReviewVerdictHash } from './review-verdict-hash';
import { ArtifactJsonReader } from './artifact-json-reader';

/** Selected runtime provenance binds declared application inputs, never screenshot pixel semantics. */
export class VisualApplicationContract {
    // webpieces-disable no-any-unknown -- JSON runtime manifest is checked at the evidence boundary
    validate(
        comparison: Record<string, unknown>,
        frozen: FrozenVisualReview,
        artifact: (value: VisualArtifact) => void,
    ): void {
        const expected = this.validateManifest(frozen, artifact);
        const source = frozen.applicationManifest!;
        if (
            new ReviewVerdictHash().content(comparison['application']) !==
            new ReviewVerdictHash().content(expected)
        )
            throw new InformAiError(
                'Actual application shell/styles/assets must match client-authoritative expected identity.',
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

    validateManifest(
        frozen: FrozenVisualReview,
        artifact: (value: VisualArtifact) => void,
    ): VisualApplicationIdentity {
        const source = frozen.applicationManifest;
        if (source === undefined)
            throw new InformAiError('Missing frozen expected application shell/source provenance.');
        artifact(source);
        const manifest = new ArtifactJsonReader().read(source.path);
        const expected = this.expected(frozen.scope.expectedApplication, source.path, artifact);
        const hash = new ReviewVerdictHash();
        if (manifest['headSha'] !== frozen.headSha || manifest['dirty'] !== frozen.dirty)
            throw new InformAiError(
                `Application source HEAD/dirty ${String(manifest['headSha'])}/${String(manifest['dirty'])} must match frozen reviewed ${frozen.headSha}/${frozen.dirty}.`,
            );
        if (hash.content(manifest['application']) !== hash.content(expected))
            throw new InformAiError(
                'Actual application shell/styles/assets must match client-authoritative expected identity.',
            );
        const inputs = manifest['inputs'];
        if (!Array.isArray(inputs) || inputs.length === 0)
            throw new InformAiError(
                'Application source manifest requires exact runtime input artifacts.',
            );
        for (const input of inputs) this.input(input, source.path, artifact);
        if (
            !Array.isArray(expected.sourcePaths) ||
            expected.sourcePaths.length === 0 ||
            hash.content([...expected.sourcePaths].sort()) !==
                hash.content(inputs.map((input: VisualArtifact): string => input.path).sort())
        )
            throw new InformAiError(
                'Runtime input inventory must match every client-authoritative sourcePath; arbitrary manifest inputs cannot certify final application source.',
            );
        return expected;
    }

    expected(
        value: VisualApplicationIdentity | undefined,
        context: string,
        artifact: (value: VisualArtifact) => void,
    ): VisualApplicationIdentity {
        if (!value || typeof value !== 'object' || Array.isArray(value))
            throw new InformAiError(
                `Invalid expectedApplication in ${context}; supply an object with shell/style/asset identities.`,
            );
        if (typeof value.shellId !== 'string' || !value.shellId.trim())
            throw new InformAiError(`Expected shellId required in ${context}.`);
        this.input(value.shell, context, artifact);
        for (const inventory of [value.globalStyles, value.assets]) {
            if (!Array.isArray(inventory) || inventory.length === 0)
                throw new InformAiError(
                    `Expected application styles/assets require authoritative artifact inventories in ${context}.`,
                );
            for (const input of inventory) this.input(input, context, artifact);
        }
        if (
            !Array.isArray(value.sourcePaths) ||
            value.sourcePaths.length === 0 ||
            value.sourcePaths.some((input): boolean => typeof input !== 'string' || !input.trim())
        )
            throw new InformAiError(
                `Expected application sourcePaths require nonempty paths in ${context}.`,
            );
        return value;
    }

    // webpieces-disable no-any-unknown -- untrusted runtime artifact entries require object narrowing before the shared artifact validator
    private input(
        value: unknown,
        context: string,
        artifact: (value: VisualArtifact) => void,
    ): void {
        if (!value || typeof value !== 'object' || Array.isArray(value))
            throw new InformAiError(
                `Invalid application artifact in ${context}; supply a nonnull object with path and sha256.`,
            );
        artifact(value as VisualArtifact);
    }
}
