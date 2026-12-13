import * as fs from 'fs';
import { ReviewPoolContract } from './review-pools';
import * as path from 'path';
import { InformAiError } from '@webpieces/tooling-common';
import { VISUAL_CONTRACT } from './visual-review-data';
import { ArtifactJsonReader } from './artifact-json-reader';
import { ReviewPolicy } from './review-policy';
import { ReviewVerdictHash } from './review-verdict-hash';

/** Historical client policy, shared by submission, finish and archived recovery. */
export class ReviewContractSelection {
    // webpieces-disable no-any-unknown -- canonical policy binding stored with actual independent provenance
    binding(raw: Record<string, unknown>): string {
        const fields = [
            raw['reviewPolicyVersion'],
            raw['reviewPolicies'],
            raw['authorIdentities'],
            raw['reviewerAgentCap'],
            raw['maxReviewerRounds'],
            raw['evidenceContracts'],
        ];
        if (raw['pools'] !== undefined) fields.push(raw['pools']);
        if (raw['designExperiment'] !== undefined) fields.push(raw['designExperiment']);
        return new ReviewVerdictHash().content(fields);
    }
    // webpieces-disable no-any-unknown -- historical policy is validated before use
    receipt(anchor: string, round: number): Record<string, unknown> {
        const dir = path.dirname(anchor);
        const snapshot = this.file(dir, round);
        const live = path.join(dir, 'review-stage.json');
        const raw = new ArtifactJsonReader().read(fs.existsSync(snapshot) ? snapshot : live);
        // Older releases kept only the live receipt. For their carried rounds this supplies
        // the legacy protocol/budget only, never a replacement reviewed SHA or scope.
        if (raw['round'] !== round && (fs.existsSync(snapshot) || !this.legacyHistory(raw, round)))
            throw new InformAiError(this.unknown(round));
        if (fs.existsSync(snapshot) && fs.existsSync(live)) {
            const current = new ArtifactJsonReader().read(live);
            if (current['round'] === round) {
                for (const key of [
                    'reviewContractVersion',
                    'reviewPolicyVersion',
                    'reviewPolicies',
                    'authorIdentities',
                    'reviewerAgentCap',
                    'pools',
                    'designExperiment',
                ])
                    if (
                        new ReviewVerdictHash().content(raw[key]) !==
                        new ReviewVerdictHash().content(current[key])
                    )
                        throw new InformAiError(
                            `Original contract invalid: snapshot/receipt ${key} mismatch.`,
                        );
            }
        }
        return raw;
    }

    policies(anchor: string, round: number): Record<string, ReviewPolicy> {
        return this.policiesFrom(this.receipt(anchor, round));
    }

    policy(anchor: string, id: string, round: number): ReviewPolicy {
        return this.policies(anchor, round)[id] ?? new ReviewPolicy();
    }

    // webpieces-disable no-any-unknown -- versioned history distinguishes pre-capability records from malformed new records
    policiesFrom(raw: Record<string, unknown>): Record<string, ReviewPolicy> {
        if (raw['reviewPolicyVersion'] === undefined && raw['reviewPolicies'] === undefined)
            return {};
        const pools = new ReviewPoolContract().read(raw['pools']);
        const value = raw['reviewPolicies'];
        if (
            raw['reviewPolicyVersion'] !== 1 ||
            !value ||
            typeof value !== 'object' ||
            Array.isArray(value)
        )
            throw new InformAiError(
                'Original review policy unknown or malformed; preserve its authenticated original snapshot.',
            );
        const result: Record<string, ReviewPolicy> = {};
        for (const [id, entry] of Object.entries(value)) {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry))
                throw new InformAiError(`Malformed review policy for ${id}.`);
            const assignment = Reflect.get(entry, 'reviewerAssignment');
            const closure = Reflect.get(entry, 'repairAcceptance');
            if (
                Object.keys(entry).some(
                    (key): boolean =>
                        !['reviewerAssignment', 'repairAcceptance', 'reviewerPool'].includes(key),
                ) ||
                (Reflect.get(entry, 'reviewerPool') !== undefined &&
                    Reflect.get(entry, 'reviewerPool') !== 'ux') ||
                (assignment !== undefined && assignment !== 'dedicated') ||
                (closure !== undefined && (closure !== 'independent' || assignment !== 'dedicated'))
            )
                throw new InformAiError(`Malformed review policy for ${id}.`);
            result[id] = Object.assign(new ReviewPolicy(), entry);
            if (
                closure === 'independent' &&
                (!raw['evidenceContracts'] ||
                    typeof raw['evidenceContracts'] !== 'object' ||
                    Reflect.get(raw['evidenceContracts'], id) !== VISUAL_CONTRACT)
            )
                throw new InformAiError(
                    `Original independent repair policy lacks its selected visual contract: ${id}.`,
                );
        }
        if (
            Object.keys(result).length > 0 &&
            (!Number.isInteger(raw['reviewerAgentCap']) ||
                (pools
                    ? raw['reviewerAgentCap'] !== pools.engineering.agents
                    : Number(raw['reviewerAgentCap']) < 1) ||
                !Array.isArray(raw['authorIdentities']) ||
                raw['authorIdentities'].length === 0)
        )
            throw new InformAiError(
                'Original selected policy lacks a valid reviewer cap or authenticated author binding.',
            );
        return result;
    }

    file(dir: string, round: number): string {
        return path.join(dir, `review-selection-round${round}.json`);
    }

    selected(anchor: string, id: string, round: number): boolean {
        const dir = path.dirname(anchor);
        const snapshot = this.file(dir, round);
        const source = fs.existsSync(snapshot) ? snapshot : path.join(dir, 'review-stage.json');
        if (!fs.existsSync(source)) throw new InformAiError(this.unknown(round));
        // webpieces-disable no-any-unknown -- historical JSON is narrowed before deciding client policy
        const raw = new ArtifactJsonReader().read(source);
        if (!fs.existsSync(snapshot) && raw['round'] !== round && this.legacyHistory(raw, round))
            return false; // Original verdict/provenance validation still owns the earlier SHA/scope.
        const selected = this.fromReceipt(raw, id, round);
        const receiptFile = path.join(dir, 'review-stage.json');
        if (source !== receiptFile && fs.existsSync(receiptFile)) {
            // webpieces-disable no-any-unknown -- a matching-round live receipt must agree with the immutable snapshot
            const receipt = new ArtifactJsonReader().read(receiptFile);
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
            const stamp = new ArtifactJsonReader().read(provenance);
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
        const contracts = this.contractsFor(raw, round);
        if (!Array.isArray(raw['reviewersBriefed']) || !raw['reviewersBriefed'].includes(id))
            throw new InformAiError(
                `Original contract invalid: ${id} is outside round ${round}'s briefing`,
            );
        return contracts[id] === VISUAL_CONTRACT;
    }

    /** Absence before this capability means the legacy identity/output review protocol. */
    // webpieces-disable no-any-unknown -- persisted capability markers distinguish legacy work from damaged new receipts
    contractsFor(raw: Record<string, unknown>, round: number): Record<string, string> {
        const version = raw['reviewContractVersion'];
        if (version !== undefined && version !== 1)
            throw new InformAiError(
                `Unsupported original review contract version for round ${round}.`,
            );
        if (this.isLegacy(raw)) return {};
        return this.contracts(raw['evidenceContracts'], round);
    }

    /** A persisted pre-capability workflow, rather than missing metadata in a new protocol. */
    // webpieces-disable no-any-unknown -- classify only explicit absence of all newer protocol markers
    isLegacy(raw: Record<string, unknown>): boolean {
        return (
            raw['reviewContractVersion'] === undefined &&
            raw['evidenceContracts'] === undefined &&
            raw['reviewPolicyVersion'] === undefined &&
            raw['reviewPolicies'] === undefined &&
            raw['pools'] === undefined
        );
    }

    // webpieces-disable no-any-unknown -- old live receipts retain the finite workflow budget
    private legacyHistory(raw: Record<string, unknown>, round: number): boolean {
        return (
            this.isLegacy(raw) &&
            Number.isInteger(round) &&
            round > 0 &&
            Number.isInteger(raw['round']) &&
            Number.isInteger(raw['maxReviewerRounds']) &&
            Number(raw['round']) >= round &&
            Number(raw['round']) <= Number(raw['maxReviewerRounds'])
        );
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
            'A review using the newer protocol requires its original selection metadata. Restore the original tool-written receipt/snapshot; legacy unversioned reviews continue automatically. ' +
            'Do not infer current policy, fabricate evidence, reset the receipt or replay a capped round. ' +
            'See docs/visual-review-evidence.md for legacy recovery.'
        );
    }
}
