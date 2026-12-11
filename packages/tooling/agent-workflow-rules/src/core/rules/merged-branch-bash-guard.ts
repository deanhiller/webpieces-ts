import { gitCheckout } from '@webpieces/tooling-common';

import { Option, StartWorkConfig } from '@webpieces/rules-config';
import { BRANCH_STATE_GUARD_KEY } from '../../policy-keys';
import { BranchStateGuardConfig } from "../../configs/main-sync-guard-configs";
import { BranchIdentity, DEFAULT_HANG_TIMEOUT_MINUTES, readMainSyncStatus, MainSyncStatus } from '@webpieces/repo-workflow-core';

import type { BashContext, Violation } from '@webpieces/hook-runtime';
import { Violation as V } from '@webpieces/hook-runtime';
import { BashRuleBase } from '@webpieces/hook-runtime';
import { FixHint } from '@webpieces/hook-runtime';
import { triggerMainSyncRefresh } from '../main-sync-refresh';
import { hangTimeoutOf } from '../main-sync-timeout';
import { logGuardDecision, GuardDecision, Verdict, matrixL2Row } from '../decision-log';
import { writeBranchStateMatrixDoc, branchStateMatrixPointer } from '../l2-matrix-doc';
import { L0_FAULT_NONE } from '@webpieces/rules-config';
import { CommandScanner } from '@webpieces/hook-runtime';
import { MergedBranchMessage } from './merged-branch-message';
import { TreeRecovery } from './tree-recovery';
import { BranchStartCure } from './branch-start-cure';
import { RecoveryAllowlist } from './recovery-allowlist';

/**
 * The BASH half of the merged-branch protection — the gap that let a whole session run on an
 * already-merged branch.
 *
 * feature-branch-guard blocks Write/Edit and read-stale-guard blocks the Read tool when the
 * checked-out branch's PR is already merged into main, but BOTH are file-scoped: a `runBash()` command
 * never reaches either. So an agent that only ran shell — `scripts/local.sh start lang` (boots
 * servers), `cat`/`ls` of repo files, git — sailed through, even though the very same
 * `branchAlreadyMerged` flag was loaded and logged on the Bash path (the `calls/` stream →
 * `merged=PR#…`). It was computed and thrown away; nothing consulted it for a block.
 *
 * Those two file guards intentionally leave Bash alone ("every cure is a Bash command, so Bash is the
 * escape hatch — never wedge it"). This guard therefore DEFAULT-DENIES Bash on a merged branch but
 * allowlists exactly the commands that get you OFF the branch (the fresh-start / cleanup git commands,
 * switching away, read-only orientation, wp-* cleanup, installs). The redirect it returns names those
 * same commands, so following it can never re-trip the guard — the agent is redirected, not wedged.
 *
 * FAIL-OPEN like its siblings: branch undeterminable, no cache yet, or a cache for a DIFFERENT branch
 * → allow. The cache is per-branch (`status.branch` is the branch it was computed FOR), so acting on
 * another branch's snapshot is never allowed.
 *
 * On the DELIBERATELY-UNFIXED staleness window: the cache is only as fresh as the last detached
 * refresh, so for a few seconds after a merge lands mid-session it can still read `merged=NO` and this
 * guard fails open. That window is tiny and self-closing — agents burst tool calls every few seconds
 * and every Bash call re-triggers the refresh, so `branchAlreadyMerged` flips within 1–3 calls and the
 * next command is caught. Closing it synchronously would require the slow `gh pr list` on the blocking
 * path (the thing the whole cache design avoids) and would mean blocking on stale/uncertain data,
 * which violates the fail-open principle every one of these guards is built on. Not worth it.
 */
export class MergedBranchBashGuardRule extends BashRuleBase<BranchStateGuardConfig> {
    constructor(config: BranchStateGuardConfig, startWork: StartWorkConfig) {
        super(config, 'merged-branch-bash-guard', BRANCH_STATE_GUARD_KEY);
        this.cure = new BranchStartCure(startWork);
    }
    // How a new branch is started — raw `checkout -b` when commands.start-work is OFF, wp-start-work when ON.
    private readonly cure: BranchStartCure;

    private readonly scanner = new CommandScanner();
    // ROW 4, the skip list — shared with stale-main-bash-guard so the two states cannot drift apart
    // about what "gets you out" means. See recovery-allowlist.ts.
    private readonly recoveryList = new RecoveryAllowlist(this.scanner);
    private readonly branches = new BranchIdentity();

    readonly description =
        'Block ordinary Bash on an already-merged branch (allowlisting only recovery/cleanup and ' +
        'read-only inspection commands), so a session cannot proceed on a stale post-merge branch.';
    override readonly defaultOptions = {
        hangTimeoutMinutes: DEFAULT_HANG_TIMEOUT_MINUTES,
    };
    get fixHint(): FixHint {
        return new FixHint(
        'This branch is already merged into main — do not keep working here.',
        'Get onto a fresh branch off origin/main, then retry:',
        [
            new Option(this.cure.enabled
                ? `${this.cure.branch('')} (in a worktree: ${this.cure.worktree('', '<absolute-dir>', '<new>')}). Then re-run your command.`
                : 'git fetch origin main && git checkout -b <new-branch> origin/main (in a worktree: git worktree add ../<dir> -b <new> origin/main). Then re-run your command.', true),
            new Option('Still allowed here: recovery/cleanup git, read-only git status|log|diff|show|branch, gh GENERALLY (it talks to GitHub, not to this tree — but not gh repo clone / pr checkout / run download, which write local files), curl/wget without -o/-O or a > redirect, switching branches/worktrees, pnpm wp-sync-main and pnpm wp-cleanup, and installs/upgrades.'),
            new Option('Disable in webpieces.config.json under hookGuards → branch-state-guard (mode OFF) if intentional — that one key governs the Write, Read and Bash halves of this policy together.'),
        ],
        );
    }

    check(ctx: BashContext): readonly Violation[] {
        const branch = this.currentBranch(ctx.workspaceRoot);
        // Can't determine the branch (not a git repo, git unavailable) → never block. Fail-open.
        if (branch === null) return this.failOpen(ctx, branch, 'branch-undeterminable');
        // A `/hotfix/` branch never takes main (issue #1371): its only cure here — branch off origin/main —
        // would ship unpromoted main to production. L2 row 14: exempt.
        if (this.branches.isHotfix(branch)) return this.exempt(ctx, branch, 'hotfix-branch (cut from production; main is never merged in)');

        // Keep the shared cache warm for the next call. Detached; never blocks this command. (The
        // runner also warms it, but only when feature-branch-guard is loaded — do it here too so this
        // guard is self-sufficient when that one is off.)
        triggerMainSyncRefresh(ctx.workspaceRoot, branch, hangTimeoutOf(this.config));

        const status = readMainSyncStatus(ctx.workspaceRoot, branch);
        // No cache yet (first command of the session), or a branch this refresh has not seen → allow;
        // the refresh we just spawned populates it.
        if (status === null) return this.failOpen(ctx, branch, 'no-sync-cache', 'cache=none');

        const cache = this.cacheSummary(status);
        // BELT-AND-BRACES since the cache became branch-keyed: the entry was looked up BY `branch`, so
        // a mismatch is a shape bug rather than the old "cache is for another branch" state. Kept so
        // such a bug degrades to an allow. Unreachable in normal operation.
        if (status.branch !== branch) return this.failOpen(ctx, branch, 'stale-cross-branch-cache', cache);

        // NOT-MERGED, or NOT-ASKED? `branchAlreadyMerged: false` is produced both by "this branch has
        // no merged PR" and by "the forge could not be reached" (`gh` missing, unauthenticated,
        // rate-limited, offline). Same allow either way — never block on data you could not establish
        // — but the LOG must not call the second one an approval, or the trail cannot tell a policy
        // that is protecting something from one that is quietly standing down.
        // For THIS guard the merged flag is the ONLY block condition, so an unreachable forge means
        // it is fully abstaining — the state it exists to catch cannot be observed at all.
        if (!status.branchAlreadyMerged) {
            return status.forgeReachable
                ? this.allow(ctx, branch, 'clean-feature-branch', cache)
                : this.failOpen(ctx, branch, 'no-forge', cache);
        }

        // Merged. Allow ONLY when every segment of the command is a recovery / cleanup / read-only
        // inspection command — anything else (servers, builds, tests, cat/ls of repo files, git writes)
        // is denied with the redirect.
        if (this.recoveryList.isFullyRecovery(ctx)) {
            return this.allow(ctx, branch, 'merged-branch recovery/inspection (allowlisted)', cache);
        }

        const pr = status.mergedPr !== '' ? status.mergedPr : '?';
        return this.block(ctx, branch, `already-merged PR#${pr}`, this.mergedMessage(ctx.workspaceRoot, branch, status.mergedPr), cache);
    }

    private mergedMessage(workspaceRoot: string, branch: string, mergedPr: string): string {
        return new MergedBranchMessage(workspaceRoot, this.cure).forBash(
            branch, mergedPr, new TreeRecovery().kindOf(workspaceRoot), workspaceRoot,
        );
    }

    // One-line summary of the async-written cache that drove this decision (mirrors the file guards),
    // so a wrong allow/block is traceable to the exact main-sync-status.json read.
    private cacheSummary(status: MainSyncStatus): string {
        const merged = status.branchAlreadyMerged ? `PR#${status.mergedPr !== '' ? status.mergedPr : '?'}` : 'no';
        return `cache=${status.branch} merged=${merged} conflict=${String(status.conflict)} ts=${status.timestamp}`;
    }

    /**
     * The guard could not ESTABLISH the state it judges on, so it judged nothing.
     *
     * A sibling of allow() rather than a reason string passed to it, because the difference has to
     * reach the LOG as a value: `ALLOW_FAIL_OPEN` vs `ALLOW`. It was previously a `' (fail-open)'`
     * suffix on the free-text reason, which meant an abstention and a real approval were the same
     * verdict and the abstentions could not be counted — so nobody could tell whether these guards
     * were protecting anything or quietly standing down. Never block on data you could not
     * establish; but say out loud, in a field, that you did not establish it.
     */
    private failOpen(ctx: BashContext, branch: string | null, reason: string, cache: string = '-'): readonly Violation[] {
        this.logDecision(ctx, branch, 'ALLOW_FAIL_OPEN', reason, cache);
        return [];
    }

    private allow(ctx: BashContext, branch: string | null, reason: string, cache: string = '-'): readonly Violation[] {
        this.logDecision(ctx, branch, 'ALLOW', reason, cache);
        return [];
    }

    /** The policy does not apply to this branch at all — logged `ALLOW_EXEMPT`, never confused with an approval. */
    private exempt(ctx: BashContext, branch: string, reason: string): readonly Violation[] {
        this.logDecision(ctx, branch, 'ALLOW_EXEMPT', reason, '-');
        return [];
    }

    private block(ctx: BashContext, branch: string, reason: string, message: string, cache: string = '-'): readonly Violation[] {
        this.logDecision(ctx, branch, 'BLOCK_AI_CURE', reason, cache);
        // Deliver the matrix and name the row — see stale-main-bash-guard.block for why it is lazy.
        const pointer = branchStateMatrixPointer(writeBranchStateMatrixDoc(ctx.workspaceRoot), matrixL2Row(reason).row);
        return [new V(1, this.truncate(ctx.command), message + pointer)];
    }

    private truncate(s: string): string {
        const MAX = 120;
        return s.length <= MAX ? s : s.slice(0, MAX) + '…';
    }

    private logDecision(ctx: BashContext, branch: string | null, verdict: Verdict, reason: string, cache: string): void {
        logGuardDecision(
            ctx.workspaceRoot,
            new GuardDecision('merged-branch-bash-guard', 'Bash', ctx.command, branch ?? 'unknown', verdict, reason, cache, L0_FAULT_NONE, matrixL2Row(reason)),
        );
    }

    private currentBranch(workspaceRoot: string): string | null {
        return gitCheckout.branch(workspaceRoot);
    }
}

// git subcommands that are recovery/cleanup OR read-only orientation, and so stay allowed on a merged
// branch. Everything NOT here (commit, merge, rebase, push, reset, add, restore, clean, cherry-pick,
// …) is a "keep working" operation and is denied with the redirect. `worktree` covers add/remove/prune
// (branch-creation-guard governs which worktree adds are legal); `branch` covers listing and `-D`
// cleanup (branch-creation-guard governs creation); `pull` is the on-main update, itself gated by
// redirect-how-to-merge-main. Reading git METADATA (log/diff/show) is fine — it is not the stale FILE
// CONTENT that `cat` would surface, which is exactly why `git grep` (reads tracked content) is absent.
