import { gitCheckout } from '@webpieces/tooling-common';
import { WorkRecordReader, MergeWorkAssociation } from '@webpieces/repo-workflow-core';
import { unknownKeyErrors } from './config-key-rules';

/** An exact positive opt-in. Absence preserves the caller's existing policy. */
export class BranchExperiment {
    constructor(
        readonly mode: 'ON' | 'OFF',
        readonly onWhileOnBranch: string | null,
    ) {}

    originalBranch(root: string, prospectiveBranch?: string): string {
        const branch = prospectiveBranch ?? gitCheckout.branch(root);
        if (branch === null || branch === 'HEAD') return '';
        return (
            new WorkRecordReader().forBranch(root, branch)?.originalBranch ||
            new MergeWorkAssociation().originalBranch(root, branch) ||
            branch
        );
    }

    active(root: string, prospectiveBranch?: string): boolean {
        const original = this.originalBranch(root, prospectiveBranch);
        return (
            this.mode === 'ON' &&
            original !== '' &&
            (this.onWhileOnBranch === null || original === this.onWhileOnBranch)
        );
    }
}

/** Explicit capacity and independently finite rounds, per stage. */
export class UxReviewConfig extends BranchExperiment {
    constructor(
        mode: 'ON' | 'OFF',
        branch: string | null,
        readonly reviewerAgents: number,
        readonly maxReviewerRounds: number,
    ) {
        super(mode, branch);
    }
}

export class BranchExperimentConfig {
    // webpieces-disable no-any-unknown -- external optional configuration is validated before this transform
    build(value: unknown, ux = false): BranchExperiment | undefined {
        if (value === undefined) return undefined;
        // webpieces-disable no-any-unknown -- external client JSON is narrowed field by field below
        const raw = value as Record<string, unknown>;
        return ux
            ? new UxReviewConfig(
                  raw['mode'] as 'ON' | 'OFF',
                  raw['onWhileOnBranch'] as string | null,
                  raw['reviewerAgents'] as number,
                  raw['maxReviewerRounds'] as number,
              )
            : new BranchExperiment(
                  raw['mode'] as 'ON' | 'OFF',
                  raw['onWhileOnBranch'] as string | null,
              );
    }

    // webpieces-disable no-any-unknown -- one external command section; values are narrowed by the same UX owner
    uxSection(section: Record<string, unknown>, label: string): string[] {
        const errors = this.errors(section['uxReview'], `${label}.uxReview`, true);
        const checklists = section['checklists'];
        if (Array.isArray(checklists) && checklists.some((entry): boolean => entry?.reviewerPool === 'ux') && section['uxReview'] === undefined)
            errors.push('Selected reviewerPool:ux requires explicit uxReview mode, exact branch, reviewerAgents and maxReviewerRounds.');
        return errors;
    }

    // webpieces-disable no-any-unknown -- opaque consumer configuration narrowed field by field
    errors(value: unknown, label: string, ux = false): string[] {
        if (value === undefined) return [];
        if (!value || typeof value !== 'object' || Array.isArray(value))
            return [`${label} must be an object.`];
        // webpieces-disable no-any-unknown -- external client JSON is narrowed field by field below
        const raw = value as Record<string, unknown>;
        const errors = unknownKeyErrors(
            raw,
            ['mode', 'onWhileOnBranch', ...(ux ? ['reviewerAgents', 'maxReviewerRounds'] : [])],
            label,
        );
        if (raw['mode'] !== 'ON' && raw['mode'] !== 'OFF')
            errors.push(`${label}.mode must be ON or OFF; OFF wins.`);
        const branch = raw['onWhileOnBranch'];
        if (
            branch !== null &&
            (typeof branch !== 'string' ||
                branch.trim() !== branch ||
                branch === '' ||
                branch === 'HEAD' ||
                /[\s*?\[\]~^:\\]/.test(branch) ||
                branch.startsWith('-') ||
                branch.includes('..') ||
                branch.includes('@{'))
        )
            errors.push(
                `${label}.onWhileOnBranch must be null (explicit all branches) or one exact original Git branch name; no globs or detached HEAD.`,
            );
        if (ux)
            for (const key of ['reviewerAgents', 'maxReviewerRounds'])
                if (!Number.isSafeInteger(raw[key]) || Number(raw[key]) < 1)
                    errors.push(
                        `${label}.${key} must be an explicit positive integer, including while OFF.`,
                    );
        return errors;
    }
}
