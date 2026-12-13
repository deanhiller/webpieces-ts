import { InformAiError } from '@webpieces/tooling-common';
import {
    FrozenVisualReview,
    VisualReviewScope,
    VisualWorkIdentity,
    VisualReference,
} from './visual-review-data';

import { ReviewVerdictHash } from './review-verdict-hash';

/** Source issue identity and locator inventory, independent of submitted comparisons. */
export class VisualSourceInventory {
    digest(frozen: FrozenVisualReview): string {
        return new ReviewVerdictHash().content(
            frozen.expectations === undefined
                ? [frozen.scope, frozen.workIdentity]
                : [frozen.scope, frozen.workIdentity, frozen.expectations],
        );
    }

    assertIssue(scope: VisualReviewScope, identity: VisualWorkIdentity): void {
        const separator = identity.ticket.indexOf('-');
        const id = identity.ticket.slice(separator + 1).toLowerCase();
        if (
            separator < 1 ||
            !scope.source.url
                .toLowerCase()
                .split(/[/#?]/)
                .some((part): boolean => part === id || part.endsWith(`-${id}`))
        )
            throw new InformAiError(
                'Captured issue URL does not name the current work ticket; foreign/replayed issue evidence refuses.',
            );
    }

    /** Extract every HTML/image locator from the captured issue, including ones omitted from BOTH lists. */
    // webpieces-disable no-any-unknown -- external JSON/canonical data is opaque until the boundary validates its fields
    validate(body: string, references: readonly VisualReference[]): void {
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
            if (!references.some((r: VisualReference): boolean => r.locator === locator))
                throw new InformAiError(
                    `Captured issue reference is missing from expected scope: ${locator}. Retain it as approved or classify context with a reviewer-checked rationale.`,
                );
        }
    }
}
