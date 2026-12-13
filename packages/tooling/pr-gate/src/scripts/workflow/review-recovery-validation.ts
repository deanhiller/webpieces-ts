import { ReviewPoolContract } from '@webpieces/rules-config';
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import {
    ReviewContractSelection,
    ReviewVerdictHash,
    ReviewVerdictContent,
    VisualReviewContract,
} from '@webpieces/rules-config';
import { bindingScopeValues, injectable } from 'inversify';
import { InformAiError } from '@webpieces/tooling-common';
import { toError } from '@webpieces/tooling-common/to-error';
import { RecoveryFile } from './review-recovery-files';

/** Untrusted archived JSON is inspected before any file is admitted into active workflow state. */
@injectable(bindingScopeValues.Singleton)
export class ReviewRecoveryValidation {
    // webpieces-disable no-any-unknown -- parse boundary for archived JSON; consumers narrow fields
    object(source: string, name: string): Record<string, unknown> {
        const target = path.join(source, name);
        if (!fs.existsSync(target) || !fs.lstatSync(target).isFile())
            throw new InformAiError(`Missing or non-regular recovery artifact: ${name}`);
        return this.parse(fs.readFileSync(target, 'utf8'), name);
    }
    // webpieces-disable no-any-unknown -- untrusted archived or Git JSON is narrowed before consumption
    parse(bytes: string, label: string): Record<string, unknown> {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions -- invalid evidence becomes an actionable recovery refusal, preserving its cause
        try {
            return this.record(JSON.parse(bytes), label);
        } catch (err: unknown) {
            const error = toError(err);
            throw new InformAiError(`Invalid recovery JSON: ${label}`, { cause: error });
        }
    }
    // webpieces-disable no-any-unknown -- narrow an opaque JSON object, rejecting arrays and null
    record(value: unknown, label: string): Record<string, unknown> {
        if (!value || typeof value !== 'object' || Array.isArray(value))
            throw new InformAiError(`Invalid recovery object: ${label}`);
        return value as Record<string, unknown>;
    }
    // webpieces-disable no-any-unknown -- a single archived field, narrowed to nonempty string
    text(value: Record<string, unknown>, key: string): string {
        if (typeof value[key] !== 'string' || !value[key])
            throw new InformAiError(`Missing recovery field: ${key}`);
        return value[key] as string;
    }
    // webpieces-disable no-any-unknown -- an archived string array, rejected rather than coerced
    strings(value: Record<string, unknown>, key: string): string[] {
        const item = value[key];
        if (!Array.isArray(item) || item.some((part): boolean => typeof part !== 'string' || !part))
            throw new InformAiError(`Invalid recovery array: ${key}`);
        return item as string[];
    }
    // webpieces-disable no-any-unknown -- receipt schema is validated field-by-field
    receipt(source: string): Record<string, unknown> {
        const receipt = this.object(source, 'review-stage.json');
        const round = receipt['round'];
        const cap = receipt['maxReviewerRounds'];
        const pools = new ReviewPoolContract().read(receipt['pools']);
        if (
            !Number.isInteger(round) ||
            !Number.isInteger(cap) ||
            Number(round) < 1 ||
            (pools === undefined
                ? Number(round) > Number(cap)
                : Number(round) > pools.engineering.round + pools.ux.round)
        )
            throw new InformAiError(
                'Recovery requires an existing valid reviewer round and its original budget',
            );
        if (!/^[a-f0-9]{40}$/.test(this.text(receipt, 'headSha')))
            throw new InformAiError('Invalid historical reviewed SHA');
        const roster = this.strings(receipt, 'reviewersBriefed');
        if (!roster.length || new Set(roster).size !== roster.length)
            throw new InformAiError('Invalid frozen review roster');
        const optional = this.strings(receipt, 'optionalBriefed');
        if (optional.some((id): boolean => !roster.includes(id)))
            throw new InformAiError('Optional roster is not part of frozen roster');
        return receipt;
    }
    // webpieces-disable no-any-unknown -- receipt and provenance fields are checked against one another
    verdicts(source: string, files: RecoveryFile[], receipt: Record<string, unknown>): void {
        const latest = Number(receipt['round']);
        const roster = this.strings(receipt, 'reviewersBriefed');
        const optional = this.strings(receipt, 'optionalBriefed');
        for (const id of roster.filter((id): boolean => !optional.includes(id))) {
            if (!files.some((file): boolean => file.name === `review-round${latest}-${id}.json`))
                throw new InformAiError(
                    `Recovery requires the completed frozen roster: missing ${id}`,
                );
        }
        for (const file of files) {
            const numbered = /^review-round(\d+)-/.exec(file.name);
            if (numbered && (Number(numbered[1]) < 1 || Number(numbered[1]) > latest))
                throw new InformAiError('Recovery artifact exceeds the frozen round budget');
            if (
                file.name.endsWith('.provenance.json') &&
                !files.some(
                    (candidate): boolean =>
                        candidate.name === file.name.replace('.provenance.json', '.json'),
                )
            )
                throw new InformAiError('Recovery refuses orphaned provenance');
            const match = /^review-round(\d+)-([\w-]+)\.json$/.exec(file.name);
            if (!match || match[2] === 'fixes') continue;
            const round = Number(match[1]);
            const id = match[2];
            if (!roster.includes(id))
                throw new InformAiError('Recovery verdict is outside the frozen roster');
            if (round < 1 || round > latest)
                throw new InformAiError('Recovery cannot change the original round budget');
            this.verdict(source, file, round, id, receipt, files);
        }
    }
    private verdict(
        source: string,
        file: RecoveryFile,
        round: number,
        id: string,
        // webpieces-disable no-any-unknown -- untrusted archived receipt fields are narrowed and compared to canonical provenance
        receipt: Record<string, unknown>,
        files: RecoveryFile[],
    ): void {
        const verdict = this.object(source, file.name);
        const record = this.object(source, file.name.replace('.json', '.provenance.json'));
        const fields = ['id', 'status', 'agent', 'model', 'output'].map((key): string =>
            this.text(verdict, key),
        );
        // webpieces-disable no-any-unknown -- archived verdict JSON is validated against provenance before admission
        const hash = new ReviewVerdictHash().canonical(verdict as unknown as ReviewVerdictContent);
        if (
            fields[0] !== id ||
            record['writer'] !== 'wp-write-review' ||
            record['checklistId'] !== id ||
            record['round'] !== round ||
            record['status'] !== fields[1] ||
            record['verdictHash'] !== hash ||
            (record['harness'] !== 'terminal' &&
                (typeof record['agentId'] !== 'string' || !record['agentId']))
        )
            throw new InformAiError(`Recovery rejected invalid verdict/provenance: ${file.name}`);
        const anchor = path.join(source, 'summary.json');
        const snapshot = files.find(
            (item): boolean => item.name === `review-selection-round${round}.json`,
        );
        const selection = snapshot
            ? this.parse(snapshot.bytes.toString('utf8'), snapshot.name)
            : receipt;
        const selected = new ReviewContractSelection().fromReceipt(selection, id, round);
        if (
            snapshot &&
            receipt['round'] === round &&
            receipt['evidenceContracts'] !== undefined &&
            new ReviewContractSelection().fromReceipt(receipt, id, round) !== selected
        )
            throw new InformAiError(
                `Original contract invalid: snapshot/receipt selection mismatch for ${id}`,
            );
        new VisualReviewContract().validate(
            anchor,
            id,
            round,
            verdict['visualEvidence'],
            fields[1],
            selected,
        );
        if (!['green', 'yellow', 'orange', 'red'].includes(fields[1]))
            throw new InformAiError('Invalid review color');
        if (!/^[a-f0-9]{64}$/.test(this.text(record, 'scopeHash')))
            throw new InformAiError('Invalid historical scope hash');
        if (round === receipt['round']) {
            const scopes = receipt['scopeHashes'];
            if (
                !scopes ||
                typeof scopes !== 'object' ||
                Array.isArray(scopes) ||
                record['headSha'] !== receipt['headSha'] ||
                record['scopeHash'] !== Reflect.get(scopes, id)
            )
                throw new InformAiError(`Historical scope/briefing mismatch: ${id}`);
        }
        this.validateOrange(source, round, id, fields[1], selection, record);
    }

    // webpieces-disable no-any-unknown -- archived receipt and provenance validated before this closure check
    private validateOrange(source: string, round: number, id: string, status: string, selection: Record<string, unknown>, record: Record<string, unknown>): void {
        if (status === 'orange') {
            if (
                new ReviewContractSelection().policiesFrom(selection)[id]?.repairAcceptance ===
                'independent'
            )
                throw new InformAiError(
                    `Incomplete independent acceptance for ${id}: final ORANGE author fixes cannot recover as independently validated.`,
                );
            this.orangeFix(source, round, id, this.text(record, 'headSha'));
        }
    }
    private orangeFix(source: string, round: number, id: string, head: string): void {
        const fixes = this.object(source, `review-round${round}-fixes.json`);
        if (
            fixes['fromHead'] !== head ||
            !Array.isArray(fixes['responses']) ||
            !fixes['responses'].some(
                (row): boolean =>
                    row &&
                    row.checklistId === id &&
                    typeof row.resolution === 'string' &&
                    row.resolution.length > 0,
            )
        )
            throw new InformAiError(`Recovery requires the original ORANGE author fix for ${id}`);
    }
}
