import * as fs from 'fs';
import * as path from 'path';
import {
    ArtifactJsonReader,
    RequiredChecklist,
    ReviewContractSelection,
    ReviewPolicy,
    ReviewerAgentPolicy,
} from '@webpieces/rules-config';
import {
    REVIEW_AUTHOR_CONTEXT,
    ReviewIdentityStampService,
    ReviewContextIdentity,
} from '@webpieces/repo-workflow-core';
import { InformAiError } from '@webpieces/tooling-common';
import { ReviewStageReceipt } from './review-stage-receipt';
import { ReviewerIdentity } from './reviewer-identity';

/** Shared enforcement at briefing, submission, design finish and PR finish. */
export class ReviewPolicyGate {
    capacity(checklists: readonly RequiredChecklist[], cap: number): void {
        const selected = checklists.filter((entry): boolean => entry.required);
        const dedicated = selected.filter(
            (entry): boolean => entry.reviewerAssignment === 'dedicated',
        );
        if (dedicated.length === 0) return;
        const shared = selected.filter(
            (entry): boolean => entry.reviewerAssignment !== 'dedicated',
        );
        const minimum = dedicated.length + (shared.length > 0 ? 1 : 0);
        if (minimum > cap)
            throw new InformAiError(
                `Selected reviewer groups require ${minimum} distinct contexts, but reviewerAgents is ${cap}. ` +
                    `Dedicated: ${dedicated.map((entry): string => entry.id).join(', ')}; shared: ${shared.map((entry): string => entry.id).join(', ') || '(none)'}. ` +
                    'Choose sufficient capacity before starting this work; do not group dedicated checklists.',
            );
    }

    // eslint-disable-next-line @typescript-eslint/max-params
    prepare(
        cwd: string,
        anchor: string,
        receipt: ReviewStageReceipt,
        checklists: readonly RequiredChecklist[],
        cap: number,
        capturedAuthors?: string[],
    ): void {
        const reader = new ReviewContractSelection();
        const first = reader.file(path.dirname(anchor), 1);
        if (receipt.round > 1 && fs.existsSync(first)) {
            const original = reader.receipt(anchor, 1);
            receipt.reviewPolicies = reader.policiesFrom(original);
            receipt.authorIdentities =
                Object.keys(receipt.reviewPolicies).length === 0 ? [] : this.authors(original);
            receipt.reviewerAgentCap =
                typeof original['reviewerAgentCap'] === 'number'
                    ? original['reviewerAgentCap']
                    : cap;
            receipt.maxReviewerRounds = Number(original['maxReviewerRounds']);
            receipt.evidenceContracts = reader.contracts(original['evidenceContracts'], 1);
        } else {
            receipt.reviewPolicies = {};
            for (const entry of checklists) {
                if (entry.reviewerAssignment === undefined && entry.repairAcceptance === undefined)
                    continue;
                const policy = new ReviewPolicy();
                policy.reviewerAssignment = entry.reviewerAssignment;
                policy.repairAcceptance = entry.repairAcceptance;
                receipt.reviewPolicies[entry.id] = policy;
            }
            receipt.reviewerAgentCap = cap;
        }
        if (Object.keys(receipt.reviewPolicies).length === 0) return;
        receipt.authorIdentities = [
            ...new Set([...receipt.authorIdentities, ...(capturedAuthors ?? this.author(cwd))]),
        ];
    }

    author(cwd: string): string[] {
        const stamps = new ReviewIdentityStampService();
        const author = stamps.take(cwd, REVIEW_AUTHOR_CONTEXT);
        if (
            author === null ||
            !author.sessionId ||
            !author.cwd ||
            path.resolve(author.cwd) !== path.resolve(cwd) ||
            !['codex', 'claude-code'].includes(author.aiType)
        )
            throw new InformAiError(
                'Selected dedicated review requires a fresh author-context hook stamp. This installed hook does not attest the implementation owner. Use a matching-release isolated harness; do not invent identity or replay completed reviews.',
            );
        stamps.observeAuthor(cwd, author);
        return stamps.observedAuthors(cwd);
    }

    applyHistorical(anchor: string, checklists: readonly RequiredChecklist[]): void {
        const reader = new ReviewContractSelection();
        if (!fs.existsSync(reader.file(path.dirname(anchor), 1))) return;
        const policies = reader.policies(anchor, 1);
        const contracts = reader.contracts(reader.receipt(anchor, 1)['evidenceContracts'], 1);
        const cap = Number(reader.receipt(anchor, 1)['reviewerAgentCap']);
        for (const entry of checklists) {
            entry.reviewerAssignment = policies[entry.id]?.reviewerAssignment;
            entry.repairAcceptance = policies[entry.id]?.repairAcceptance;
            entry.evidenceContract = contracts[entry.id] as 'visual-v1' | undefined;
            if (Object.keys(policies).length > 0 && cap > 0)
                entry.reviewer = new ReviewerAgentPolicy(entry.reviewer.agentName, cap);
        }
    }

    assert(anchor: string, cwd: string, candidate?: ReviewerIdentity, id = '', round = 0): void {
        const reader = new ReviewContractSelection();
        const dir = path.dirname(anchor);
        const records: ActorVerdict[] = [];
        for (const name of fs.readdirSync(dir)) {
            const match = /^review-round(\d+)-(.+)\.provenance\.json$/.exec(name);
            if (match === null) continue;
            const raw = new ArtifactJsonReader().read(path.join(dir, name));
            const original = reader.receipt(anchor, Number(match[1]));
            if (
                (raw['policyHash'] !== undefined ||
                    Object.keys(reader.policiesFrom(original)).length > 0) &&
                raw['policyHash'] !== reader.binding(original)
            )
                throw new InformAiError(
                    'Original review assignment/closure policy differs from independent provenance.',
                );
            records.push(
                new ActorVerdict(
                    match[2],
                    Number(match[1]),
                    new ReviewContextIdentity(
                        typeof raw['harness'] === 'string' ? raw['harness'] : '',
                        typeof raw['sessionId'] === 'string' ? raw['sessionId'] : '',
                        typeof raw['agentId'] === 'string' ? raw['agentId'] : '',
                    ),
                ),
            );
        }
        if (candidate !== undefined)
            records.push(
                new ActorVerdict(
                    id,
                    round,
                    new ReviewContextIdentity(
                        candidate.harness,
                        candidate.sessionId,
                        candidate.agentId,
                    ),
                ),
            );
        const dedicated = records.filter(
            (record): boolean =>
                reader.policy(anchor, record.id, record.round).reviewerAssignment === 'dedicated',
        );
        const observed =
            dedicated.length > 0 ? new ReviewIdentityStampService().observedAuthors(cwd) : [];
        for (const record of dedicated) {
            const snapshot = reader.receipt(anchor, record.round);
            const authors = [...this.authors(snapshot), ...observed];
            if (
                !record.actor.sessionId ||
                !record.actor.agentId ||
                !['codex', 'claude-code'].includes(record.actor.harness)
            )
                throw new InformAiError(
                    `Dedicated ${record.id} lacks authenticated harness reviewer identity; terminal/model labels cannot establish separation.`,
                );
            if (authors.includes(record.actor.key()))
                throw new InformAiError(
                    `Dedicated ${record.id} was submitted by an implementation author; independent acceptance refused.`,
                );
            for (const other of records)
                if (other.id !== record.id && other.actor.key() === record.actor.key())
                    throw new InformAiError(
                        `Dedicated ${record.id} shares reviewer identity with ${other.id}; separate actual contexts are required.`,
                    );
        }
        this.assertCapacity(anchor, records);
    }

    private assertCapacity(anchor: string, records: ActorVerdict[]): void {
        const reader = new ReviewContractSelection();
        for (const activeRound of new Set(records.map((entry): number => entry.round))) {
            const snapshot = reader.receipt(anchor, activeRound);
            if (snapshot['reviewPolicyVersion'] !== 1) continue;
            const cap = Number(snapshot['reviewerAgentCap']);
            const actors = new Set(
                records
                    .filter((entry): boolean => entry.round === activeRound)
                    .map((entry): string => entry.actor.key()),
            );
            if (cap > 0 && actors.size > cap)
                throw new InformAiError(
                    `Review round ${activeRound} uses ${actors.size} actual reviewer contexts above frozen reviewerAgents ${cap}.`,
                );
        }
    }

    // webpieces-disable no-any-unknown -- protected persisted author bindings are narrowed before enforcement
    private authors(raw: Record<string, unknown>): string[] {
        const value = raw['authorIdentities'];
        if (
            !Array.isArray(value) ||
            value.length === 0 ||
            value.some((entry): boolean => typeof entry !== 'string' || entry.trim() === '')
        )
            throw new InformAiError(
                'Selected review lacks original author identity binding. Preserve its original receipt.',
            );
        return value as string[];
    }
}

class ActorVerdict {
    constructor(
        readonly id: string,
        readonly round: number,
        readonly actor: ReviewContextIdentity,
    ) {}
}
