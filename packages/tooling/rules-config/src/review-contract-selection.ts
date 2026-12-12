import * as fs from 'fs';
import * as path from 'path';
import { InformAiError } from '@webpieces/tooling-common';
import { VISUAL_CONTRACT } from './visual-review-data';

/** Historical client policy, shared by submission, finish and archived recovery. */
export class ReviewContractSelection {
    file(dir: string, round: number): string {
        return path.join(dir, `review-selection-round${round}.json`);
    }

    selected(anchor: string, id: string, round: number): boolean {
        const dir = path.dirname(anchor);
        const snapshot = this.file(dir, round);
        const source = fs.existsSync(snapshot) ? snapshot : path.join(dir, 'review-stage.json');
        if (!fs.existsSync(source)) throw new InformAiError(this.unknown(round));
        // webpieces-disable no-any-unknown -- historical JSON is narrowed before deciding client policy
        const raw = JSON.parse(fs.readFileSync(source, 'utf8')) as Record<string, unknown>;
        const selected = this.fromReceipt(raw, id, round);
        const receiptFile = path.join(dir, 'review-stage.json');
        if (source !== receiptFile && fs.existsSync(receiptFile)) {
            // webpieces-disable no-any-unknown -- a matching-round live receipt must agree with the immutable snapshot
            const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8')) as Record<
                string,
                unknown
            >;
            if (
                receipt['round'] === round &&
                receipt['evidenceContracts'] !== undefined &&
                this.fromReceipt(receipt, id, round) !== selected
            )
                throw new InformAiError(
                    `Original contract invalid: snapshot/receipt selection mismatch for ${id}`,
                );
        }
        const provenance = path.join(dir, `review-round${round}-${id}.provenance.json`);
        if (fs.existsSync(provenance)) {
            // webpieces-disable no-any-unknown -- bind the historical policy to the independently stamped briefing
            const stamp = JSON.parse(fs.readFileSync(provenance, 'utf8')) as Record<
                string,
                unknown
            >;
            const scopes = raw['scopeHashes'];
            if (
                stamp['headSha'] !== raw['headSha'] ||
                !scopes ||
                typeof scopes !== 'object' ||
                stamp['scopeHash'] !== Reflect.get(scopes, id)
            )
                throw new InformAiError(
                    `Original contract invalid: historical briefing/provenance mismatch for ${id}`,
                );
        }
        return selected;
    }

    // webpieces-disable no-any-unknown -- also used for independently authenticated recovery/migration artifacts
    fromReceipt(raw: Record<string, unknown>, id: string, round: number): boolean {
        if (raw['round'] !== round) throw new InformAiError(this.unknown(round));
        const contracts = this.contracts(raw['evidenceContracts'], round);
        if (!Array.isArray(raw['reviewersBriefed']) || !raw['reviewersBriefed'].includes(id))
            throw new InformAiError(
                `Original contract invalid: ${id} is outside round ${round}'s briefing`,
            );
        return contracts[id] === VISUAL_CONTRACT;
    }

    // webpieces-disable no-any-unknown -- distinguish explicit none from unknown/malformed historical policy
    contracts(value: unknown, round: number): Record<string, string> {
        if (value === undefined) throw new InformAiError(this.unknown(round));
        if (value === null || typeof value !== 'object' || Array.isArray(value))
            throw new InformAiError(
                `Original contract invalid: malformed selection for round ${round}`,
            );
        for (const selection of Object.values(value)) {
            if (selection !== VISUAL_CONTRACT)
                throw new InformAiError(
                    `Original contract invalid: unsupported selection for round ${round}`,
                );
        }
        return value as Record<string, string>;
    }

    private unknown(round: number): string {
        return (
            `Original contract selection unknown for round ${round}. Preserve the completed reviews; ` +
            'recover the original briefing/receipt from its authenticated archive with wp-recover-review. ' +
            'Do not infer current policy, fabricate evidence, reset the receipt or replay a capped round. ' +
            'See docs/visual-review-evidence.md for legacy recovery.'
        );
    }
}
