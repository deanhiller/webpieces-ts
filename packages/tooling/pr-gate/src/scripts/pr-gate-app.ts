import { RecoverReviewCommand, RecoverReviewOptions } from './commands/recover-review-command';
import { DocumentDesign } from '@webpieces/rules-config';
import { injectable, bindingScopeValues } from 'inversify';
import { StartUpdateCommand } from './commands/start-update-command';
import { StartWorkCommand, StartWorkOptions } from './commands/start-work-command';
import { DesignCommandOptions, ReviewDesignCommand } from './commands/review-design-command';
import { FinishDesignCommand } from './commands/finish-design-command';
import { FinishUpdateCommand } from './commands/finish-update-command';
import { StartUpsertPrCommand } from './commands/start-upsert-pr-command';
import { FinishUpsertPrCommand } from './commands/finish-upsert-pr-command';
import { CleanupCommand } from './commands/cleanup-command';
import { CleanupOptions } from './commands/cleanup-options';
import { SyncMainCommand } from './commands/sync-main-command';
import { LandPrCommand, LandPrRequest } from './commands/land-pr-command';
import { CheckPrCommand } from './commands/check-pr-command';
import { ReviewUpsertPrCommand } from './commands/review-upsert-pr-command';
import { ReapWorktreeCommand } from './commands/reap-worktree-command';
import { BuildCommand, BuildOptions } from './commands/build-command';
import { WorkTicket } from './workflow/work-ticket';
import { AwaitReviewsCommand } from './commands/await-reviews-command';
import { BuildQueueCommand, BuildQueueOptions } from './commands/build-queue-command';
import {
    ReviewBudgetCheckOptions,
    WriteReviewCommand,
    WriteReviewOptions,
} from './commands/write-review-command';
import {
    WriteReviewFixesCommand,
    WriteReviewFixesOptions,
} from './commands/write-review-fixes-command';
import { AwaitChecksCommand, AwaitChecksOptions } from './commands/await-checks-command';
import { StartPushDevCommand } from './commands/start-push-dev-command';
import { BuildPushDevCommand, BuildPushDevOptions } from './commands/build-push-dev-command';
import { FinishPushDevCommand, FinishPushDevOptions } from './commands/finish-push-dev-command';
import { HumanPostPrCommand } from './commands/human-post-pr-command';
import { UpsertHotfixPrCommand } from './commands/upsert-hotfix-pr-command';
import { QueuePriority } from './buildd/build-daemon-protocol';
import { PushDevStateStore } from './workflow/push-dev-state';
import { RepoRootFinder } from '@webpieces/rules-config';

/**
 * The pr-gate application root. `container.get(PrGateApp)` resolves the entire workflow DAG (the command
 * classes → the injected git/merge/dashboard services). `@DocumentDesign` marks it the
 * top-of-DAG the DI-design analyzer roots on, so `role:app` pr-gate draws its design. Each `bin/*`
 * entry resolves THIS and calls the matching command method.
 */
@DocumentDesign()
@injectable(bindingScopeValues.Singleton)
export class PrGateApp {
    constructor(
        private readonly recoverReviewCommand: RecoverReviewCommand,
        private readonly startUpdateCommand: StartUpdateCommand,
        private readonly finishUpdateCommand: FinishUpdateCommand,
        private readonly startUpsertPrCommand: StartUpsertPrCommand,
        private readonly finishUpsertPrCommand: FinishUpsertPrCommand,
        private readonly cleanupCommand: CleanupCommand,
        private readonly syncMainCommand: SyncMainCommand,
        private readonly landPrCommand: LandPrCommand,
        private readonly checkPrCommand: CheckPrCommand,
        private readonly reviewUpsertPrCommand: ReviewUpsertPrCommand,
        private readonly reapWorktreeCommand: ReapWorktreeCommand,
        private readonly buildCommand: BuildCommand,
        private readonly awaitReviewsCommand: AwaitReviewsCommand,
        private readonly writeReviewCommand: WriteReviewCommand,
        private readonly writeReviewFixesCommand: WriteReviewFixesCommand,
        private readonly awaitChecksCommand: AwaitChecksCommand,
        private readonly startPushDevCommand: StartPushDevCommand,
        private readonly buildPushDevCommand: BuildPushDevCommand,
        private readonly finishPushDevCommand: FinishPushDevCommand,
        private readonly humanPostPrCommand: HumanPostPrCommand,
        private readonly upsertHotfixPrCommand: UpsertHotfixPrCommand,
        private readonly pushDevStateStore: PushDevStateStore,
        private readonly repoRootFinder: RepoRootFinder,
        private readonly buildQueueCommand: BuildQueueCommand,
        private readonly startWorkCommand: StartWorkCommand,
        private readonly reviewDesignCommand: ReviewDesignCommand,
        private readonly finishDesignCommand: FinishDesignCommand,
    ) {}

    /** `wp-start-work`: create or name the branch, record the work against its ticket, print the prompts (#1529). */
    startWork(options: StartWorkOptions, write: (text: string) => void): Promise<void> {
        return this.startWorkCommand.run(options, write);
    }

    /** `wp-review-design`: skip or brief the design review, and move the work's phase (#1529). */
    reviewDesign(options: DesignCommandOptions, write: (text: string) => void): Promise<void> {
        return this.reviewDesignCommand.run(options, write);
    }

    /** `wp-finish-design`: judge the design verdicts, render design.md, and move the work to IMPLEMENT (#1529). */
    finishDesign(options: DesignCommandOptions, write: (text: string) => void): Promise<void> {
        return this.finishDesignCommand.run(options, write);
    }

    recoverReview(options: RecoverReviewOptions): Promise<void> {
        return this.recoverReviewCommand.run(options);
    }

    /**
     * Refuse `command` while a `wp-build-push-dev` conflict resolution is half-finished.
     *
     * Enforced HERE, at the one place every bin funnels through, rather than in each command: a resolve
     * parks the checkout on a throwaway branch, so every command below would act on a branch that is not
     * the one it thinks it is. Putting the check in nine constructors is nine chances to forget it in the
     * tenth. PushDevStateStore owns the blocked list AND renders the hint from it, so the two cannot drift.
     */
    private assertNoResolveInProgress(command: string): void {
        if (!this.pushDevStateStore.isBlockedDuringResolve(command)) return;
        this.pushDevStateStore.assertIdle(
            this.repoRootFinder.resolveRepoRoot(process.cwd()),
            command,
        );
    }

    /** `wp-start-push-dev`: dev-deploy stage ① — 3-point merge from main, ONLY if the branch is behind it. */
    startPushDev(): Promise<void> {
        this.assertNoResolveInProgress('wp-start-push-dev');
        return this.startPushDevCommand.run();
    }

    /**
     * `wp-build-push-dev`: dev-deploy stage ② — check the branch against dev on a throwaway merge,
     * `pnpm install`, run the dev build, record the copy. NOT blocked during a resolve: re-running it is
     * how a resolve continues, and `--abort` is how it ends.
     */
    buildPushDev(opts: BuildPushDevOptions): Promise<void> {
        return this.buildPushDevCommand.run(opts);
    }

    /** `wp-finish-push-dev`: dev-deploy stage ③ — publish the verified DISPOSABLE copy; `--list`, `--remove`. No PR. */
    finishPushDev(opts: FinishPushDevOptions = new FinishPushDevOptions()): Promise<void> {
        this.assertNoResolveInProgress('wp-finish-push-dev');
        return this.finishPushDevCommand.run(opts);
    }

    /**
     * INTERNAL (`wp-reap-worktree.js`, no `bin` entry): remove ONE named worktree and its branch.
     * `wp-land-pr` spawns it with cwd = the primary clone so the tree it just landed from can be
     * reaped by a process that is not standing in it.
     */
    reapWorktree(args: string[]): Promise<void> {
        return this.reapWorktreeCommand.run(args);
    }

    /**
     * `wp-build`: run this repo's ONE configured build (`commands.pr-gate.buildCommand`) — the same
     * command, resolved by the same resolver, that the PR gate's build stage runs. Not blocked during a
     * dev-deploy resolve: it mutates nothing and reads no branch state.
     */
    build(opts: BuildOptions): Promise<void> {
        return this.buildCommand.run(opts);
    }

    /**
     * `wp-build-queue`: print the build daemon's view (#1495) — running builds with their wait and build time
     * and live memory, then the waiting line in order. It never starts a daemon, so it is never blocked: not
     * during a dev-deploy resolve, and not in any branch state.
     */
    buildQueue(options: BuildQueueOptions, write: (text: string) => void): Promise<void> {
        return this.buildQueueCommand.run(options, write);
    }

    /**
     * `wp-await-reviews`: BLOCK until every reviewer verdict this branch owes has landed, then print
     * them. Not blocked during a dev-deploy resolve: it reads verdict files and mutates nothing.
     */
    awaitReviews(): Promise<void> {
        return this.awaitReviewsCommand.run();
    }

    /**
     * `wp-write-review`: a reviewer subagent submits ONE checklist verdict, with provenance (issue #863).
     * Not blocked during a dev-deploy resolve: it writes only this branch's review state.
     */
    writeReview(opts: WriteReviewOptions): Promise<void> {
        return this.writeReviewCommand.run(opts);
    }

    /** `wp-write-review --check`: may this checklist still be reviewed on this branch (issue #1051)? */
    checkReviewBudget(opts: ReviewBudgetCheckOptions): Promise<void> {
        return this.writeReviewCommand.check(opts);
    }

    /** `wp-write-review-fixes`: the coordinator records committed fixes without editing a reviewer verdict. */
    writeReviewFixes(opts: WriteReviewFixesOptions): Promise<void> {
        return this.writeReviewFixesCommand.run(opts);
    }

    /**
     * `wp-await-checks --pr <n>`: BLOCK until that PR's checks stop running, then print where they
     * landed. Read-only against GitHub, so it too is allowed during a resolve.
     */
    awaitChecks(opts: AwaitChecksOptions): Promise<void> {
        return this.awaitChecksCommand.run(opts);
    }

    /** `wp-start-update`: 3-point squash-update from main (no PR). */
    startUpdate(): Promise<void> {
        this.assertNoResolveInProgress('wp-start-update');
        return this.startUpdateCommand.run();
    }

    /** `wp-finish-update`: validate + finalize a resolved 3-point merge (no PR). */
    finishUpdate(): Promise<void> {
        this.assertNoResolveInProgress('wp-finish-update');
        return this.finishUpdateCommand.run();
    }

    /** `wp-start-upsert-pr`: update from main (3-point merge), hand off summary.json. No build gate, no push. */
    startUpsertPr(): Promise<void> {
        this.assertNoResolveInProgress('wp-start-upsert-pr');
        return this.startUpsertPrCommand.run();
    }

    /** `wp-finish-upsert-pr`: finalize merge, authoritative build gate, dashboard, create/update PR. */
    finishUpsertPr(ticket: WorkTicket, priority: QueuePriority): Promise<void> {
        this.assertNoResolveInProgress('wp-finish-upsert-pr');
        return this.finishUpsertPrCommand.run(ticket, priority);
    }

    /** `wp-human-post-pr`: human-attested post with optional local build and no automated review. */
    humanPostPr(ticket: WorkTicket): Promise<void> {
        this.assertNoResolveInProgress('wp-human-post-pr');
        return this.humanPostPrCommand.run(ticket);
    }

    /**
     * `wp-upsert-hotfix-pr`: the one command for a `/hotfix/` branch — `hotfix-ci` gate, no merge from
     * main, one fast-forward push, upsert the bannered PR, never auto-merge (issue #1057).
     */
    upsertHotfixPr(ticket: WorkTicket): Promise<void> {
        this.assertNoResolveInProgress('wp-upsert-hotfix-pr');
        return this.upsertHotfixPrCommand.run(ticket);
    }

    /**
     * `wp-cleanup`: reap what is provably merged AND every zero-commit husk, then report the rest with
     * the exact flags that take it. `options` carries what argv said — see CleanupOptions.
     */
    cleanup(options: CleanupOptions): Promise<void> {
        this.assertNoResolveInProgress('wp-cleanup');
        return this.cleanupCommand.run(options);
    }

    /**
     * `wp-sync-main`: go to main, fast-forward it, reap dead worktrees and branches, and sweep
     * the orphan directories a project move leaves behind. Replaces `git checkout main && git pull
     * origin main` outright — see SyncMainCommand for why the old pair must stop being accepted
     * rather than surviving beside this.
     */
    syncMain(): Promise<void> {
        this.assertNoResolveInProgress('wp-sync-main');
        return this.syncMainCommand.run();
    }

    /**
     * `wp-land-pr`: squash-merge a PR into main with the compact commit body — this branch's by default,
     * or the one `--pr <n>` names, which is how a coordinator finishes a gone agent's work.
     */
    landPr(request: LandPrRequest): Promise<void> {
        this.assertNoResolveInProgress('wp-land-pr');
        return this.landPrCommand.run(request);
    }

    /**
     * `wp-review-upsert-pr`: STAGE ② — validate the 3-point merge, run the build gate, extract this
     * branch's diff, and brief the reviewer subagents. Unlike the report-only command it replaces, this CAN
     * fail — before any reviewer is spawned, so a broken branch costs no reviewer tokens.
     */
    reviewUpsertPr(ticket: WorkTicket, priority: QueuePriority): Promise<void> {
        this.assertNoResolveInProgress('wp-review-upsert-pr');
        return this.reviewUpsertPrCommand.run(ticket, priority);
    }

    /** `wp-check-pr`: READ-ONLY CI check — verify the PR body carries a valid HMAC gate token for its head sha. */
    checkPr(): Promise<void> {
        return this.checkPrCommand.run();
    }
}
