import * as fs from 'fs';
import { InformAiError } from '@webpieces/tooling-common';
import { toError } from '@webpieces/tooling-common/to-error';

/** Contextual error translation at the persisted/remote JSON boundary. */
export class ArtifactJsonReader {
    // webpieces-disable no-any-unknown -- object fields remain untrusted until their owning schema validates them
    read(file: string): Record<string, unknown> {
        return this.parse(this.bytes(file), file);
    }

    // webpieces-disable no-any-unknown -- this is the JSON object boundary, not acceptance of any particular schema
    parse(bytes: string, artifact: string): Record<string, unknown> {
        const value = this.parseValue(bytes, artifact);
        if (value === null || typeof value !== 'object' || Array.isArray(value))
            throw new InformAiError(`Invalid JSON artifact: ${artifact}; expected an object`);
        // webpieces-disable no-any-unknown -- object shape validated above; individual fields remain opaque for their owning schema
        return value as Record<string, unknown>;
    }

    // webpieces-disable no-any-unknown -- arrays and primitives remain opaque until their owner validates them
    value(file: string): unknown {
        return this.parseValue(this.bytes(file), file);
    }

    private bytes(file: string): string {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try { return fs.readFileSync(file, 'utf8'); }
        catch (err: unknown) {
            const error = toError(err);
            throw new InformAiError(`JSON artifact inaccessible: ${file}`, { cause: error });
        }
    }

    // webpieces-disable no-any-unknown -- narrow JSON before exposing any schema-specific fields
    private parseValue(bytes: string, artifact: string): unknown {
        let value: unknown;
        // webpieces-disable no-unmanaged-exceptions -- boundary translates malformed JSON to a contextual structured plumbing error with its cause
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            value = JSON.parse(bytes);
        } catch (err: unknown) {
            const error = toError(err);
            throw new InformAiError(`Invalid JSON artifact: ${artifact}`, { cause: error });
        }
        return value;
    }
}
