import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { InformAiError } from '@webpieces/tooling-common';
import { VisualArtifact, VisualReference } from './visual-review-data';
import { VisualImageStructure } from './visual-image-structure';

const SHA = /^[a-f0-9]{64}$/;

/** Exact retained source/render identities for the visual-v1 owner. Pixel judgment remains external. */
export class VisualArtifactContract {
    identity(file: string): VisualArtifact {
        const result = new VisualArtifact();
        result.path = path.resolve(file);
        result.sha256 = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
        return result;
    }

    // webpieces-disable no-any-unknown -- opaque artifact JSON is validated against retained filesystem bytes
    validate(raw: VisualArtifact | Record<string, unknown>, image: boolean): void {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw))
            throw new InformAiError(
                'Visual artifact must be a nonnull object with path and sha256.',
            );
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

    // webpieces-disable no-any-unknown -- validated reference fields supply retained source identity
    reference(reference: VisualReference | Record<string, unknown>): void {
        const source = new VisualArtifact();
        source.path = String(Reflect.get(reference, 'sourcePath'));
        source.sha256 = String(Reflect.get(reference, 'sha256'));
        this.validate(source, false);
    }

    // webpieces-disable no-any-unknown -- render evidence is untrusted until validated structurally
    render(value: unknown, inputHash: string): void {
        if (!value || typeof value !== 'object' || Array.isArray(value))
            throw new InformAiError('render must be an object.');
        const allowed = ['path', 'sha256', 'inputSha256', 'inspected', 'fullPage'];
        if (Object.keys(value).some((key: string): boolean => !allowed.includes(key)))
            throw new InformAiError('render unknown fields.');
        if (Reflect.get(value, 'inspected') !== true || Reflect.get(value, 'fullPage') !== true)
            throw new InformAiError(
                'render.inspected/fullPage must be true; source-only inspection is incomplete.',
            );
        if (!SHA.test(String(Reflect.get(value, 'inputSha256'))))
            throw new InformAiError('Render inputSha256 must identify its exact input.');
        if (inputHash !== '' && Reflect.get(value, 'inputSha256') !== inputHash)
            throw new InformAiError('reference render inputSha256 must match original source.');
        this.validate(value as VisualArtifact, true);
    }
}
