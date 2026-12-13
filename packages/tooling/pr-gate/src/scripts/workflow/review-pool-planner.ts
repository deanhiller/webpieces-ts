import * as path from 'path';
import {
    loadAndValidate,
    RequiredChecklist,
    ReviewContractSelection,
    ReviewPoolBudget,
    ReviewPoolContract,
    ReviewPools,
    ReviewerPoolName,
    ReviewerBriefing,
    BranchExperiment,
} from '@webpieces/rules-config';
import { InformAiError } from '@webpieces/tooling-common';

/** Extends the existing event/receipt history with independent pool counters, never resets budgets. */
export class ReviewPoolPlanner {
    next(
        root: string,
        anchor: string,
        event: number,
        checklists: readonly RequiredChecklist[],
        activeIds: readonly string[],
    ): ReviewPools | undefined {
        const loaded = loadAndValidate(root);
        const stage =
            path.basename(anchor) === 'design.json' ? loaded.commands.startWork : loaded.prGate;
        const config = stage.uxReview;
        let pools: ReviewPools;
        if (event > 1) {
            const previous = new ReviewContractSelection().receipt(anchor, event - 1);
            const original = new ReviewPoolContract().read(previous['pools']);
            if (!original) return undefined;
            pools = new ReviewPools(
                new ReviewPoolBudget(
                    original.engineering.agents,
                    original.engineering.limit,
                    original.engineering.round,
                ),
                new ReviewPoolBudget(original.ux.agents, original.ux.limit, original.ux.round),
                original.assignments,
                original.selector,
                original.originalBranch,
                original.configPath,
            );
        } else {
            if (
                !config?.active(root) ||
                !checklists.some((entry): boolean => entry.reviewerPool === 'ux')
            )
                return undefined;
            const limit =
                'maxDesignRounds' in stage ? stage.maxDesignRounds : stage.maxReviewerRounds;
            pools = new ReviewPools(
                new ReviewPoolBudget(stage.reviewer.maxAgents, limit, 0),
                new ReviewPoolBudget(config.reviewerAgents, config.maxReviewerRounds, 0),
                this.assignments(checklists),
                new BranchExperiment(config.mode, config.onWhileOnBranch),
                config.originalBranch(root),
                loaded.configPath!,
            );
        }
        const participating = new Set(
            activeIds.map((id): 'engineering' | 'ux' => pools.assignments[id]),
        );
        for (const name of participating) {
            const budget = pools[name];
            if (!budget || budget.round >= budget.limit)
                throw new InformAiError(
                    `INCOMPLETE ${name} review: original finite pool budget exhausted; no extra reviewer round is authorized.`,
                );
            budget.round++;
        }
        return new ReviewPoolContract().read(pools);
    }
    private assignments(checklists: readonly RequiredChecklist[]): Record<string, ReviewerPoolName> {
        const result: Record<string, ReviewerPoolName> = {};
        for (const entry of checklists) result[entry.id] = entry.reviewerPool ?? 'engineering';
        return result;
    }

    bindBriefing(briefing: ReviewerBriefing, pools: ReviewPools | undefined): void {
        if (pools === undefined) return;
        const budget = new ReviewPoolContract().budget(pools, briefing.checklistId);
        briefing.reviewPool = pools.assignments[briefing.checklistId];
        briefing.poolRound = budget.round;
        briefing.poolLimit = budget.limit;
        briefing.poolAgents = budget.agents;
    }

}
