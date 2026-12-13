import { InformAiError } from '@webpieces/tooling-common';
import * as path from 'path';
import { BranchExperiment, BranchExperimentConfig } from './branch-experiment';

export type ReviewerPoolName = 'engineering' | 'ux';
export class ReviewPoolBudget {
    constructor(
        readonly agents: number,
        readonly limit: number,
        public round: number,
    ) {}
}

/** Pool counters count participating review rounds; event filenames retain their global sequence. */
export class ReviewPools {
    constructor(
        readonly engineering: ReviewPoolBudget,
        readonly ux: ReviewPoolBudget,
        readonly assignments: Record<string, ReviewerPoolName>,
        readonly selector: BranchExperiment,
        readonly originalBranch: string,
        readonly configPath: string,
    ) {}
}

export class ReviewPoolContract {
    // webpieces-disable no-any-unknown -- persisted optional metadata is checked before use
    read(value: unknown): ReviewPools | undefined {
        if (value === undefined) return undefined;
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw this.invalid();
        const raw = value as ReviewPools;
        for (const pool of [raw.engineering, raw.ux])
            if (
                !pool ||
                typeof pool !== 'object' ||
                Array.isArray(pool) ||
                !Number.isSafeInteger(pool.agents) ||
                pool.agents < 0 ||
                !Number.isSafeInteger(pool.limit) ||
                pool.limit < 1 ||
                !Number.isSafeInteger(pool.round) ||
                pool.round < 0 ||
                pool.round > pool.limit
            )
                throw this.invalid();
        if (
            raw.ux.agents < 1 ||
            !raw.assignments ||
            typeof raw.assignments !== 'object' ||
            Array.isArray(raw.assignments) ||
            Object.values(raw.assignments).some(
                (entry): boolean => entry !== 'engineering' && entry !== 'ux',
            ) ||
            !raw.selector ||
            raw.selector.mode !== 'ON' ||
            (raw.selector.onWhileOnBranch !== null &&
                raw.originalBranch !== raw.selector.onWhileOnBranch) ||
            typeof raw.originalBranch !== 'string' ||
            raw.originalBranch.trim() === '' ||
            raw.originalBranch === 'HEAD' ||
            typeof raw.configPath !== 'string' ||
            !path.isAbsolute(raw.configPath) ||
            new BranchExperimentConfig().errors(raw.selector, 'Original pool selector').length > 0
        )
            throw this.invalid();
        return raw;
    }

    budget(pools: ReviewPools, id: string): ReviewPoolBudget {
        const valid = this.read(pools);
        if (valid === undefined) throw this.invalid();
        const name = Object.hasOwn(valid.assignments, id) ? valid.assignments[id] : undefined;
        if (name !== 'engineering' && name !== 'ux')
            throw new InformAiError(`Checklist ${id} lacks its frozen reviewer pool.`);
        return pools[name];
    }

    private invalid(): InformAiError {
        return new InformAiError(
            'Original reviewer pool contract is malformed. Preserve the original selection and authenticated provenance.',
        );
    }
}
