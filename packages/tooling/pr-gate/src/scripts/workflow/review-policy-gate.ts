import { ExperimentDeactivation } from './experiment-deactivation';
import * as fs from 'fs';
import * as path from 'path';
import {
    ArtifactJsonReader,
    RequiredChecklist,
    ReviewPoolContract,
    ReviewJsonService,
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
import { ReviewStageReceipt, ReviewStageReceiptService } from './review-stage-receipt';
import { ReviewerIdentity } from './reviewer-identity';

/** Shared enforcement at briefing, submission, design finish and PR finish. */
export class ReviewPolicyGate {
    capacity(checklists: readonly RequiredChecklist[], cap: number, policyLocation: string): void {
        const ux = checklists.filter((entry): boolean => entry.reviewerPool === 'ux');
        const engineering = checklists.filter((entry): boolean => entry.reviewerPool !== 'ux');
        const requiredEngineering = engineering.filter((entry): boolean => entry.required);
        if (ux.length > 0 && cap === 0 && requiredEngineering.length > 0)
            throw new InformAiError(
                `Selected engineering checklists require positive reviewerAgents while the UX pool is active: ${requiredEngineering.map((entry): string => entry.id).join(', ')}. ` +
                    `${policyLocation}. Engineering cap ${cap}; UX cap ${ux[0].reviewer.maxAgents}. Set the named stage's reviewerAgents positive for those required engineering checks, or select only the intended UX checks. UX capacity cannot be borrowed for engineering.`,
            );
        this.poolCapacity(engineering, cap, 'engineering', policyLocation);
        if (ux.length > 0) this.poolCapacity(ux, ux[0].reviewer.maxAgents, 'ux', policyLocation);
    }

    private poolCapacity(
        checklists: readonly RequiredChecklist[],
        cap: number,
        pool: string,
        policyLocation: string,
    ): void {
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
                `Selected ${pool} reviewer groups require ${minimum} distinct contexts, but reviewerAgents is ${cap}.` +
                    `Dedicated: ${dedicated.map((entry): string => entry.id).join(', ')}; shared: ${shared.map((entry): string => entry.id).join(', ') || '(none)'}. ` +
                    `${policyLocation}. Choose sufficient capacity before starting this work; do not group dedicated checklists.`,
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
        if (
            receipt.round > 1 &&
            (fs.existsSync(first) ||
                fs.existsSync(path.join(path.dirname(anchor), 'review-stage.json')))
        ) {
            const original = reader.receipt(anchor, 1);
            if (reader.isLegacy(original)) {
                receipt.reviewContractVersion = undefined;
                receipt.reviewPolicyVersion = undefined;
                receipt.reviewPolicies = undefined;
                receipt.evidenceContracts = undefined;
                receipt.maxReviewerRounds = Number(original['maxReviewerRounds']);
                receipt.reviewerAgentCap =
                    typeof original['reviewerAgentCap'] === 'number'
                        ? original['reviewerAgentCap']
                        : cap;
                receipt.authorIdentities = Array.isArray(original['authorIdentities'])
                    ? original['authorIdentities'].filter(
                          (entry): entry is string => typeof entry === 'string',
                      )
                    : [];
                return; // Continuing the old workflow does not opt it into a new protocol.
            }
            receipt.reviewContractVersion = original['reviewContractVersion'] as number | undefined;
            receipt.reviewPolicies = reader.policiesFrom(original);
            receipt.authorIdentities =
                Object.keys(receipt.reviewPolicies).length === 0 ? [] : this.authors(original);
            receipt.reviewerAgentCap =
                typeof original['reviewerAgentCap'] === 'number'
                    ? original['reviewerAgentCap']
                    : cap;
            receipt.maxReviewerRounds = Number(original['maxReviewerRounds']);
            receipt.evidenceContracts = reader.contractsFor(original, 1);
        } else {
            receipt.reviewPolicies = {};
            for (const entry of checklists) {
                if (entry.reviewerAssignment === undefined && entry.repairAcceptance === undefined)
                    continue;
                const policy = new ReviewPolicy();
                policy.reviewerAssignment = entry.reviewerAssignment;
                if (entry.reviewerPool !== undefined) policy.reviewerPool = entry.reviewerPool;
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
        const dir = path.dirname(anchor);
        if (!fs.existsSync(reader.file(dir, 1))) {
            const live = path.join(dir, 'review-stage.json');
            if (!fs.existsSync(live) || new ArtifactJsonReader().read(live)['round'] === 0) return;
        }
        const policies = reader.policies(anchor, 1);
        const contracts = reader.contractsFor(reader.receipt(anchor, 1), 1);
        const cap = Number(reader.receipt(anchor, 1)['reviewerAgentCap']);
        const pools = new ReviewPoolContract().read(reader.receipt(anchor, 1)['pools']);
        for (const entry of checklists) {
            entry.reviewerAssignment = policies[entry.id]?.reviewerAssignment;
            entry.reviewerPool = policies[entry.id]?.reviewerPool;
            entry.repairAcceptance = policies[entry.id]?.repairAcceptance;
            entry.evidenceContract = contracts[entry.id] as 'visual-v1' | undefined;
            if (entry.reviewerPool === 'ux' && pools)
                entry.reviewer = new ReviewerAgentPolicy(entry.reviewer.agentName, pools.ux.agents);
            if (entry.reviewerPool !== 'ux' && Object.keys(policies).length > 0 && cap > 0)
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
        const dedicated = this.dedicated(anchor, records);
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

    private dedicated(anchor: string, records: ActorVerdict[]): ActorVerdict[] {
        const reader = new ReviewContractSelection();
        const disabled = new Set(
            new ExperimentDeactivation().disabled(
                anchor,
                new ReviewStageReceiptService(new ReviewJsonService()).readIn(path.dirname(anchor)),
            ),
        );
        return records.filter(
            (record): boolean =>
                !disabled.has(record.id) &&
                reader.policy(anchor, record.id, record.round).reviewerAssignment === 'dedicated',
        );
    }

    private assertCapacity(anchor: string, records: ActorVerdict[]): void {
        const reader = new ReviewContractSelection();
        for (const activeRound of new Set(records.map((entry): number => entry.round))) {
            const snapshot = reader.receipt(anchor, activeRound);
            this.assertBundles(
                snapshot,
                activeRound,
                records.filter((entry): boolean => entry.round === activeRound),
            );
            if (snapshot['reviewPolicyVersion'] !== 1) continue;
            const pools = new ReviewPoolContract().read(snapshot['pools']);
            if (pools) {
                this.assertPoolCapacity(
                    snapshot,
                    records.filter((entry): boolean => entry.round === activeRound),
                    pools,
                );
                continue;
            }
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

    /**
     * Tiered `reviewerAgents` (issue #1579): the round's checklists were split into bundles, one per agent, and
     * the split was recorded in the receipt. A reviewer context may write verdicts for ONE bundle only — a
     * context that already submitted for agent 1's bundle and now submits for agent 2's is the wrong agent.
     * Only identified reviewer contexts are judged (a human at a terminal has no agent id to compare), and a
     * respawned agent finishing its own bundle is fine; the frozen cap still bounds how many contexts ran.
     */
    // webpieces-disable no-any-unknown -- the persisted receipt snapshot, narrowed field by field below
    private assertBundles(snapshot: Record<string, unknown>, round: number, records: ActorVerdict[]): void {
        const sizing = snapshot['reviewerSizing'];
        const bundles = typeof sizing === 'object' && sizing !== null ? Reflect.get(sizing, 'bundles') : undefined;
        if (!Array.isArray(bundles)) return;
        const bundleOf = new Map<string, number>();
        for (const bundle of bundles) {
            const ids = Reflect.get(bundle, 'checklistIds');
            const agent = Reflect.get(bundle, 'agent');
            if (Array.isArray(ids) && typeof agent === 'number')
                for (const id of ids) if (typeof id === 'string') bundleOf.set(id, agent);
        }
        const firstSeen = new Map<string, ActorVerdict>();
        for (const record of records) {
            const agent = bundleOf.get(record.id);
            if (agent === undefined || record.actor.agentId === '') continue;
            const earlier = firstSeen.get(record.actor.key());
            if (earlier === undefined) {
                firstSeen.set(record.actor.key(), record);
                continue;
            }
            const earlierAgent = bundleOf.get(earlier.id);
            if (earlierAgent !== agent)
                throw new InformAiError(
                    `Review round ${round}: "${record.id}" was assigned to reviewer agent ${agent}, but this verdict comes from the ` +
                        `context that already submitted "${earlier.id}" for reviewer agent ${earlierAgent}. Each agent submits only ` +
                        'its own bundle (commands.pr-gate.reviewerAgents tiers). Have the agent assigned this bundle — the one ' +
                        'wp-review-upsert-pr named for it — review and submit it.',
                );
        }
    }

    private assertPoolCapacity(
        // webpieces-disable no-any-unknown -- authenticated persisted fields are narrowed by the shared pool contract before enforcement
        snapshot: Record<string, unknown>,
        records: ActorVerdict[],
        pools: import('@webpieces/rules-config').ReviewPools,
    ): void {
        const authors = this.authors(snapshot);
        for (const record of records)
            if (authors.includes(record.actor.key()))
                throw new InformAiError(
                    `Reviewer ${record.id} is an implementation author; separate actual author/engineering/UX contexts are required.`,
                );
        for (const name of ['engineering', 'ux'] as const) {
            const actors = new Set(
                records
                    .filter((entry): boolean => pools.assignments[entry.id] === name)
                    .map((entry): string => entry.actor.key()),
            );
            if (actors.size > pools[name].agents)
                throw new InformAiError(
                    `${name} pool uses ${actors.size} actual reviewer contexts above frozen capacity ${pools[name].agents}.`,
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
