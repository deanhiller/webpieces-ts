import * as fs from 'fs';
import * as path from 'path';
import { MERGE_EXPLANATION_FILE, CliExitError } from '@webpieces/rules-config';
import { MainSyncStatusService, MutationVerb, BranchMutationEvent, logBranchMutation, WorkRecordReader, WorkRecordService } from '@webpieces/repo-workflow-core';
import { injectable, bindingScopeValues } from 'inversify';
import { BranchNaming } from './branch-naming';
import { CleanTmp } from './cleanTmp';
import { GitExec } from './git-exec';
import { MergeContext } from './merge-start';
import { MergeState } from './merge-state';

const SEP = '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n';

// What finalizing actually did, for the recap. Data-only. `pushed` and `pushDeferred` are distinct on
// purpose: "we chose not to push yet" must not be reported like "there was no remote to push to".
class SyncRecap {
    pushed: boolean;
    pushDeferred: boolean;
    hadConflict: boolean;
    backupKept: boolean;

    constructor(pushed: boolean, pushDeferred: boolean, hadConflict: boolean, backupKept: boolean) {
        this.pushed = pushed;
        this.pushDeferred = pushDeferred;
        this.hadConflict = hadConflict;
        this.backupKept = backupKept;
    }
}

// How a merge should be finalized. Data-only (per CLAUDE.md, classes for data) — bundled rather than
// added as more positional params, which mergeEnd already has enough of.
export class MergeEndOptions {
    // Non-null means the AI resolved a conflict and it must be validated + committed before finalizing.
    // Null means merge-START already committed a clean merge, so finalize only.
    conflictedFiles: string[] | null;

    /**
     * Whether finalizing may push the squashed branch to origin.
     *
     * FALSE for the PR flow (`wp-start-upsert-pr` / `wp-finish-upsert-pr`), which pushes EXACTLY ONCE,
     * from GatedPrPublisher, after summary.json + every BLOCK checklist + the authoritative build gate
     * have passed and the gated PR body is already up. Code must not reach the remote ahead of its
     * review, and an early push here is also what fires `pull_request:synchronize` against a PR body
     * still carrying the previous run's gate token — the flap the whole gate redesign is removing.
     *
     * TRUE for the update-only flow (`wp-start-update` / `wp-finish-update`), which has no later push;
     * finalizing IS the end of that flow, so not pushing would silently strand the rewrite locally.
     */
    pushRemote: boolean;

    constructor(conflictedFiles: string[] | null, pushRemote: boolean) {
        this.conflictedFiles = conflictedFiles;
        this.pushRemote = pushRemote;
    }
}

// merge-END: the second half of the 3-point squash-merge lifecycle, symmetric with merge-START. Given
// the branch context, it (optionally) validates + commits the AI's conflict resolution, then ALWAYS
// finalizes — force-pushes `<branch>Squash` to the stable feature branch and renames it BACK to that
// same feature name (local == remote == PR head), stamps a clean main-sync status, clears the marker,
// and sweeps stale tmp. RunUpdate (clean path / validated resume), wp-finish-update, and
// wp-finish-upsert-pr (conflict resolution) all call THIS, so finalization happens in exactly one place.
@injectable(bindingScopeValues.Singleton)
export class MergeEnd {
    constructor(
        private readonly branchNaming: BranchNaming,
        private readonly cleanTmpService: CleanTmp,
        private readonly gitExec: GitExec,
        private readonly mergeState: MergeState,
        private readonly mainSyncStatus: MainSyncStatusService,
        private readonly workReader: WorkRecordReader,
        private readonly workRecords: WorkRecordService,
    ) {}

    /**
     * Complete a 3-point squash merge. See {@link MergeEndOptions} for what `conflictedFiles` and
     * `pushRemote` mean. Either way the merge ends fully finalized on the feature branch.
     */
    async mergeEnd(
        repoRoot: string, verb: MutationVerb, mergeDir: string, ctx: MergeContext, options: MergeEndOptions,
    ): Promise<void> {
        const conflictedFiles = options.conflictedFiles;
        if (conflictedFiles !== null) {
            process.stdout.write('\n' + SEP + '🔎 Validating Merge Resolution\n' + SEP + '\n');
            await this.validateResolution(repoRoot, verb, mergeDir, conflictedFiles);
            // Stage the AI's resolved conflicts, but NEVER sweep untracked files into the squash commit.
            // Fail on untracked so the AI commits or deletes them explicitly; then `git add -u` stages
            // tracked resolutions only.
            await this.gitExec.assertNoUntracked(repoRoot);
            await this.gitExec.runGitChecked(['add', '-u'], 'Failed to stage resolved files');

            const nothingStaged = (await this.gitExec.tryGit(['diff-index', '--quiet', '--cached', 'HEAD', '--'], process.cwd())).ok;
            if (!nothingStaged) {
                await this.gitExec.runGitChecked(
                    ['commit', '-m', `Squash merge of ${ctx.currentBranch} (conflicts resolved)`],
                    'Failed to commit resolved merge',
                );
            }
            fs.writeFileSync(path.join(mergeDir, 'conflicts-resolved'), '');
            process.stdout.write('\n✅ Merge validated and committed.\n');
        }

        // A marker in THIS run dir means the sync hit conflicts (marker is written only on hand-back).
        // Read it BEFORE clearMergeMarker so finalize knows whether to keep the pre-merge snapshot.
        const hadConflict = this.mergeState.readMergeMarker(mergeDir) !== null;
        await this.finalizeBranch(repoRoot, verb, ctx, hadConflict, options.pushRemote);
        this.mergeState.clearMergeMarker(mergeDir);
        await this.cleanTmpService.cleanTmp();
    }

    // Validate the AI's resolution of the conflicted files. Throws CliExitError with a fix instruction
    // on any failure; returns only when all three checks pass.
    // `verb` is the bin the AI actually ran (wp-finish-update or wp-finish-upsert-pr) — every "re-run"
    // instruction below is rendered from it. It used to be hardcoded to wp-finish-upsert-pr, which told
    // someone in the update-only flow to finish with the PR command: a pairing that does not exist.
    private async validateResolution(repoRoot: string, verb: MutationVerb, mergeDir: string, conflictedFiles: string[]): Promise<void> {
        const reRun = `pnpm ${verb}`;
        // 1. Scoped conflict-marker scan (only the conflicted files — O(conflicts), not O(repo)).
        const scan = this.mergeState.scanConflictMarkers(repoRoot, conflictedFiles);
        if (!scan.clean) {
            throw new CliExitError(1,
                '❌ Unresolved conflict markers (<<<<<<< / ======= / >>>>>>>) remain in:\n' +
                scan.filesWithMarkers.map((file: string): string => `  - ${file}`).join('\n') +
                `\n\nResolve them, then re-run: ${reRun}`,
            );
        }

        // 2. Ensure git itself has no remaining unmerged entries.
        const unmerged = await this.gitExec.gitQuery(['diff', '--name-only', '--diff-filter=U'], process.cwd(), 'Failed to list unmerged files (git diff --diff-filter=U).');
        if (unmerged !== '') {
            throw new CliExitError(1,
                '❌ Git still reports unmerged files:\n' + unmerged +
                '\n\nResolve and `git add` them, then re-run: ' + reRun,
            );
        }
        process.stdout.write('✅ No conflict markers in resolved files.\n');

        // 3. Explanation check — every conflicted file must have a non-empty merge-explanation.md in its
        // per-file context dir, proving the AI deliberately 3-point merged it (and recording how).
        const explanations = this.mergeState.scanMergeExplanations(mergeDir, conflictedFiles);
        if (!explanations.clean) {
            const missing = explanations.filesWithMarkers
                .map((file: string): string => `  - ${file}\n      → ${path.join(this.mergeState.perFileContextDir(mergeDir, file), MERGE_EXPLANATION_FILE)}`)
                .join('\n');
            throw new CliExitError(1,
                `❌ Missing/empty merge explanation (${MERGE_EXPLANATION_FILE}) for:\n` +
                missing +
                '\n\nWrite a few sentences on how you resolved each (which side, what you combined, why),\n' +
                'then re-run: ' + reRun,
            );
        }
        process.stdout.write('✅ Merge explanations present for all resolved files.\n');
    }

    private async localBranchExists(name: string): Promise<boolean> {
        return (await this.gitExec.tryGit(['show-ref', '--verify', '--quiet', `refs/heads/${name}`], process.cwd())).ok;
    }

    // Force-push the squash branch to the stable feature branch (where the single PR lives) — unless the
    // caller owns the push (see MergeEndOptions.pushRemote) — then RENAME the local squash branch back to
    // that SAME feature name. On a CLEAN sync the pre-merge snapshot is disposable, so it's deleted at the
    // very end; a CONFLICT sync — or a sync we did not push — keeps it.
    // eslint-disable-next-line @typescript-eslint/max-params
    private async finalizeBranch(repoRoot: string, verb: MutationVerb, ctx: MergeContext, hadConflict: boolean, pushRemote: boolean): Promise<void> {
        process.stdout.write('\n' + SEP + '🗑️  Finalizing\n' + SEP + '\n');
        const base = this.branchNaming.baseBranchName(ctx.currentBranch);
        // Also preserve association when resuming a merge created by an older release.
        const ticket = this.workReader.ticketOfBranch(repoRoot, ctx.currentBranch);
        if (ticket !== null) await this.workRecords.tagBranch(repoRoot, ctx.squashBranch, ticket);
        await this.gitExec.runGitChecked(['branch', '-D', ctx.currentBranch], 'Failed to delete old feature branch');

        const pushed = pushRemote ? await this.pushFinalized(ctx, base) : this.explainNoPush();
        await this.gitExec.runGitChecked(['checkout', ctx.squashBranch], 'Failed to checkout squash branch');
        // Free the rename target: `base` is normally the branch we just deleted, but a backward-compat
        // sync from a leftover `…wpN` can leave a separate stale `base` lingering — drop it too.
        if (base !== ctx.currentBranch && await this.localBranchExists(base)) {
            await this.gitExec.runGitChecked(['branch', '-D', base], 'Failed to delete stale base branch');
        }
        await this.gitExec.runGitChecked(['branch', '-m', base], 'Failed to rename squash branch to the feature name');
        const renameEvent = new BranchMutationEvent(verb, 'RENAME');
        renameEvent.fromBranch = ctx.currentBranch;
        renameEvent.toBranch = base;
        logBranchMutation(repoRoot, renameEvent);

        // Branch now contains origin/main — stamp a clean main-sync status so the feature-branch-guard
        // unblocks edits immediately (no wait for the async refresher).
        await this.mainSyncStatus.stampCleanMainSyncStatus(repoRoot);

        // Clean sync → the pre-merge snapshot was never needed; delete it LAST. Conflict sync → keep it.
        // ALSO keep it when we did not push: the squash rewrite then exists ONLY in this working copy, so
        // deleting the snapshot would leave a history rewrite with no copy anywhere. It is disposable only
        // once origin has the result, and in the PR flow that does not happen until wp-finish-upsert-pr.
        const backupKept = hadConflict || !pushed;
        if (!backupKept && await this.localBranchExists(ctx.backupBranch)) {
            await this.gitExec.runGitChecked(['branch', '-D', ctx.backupBranch], 'Failed to delete clean-merge backup');
        }

        const finalizeEvent = new BranchMutationEvent(verb, 'FINALIZE');
        finalizeEvent.fromBranch = ctx.currentBranch;
        finalizeEvent.toBranch = base;
        finalizeEvent.outcome = 'finalized';
        finalizeEvent.artifacts = [backupKept ? `backup=${ctx.backupBranch}` : `backupDeleted=${ctx.backupBranch}`, `remotePR=${base}`];
        logBranchMutation(repoRoot, finalizeEvent);

        this.printSyncRecap(base, ctx.backupBranch, ctx.prNumber, new SyncRecap(pushed, !pushRemote, hadConflict, backupKept));
    }

    // Say WHY nothing was pushed, so an unpushed branch never looks like a failure. Always returns false
    // (nothing was pushed), which also keeps the pre-merge snapshot alive — see the backupKept comment.
    private explainNoPush(): boolean {
        process.stdout.write(
            'Not pushing — the PR flow pushes exactly ONCE, from pnpm wp-finish-upsert-pr, after summary.json\n' +
            'and the build gate pass and the gated PR body is written. Your work stays local until then\n' +
            '(the pre-merge snapshot below is kept as well, so nothing is only in one place).\n',
        );
        return false;
    }

    // Push the finalized squash branch to the stable feature branch. Returns whether a push actually
    // happened — false when there is no remote branch yet (a brand-new branch is local until something
    // creates it, which in the PR flow is `gh pr create` after GatedPrPublisher's push).
    private async pushFinalized(ctx: MergeContext, base: string): Promise<boolean> {
        const remoteExists = (await this.gitExec.tryGit(['ls-remote', '--exit-code', '--heads', 'origin', base], process.cwd())).ok;
        if (!remoteExists) {
            process.stdout.write('No remote branch — local only.\n');
            return false;
        }
        process.stdout.write(ctx.prNumber ? `Updating PR #${ctx.prNumber} (force-with-lease)...\n` : 'Updating remote branch (force-with-lease)...\n');
        await this.gitExec.runGitChecked(['push', '-u', '--force-with-lease', 'origin', `${ctx.squashBranch}:${base}`], 'Failed to push to origin');
        return true;
    }

    // Where the branch ended up, in the recap's own words. Three distinct outcomes, and "deferred" must
    // never read like the failure the other two could be mistaken for.
    private remoteRecapLine(feature: string, prNumber: string, recap: SyncRecap): string {
        if (recap.pushed) {
            return `landed back on  ${feature}   (== origin/${feature}${prNumber ? ` == PR #${prNumber}` : ''} — names match)`;
        }
        if (recap.pushDeferred) {
            return `landed back on  ${feature}   (local — by design; pnpm wp-finish-upsert-pr does the one push)`;
        }
        return `landed back on  ${feature}   (local only — no remote branch yet)`;
    }

    // The explicit, numbered "here is exactly what I did" recap the AI (and human) reads after a sync.
    private printSyncRecap(feature: string, backupBranch: string, prNumber: string, recap: SyncRecap): void {
        const backupKept = recap.backupKept;
        const remoteLine = this.remoteRecapLine(feature, prNumber, recap);
        const keptReason = recap.hadConflict ? 'this merge had conflicts' : 'not pushed yet — wp-finish-upsert-pr will push';
        const step1 = backupKept
            ? `snapshotted your pre-merge state → ${backupBranch} (kept — ${keptReason})`
            : `snapshotted your pre-merge state → ${backupBranch} (auto-removed — clean merge, no undo needed)`;
        const trailer = backupKept
            ? `   Pre-merge snapshot trail:  git branch --list '${feature}PreMerge*'\n` +
              `   Its conflict context lives in the paired  merge-<n>/  folder under .webpieces/merge-info/\n` +
              `   Prune this run's snapshot when safe:  git branch -D ${backupBranch}\n\n`
            : '\n';
        process.stdout.write(
            '\n' + SEP + '✅ Sync complete — here is exactly what I did\n' + SEP + '\n' +
            `   1. ${step1}\n` +
            `   2. pulled origin/main\n` +
            `   3. squash-merged your work onto main\n` +
            `   4. ${remoteLine}\n\n` +
            trailer,
        );
    }
}
