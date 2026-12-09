import { InformAiError } from '@webpieces/tooling-common';
import { WP_FINISH_DESIGN, WP_REVIEW_DESIGN } from '@webpieces/rules-config';
import { DesignDocReader } from './design-doc';
import { RevisionProvider } from './review-round-state';

/**
 * A design round's revision (#1529): the content hash of design.json. A fix is a REVISED design — the hash
 * moved since the round was briefed — and a recorded fix holds while design.json still has that hash.
 * No git: a design is not committed (it lives under the gitignored `.webpieces/`).
 */
export class DesignRevision implements RevisionProvider {
    readonly nextStep = `re-run ${WP_REVIEW_DESIGN}, or ${WP_FINISH_DESIGN} after the last round.`;

    constructor(
        private readonly designPath: string,
        private readonly reader: DesignDocReader,
    ) {}

    async recordableSince(reviewed: string): Promise<string> {
        const current = this.reader.hash(this.designPath);
        if (current === '' || current === reviewed) {
            throw new InformAiError(`wp-write-review-fixes: revise ${this.designPath} to address the findings first — `
                + 'it is unchanged since the round was briefed, so there is no fix to record.');
        }
        return current;
    }

    async holds(revision: string): Promise<boolean> {
        return this.reader.hash(this.designPath) === revision;
    }

    describeHolding(revision: string): string {
        return `design.json is still the revision ${revision.slice(0, 8)} it was recorded against`;
    }
}
