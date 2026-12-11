import { createHash } from 'crypto';
import { ReviewVerdictContent } from './visual-review-data';

/** ONE public provenance hash. Evidence is canonicalized recursively; object key order is immaterial. */
export class ReviewVerdictHash {
    canonical(verdict: ReviewVerdictContent): string {
        // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
        const fields: unknown[] = [
            verdict.id,
            verdict.status,
            verdict.agent,
            verdict.model,
            verdict.output,
        ];
        if (verdict.visualEvidence !== undefined)
            fields.push(this.ordered(verdict.visualEvidence));
        return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
    }

    // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
    content(value: unknown): string {
        return createHash('sha256')
            .update(JSON.stringify(this.ordered(value)))
            .digest('hex');
    }

    // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
    private ordered(value: unknown): unknown {
        // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
        if (Array.isArray(value))
            return value.map((item: unknown): unknown => this.ordered(item));
        if (value === null || typeof value !== 'object') return value;
        // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
        const result: Record<string, unknown> = {};
        for (const key of Object.keys(value).sort())
            result[key] = this.ordered(Reflect.get(value, key));
        return result;
    }
}
