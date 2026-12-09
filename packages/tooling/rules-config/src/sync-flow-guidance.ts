// SINGLE SOURCE OF TRUTH for "how do I bring main into my branch" as told to an AI.
//
// Why this file exists: the guards and the pr-gate bins each used to hand-write their own version of
// this advice, and they drifted — one message told the AI to START with `wp-start-update` and FINISH
// with `wp-finish-upsert-pr`, which is a pairing that does not exist. An AI reading that cannot tell
// which flow it is in. Every guard/bin message now renders from HERE, so the two flows can only ever
// be described one way.

// Every `wp-*` command that BUILDS requires the ticket it builds for (#1491) — two positional args, or
// `none` alone. Where the printer does not know the ticket, a printed command carries this placeholder.
export const TICKET_ARGS = '<tracker> <number>';

// The four gated bins, as the AI must type them. Two flows, two halves each.
export const WP_START_UPDATE = 'pnpm wp-start-update';
export const WP_FINISH_UPDATE = 'pnpm wp-finish-update';
export const WP_START_UPSERT_PR = 'pnpm wp-start-upsert-pr';
export const WP_FINISH_UPSERT_PR = `pnpm wp-finish-upsert-pr ${TICKET_ARGS}`;

// The dev-deploy trio (#1403), staged like the upsert-pr flow. NOT a way to land anything — it publishes a
// DISPOSABLE copy of the branch so a shared dev environment can build it, and never opens a PR. Stage ①
// brings the branch up to date with main (the same 3-point merge as the other two flows); ② checks the
// branch against origin/dev on a throwaway merge and builds it; ③ publishes the copy ② verified.
export const WP_START_PUSH_DEV = 'pnpm wp-start-push-dev';
export const WP_BUILD_PUSH_DEV = `pnpm wp-build-push-dev ${TICKET_ARGS}`;
export const WP_FINISH_PUSH_DEV = 'pnpm wp-finish-push-dev';

// How a piece of work STARTS (#1529): creates or names the branch, records the ticket, prints the repo's
// prompts. Under `commands.start-work.maxDesignRounds ≥ 1` it is the ONLY way an agent creates a branch.
export const WP_START_WORK = `pnpm wp-start-work ${TICKET_ARGS}`;
// The design review between wp-start-work and the PR flow (#1529): ② briefs design reviewers against the
// DECLARED files (or skips below commands.start-work.designReviewMinFiles), ③ reads their verdicts and
// moves the work to IMPLEMENT.
export const WP_REVIEW_DESIGN = `pnpm wp-review-design ${TICKET_ARGS}`;
export const WP_FINISH_DESIGN = `pnpm wp-finish-design ${TICKET_ARGS}`;

/**
 * Renders the canonical guidance blocks. Methods return string[] (not a joined string) so callers can
 * indent//interleave them into their own message without re-wrapping.
 */
export class SyncFlowGuidance {
    /**
     * Both flows, ALWAYS paired. Use this when the caller does NOT know whether a PR is open — an AI
     * shown only one flow picks it even when the other one is the correct one.
     */
    flows(): string[] {
        return [
            'There are exactly TWO flows. Which one you use is decided by ONE question:',
            'is there already an OPEN PR for this branch?',
            '',
        ]
            .concat(this.updateOnlyFlow())
            .concat([''])
            .concat(this.prFlow())
            .concat([''])
            .concat(this.pairingRule())
            .concat([''])
            .concat(this.whyPrForcesFlowB());
    }

    /** Flow A — no PR open yet. */
    updateOnlyFlow(): string[] {
        return [
            '  A. NO PR yet — update-only flow (you are mid-work and just want main\'s changes):',
            `     1. ${WP_START_UPDATE}      ← 3-point merge from main (auto-finalizes if clean)`,
            '     2. /wp-merge                 ← resolve conflicts (ONLY if step 1 reported any)',
            `     3. ${WP_FINISH_UPDATE}     ← finalize (ONLY on the conflict path)`,
        ];
    }

    /** Flow B — a PR is open (or is about to be). */
    prFlow(): string[] {
        return [
            '  B. A PR IS ALREADY OPEN (or you are ready to post one) — PR flow:',
            `     1. ${WP_START_UPSERT_PR}   ← same 3-point merge, then push`,
            '     2. /wp-merge                 ← resolve conflicts (ONLY if step 1 reported any)',
            `     3. ${WP_FINISH_UPSERT_PR}  ← authoritative build gate, then create/update the PR`,
        ];
    }

    /**
     * Flow C — get this branch onto the shared dev server WITHOUT landing it on main.
     *
     * Deliberately printed as a THIRD destination rather than folded into flow B, because the two are
     * opposites and an AI shown only the PR flow will open a PR when it was asked to deploy. Landing on
     * main ships to production; this publishes a throwaway copy that the dev environment's CI composes
     * and rebuilds. It never moves the feature branch and never opens a PR.
     */
    devDeployFlow(): string[] {
        return [
            '  C. You just want it on the SHARED DEV SERVER — no PR, not landing on main:',
            `     1. ${WP_START_PUSH_DEV}     ← 3-point merge from main, ONLY if the branch is behind it`,
            '        /wp-merge                 ← resolve main conflicts (ONLY if step 1 reported any)',
            `     2. ${WP_BUILD_PUSH_DEV}     ← build your branch against main (code rules ON), then merge`,
            '                                     origin/dev into a throwaway, pnpm install, and run',
            '                                     commands.push-dev.buildCommand on it (compile + tests only)',
            '        resolve dev conflicts in the files it lists, then re-run it (ONLY if it reported any)',
            `     3. ${WP_FINISH_PUSH_DEV}    ← publish the copy step 2 verified`,
            '     Your branch never acquires another dev\'s commits — the dev merge happens on a throwaway,',
            '     which is the whole reason the copy exists.',
        ];
    }

    /** The half that keeps drifting: a start from one pair NEVER finishes with the other's finish. */
    pairingRule(): string[] {
        return [
            'PAIRING IS NOT OPTIONAL — a start and a finish from different flows is not a thing:',
            '  wp-start-update    → wp-finish-update',
            '  wp-start-upsert-pr → wp-finish-upsert-pr',
        ];
    }

    /** Why an open PR removes the choice. Safe to print on its own alongside just the PR flow. */
    whyPrForcesFlowB(): string[] {
        return [
            'If a PR is open you MUST use the upsert-pr pair. The 3-point merge REWRITES this branch (it',
            'squashes onto main and force-pushes a new generation), so the open PR\'s history is blown',
            'away and has to be re-pointed in the SAME run. The update-only pair never touches the PR, so',
            'running it with a PR open would strand that PR on the OLD branch generation — which is why',
            'wp-start-update refuses outright when it finds an open PR.',
        ];
    }

    /**
     * The start bin that PAIRS with a finish bin (bare names, no `pnpm` prefix) — so generated text can
     * name the command that actually produced it instead of guessing one of the two. Anything
     * unrecognized comes back unchanged rather than inventing a name.
     */
    pairedStart(finishCommand: string): string {
        if (finishCommand === 'wp-finish-update') return 'wp-start-update';
        if (finishCommand === 'wp-finish-upsert-pr') return 'wp-start-upsert-pr';
        return finishCommand;
    }

    // updateMainAdvice() / featureBranchSyncAdvice() were DELETED 2026-08-03. Their only caller was the
    // shim's fault-D deny, and both paragraphs were another guard's job: redirect-how-to-merge-main
    // fires on its own, with its own message, on exactly the commands they warned about — and
    // featureBranchSyncAdvice() named wp-start-update / wp-start-upsert-pr only to say "not while this
    // block is up", which is pure cost in a message whose one instruction is `pnpm install`.

    /**
     * The read-only alternatives, for when the AI only wanted to LOOK at how it stands vs main. This
     * exists because `git merge --ff-only origin/main` gets typed as if it were a query — it is not,
     * it mutates the branch whenever it succeeds, which is exactly the case you were probing for.
     */
    readOnlyChecks(): string[] {
        return [
            'Only wanted to LOOK (am I behind main? would it fast-forward?) — none of the below mutate:',
            '  git fetch origin main                                 ← refresh the remote ref (no merge)',
            '  git merge-base --is-ancestor origin/main HEAD         ← exit 0 = already contains main',
            '  git rev-list --left-right --count origin/main...HEAD  ← prints "<behind>  <ahead>"',
            '  git log --oneline HEAD..origin/main                   ← what main has that you do not',
            '  git diff --stat origin/main...HEAD                    ← what you changed since the fork point',
            '  cat .webpieces/main-sync-status.json                  ← the tooling\'s own answer, incl.',
            '                                                          the files predicted to conflict',
            '`git merge --ff-only` is NOT a look — it MUTATES on success (that is the whole point of a',
            'fast-forward), so it is blocked like every other merge. Never use it as a probe.',
        ];
    }
}
