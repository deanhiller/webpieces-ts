import * as fs from 'fs';
import { InformAiError } from '@webpieces/tooling-common';
import { toError } from '@webpieces/tooling-common/to-error';

/** Contextual error translation at the persisted/remote JSON boundary. */
export class ArtifactJsonReader {
    // webpieces-disable no-any-unknown -- object fields remain untrusted until their owning schema validates them
    read(file: string): Record<string, unknown> {
        return this.parse(fs.readFileSync(file, 'utf8'), file);
    }

    // webpieces-disable no-any-unknown -- this is the JSON object boundary, not acceptance of any particular schema
    parse(bytes: string, artifact: string): Record<string, unknown> {
        // webpieces-disable no-any-unknown -- narrow JSON before exposing object fields
        let value: unknown;
        // webpieces-disable no-unmanaged-exceptions -- boundary translates malformed JSON to a contextual structured plumbing error with its cause
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            value = JSON.parse(bytes);
        } catch (err: unknown) {
            const error = toError(err);
            throw new InformAiError(`Invalid JSON artifact: ${artifact}`, { cause: error });
        }
        if (value === null || typeof value !== 'object' || Array.isArray(value))
            throw new InformAiError(`Invalid JSON artifact: ${artifact}; expected an object`);
        // webpieces-disable no-any-unknown -- validated object shape; individual fields still require their schema
        return value as Record<string, unknown>;
    }
}
