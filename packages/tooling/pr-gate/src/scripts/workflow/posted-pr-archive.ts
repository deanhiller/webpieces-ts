import { MutationVerb, PublishedTreeArchive, WorktreeArchiveReport, WorktreeStateArchiver } from '@webpieces/repo-workflow-core';
import { MERGE_INFO_DIR } from '@webpieces/rules-config';
import { LOGS_STATE_DIR } from '@webpieces/tooling-common';
import { injectable, bindingScopeValues } from 'inversify';

import { MergeState } from './merge-state';

/** The PR a stage just posted, and the branch it posted from. Data-only. */
export class PostedBranch {
    // '' when no PR went up — then nothing is archived (the #1114 rule: a run that died before publishing
    // must stay re-runnable exactly as it was).
    prNumber: string;
    branch: string;
    featureName: string;

    constructor(prNumber: string, branch: string, featureName: string) {
        this.prNumber = prNumber;
        this.branch = branch;
        this.featureName = featureName;
    }
}

/**
 * The LAST step of `wp-finish-upsert-pr` and `wp-human-post-pr` (issue #1530): once a PR is posted from a
 * linked worktree, carry that worktree's state into `<primary>/.webpieces/worktrees/<name>/` — COPY the
 * review files, MOVE `logs/` and `merge-info/` — so it survives the tree's eventual removal. See
 * WorktreeStateArchiver for the what and the why. In the primary clone it does nothing.
 *
 * `merge-info/` stays in the tree while a 3-point merge is IN FLIGHT (an unvalidated marker under
 * `staged/<feature>/`): that state is what the merge's own next command reads, and it is not
 * regenerable. Every other piece of it is finished history by the time a PR is posted.
 */
@injectable(bindingScopeValues.Singleton)
export class PostedPrArchive {
    constructor(
        private readonly archiver: WorktreeStateArchiver,
        private readonly mergeState: MergeState,
    ) {}

    /** Archive, and return what to print — '' when nothing was archived. Never throws. */
    archive(repoRoot: string, posted: PostedBranch, verb: MutationVerb): string {
        if (posted.prNumber === '') return '';
        const moveDirs = this.mergeInFlight(repoRoot, posted.featureName) ? [LOGS_STATE_DIR] : [LOGS_STATE_DIR, MERGE_INFO_DIR];
        const report = this.archiver.archiveAfterPublish(
            new PublishedTreeArchive(repoRoot, posted.branch, posted.featureName, moveDirs, verb));
        return this.render(report);
    }

    private mergeInFlight(repoRoot: string, featureName: string): boolean {
        const active = this.mergeState.findActiveMergeRunDir(this.mergeState.stagedDirFor(repoRoot, featureName));
        const marker = active === null ? null : this.mergeState.readMergeMarker(active);
        return marker !== null && !marker.validated;
    }

    private render(report: WorktreeArchiveReport): string {
        if (!report.archivedAnything && report.error === '') return '';
        let out = `\n📦 This worktree's .webpieces state was archived to ${report.archiveDir}\n`;
        if (report.copied.length > 0) {
            out += `   copied: ${report.copied.join(', ')} (the worktree keeps its copy for a same-PR update)\n`;
        }
        if (report.moved.length > 0) {
            out += `   moved:  ${report.moved.join(', ')} — a FullLog path printed above now lives under that directory\n`;
        }
        if (report.setAside !== '') out += `   an earlier occupant from another branch was set aside to ${report.setAside}\n`;
        if (report.error !== '') {
            out += `   ⚠️  archiving stopped part-way: ${report.error}\n`
                + '       The PR is posted. Whatever did not move is still in this worktree\'s own .webpieces.\n';
        }
        return out;
    }
}
