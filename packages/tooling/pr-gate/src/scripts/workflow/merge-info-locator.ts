import * as fs from 'fs';
import * as path from 'path';
import { WorktreeStateArchiver } from '@webpieces/repo-workflow-core';
import { MERGE_INFO_DIR } from '@webpieces/rules-config';
import { injectable, bindingScopeValues } from 'inversify';

import { MergeState, STAGED_DIR } from './merge-state';

/**
 * WHERE a landed feature's `staged/<feature>/` merge history actually is, so `wp-land-pr` can promote it
 * (issue #1535).
 *
 * Since #1530, `wp-finish-upsert-pr` MOVES a linked worktree's `merge-info/` out of the tree and into
 * `<primary>/.webpieces/worktrees/<name>/merge-info/` the moment the PR is posted — or, when that name is
 * already taken, beside it as `merge-info-<iso>/`. Landing used to look only in the tree, found nothing,
 * and skipped silently, so every worktree PR's sync history stayed under `staged/` forever.
 *
 * Only the AI is sandboxed to its worktree; this tooling may write anywhere. So the answer is, in order:
 *  1. the tree's OWN `merge-info/` — the primary clone, or a worktree whose finish kept merge-info
 *     because a 3-point merge was in flight;
 *  2. the tree's ARCHIVE, `<archive>/merge-info*`, NEWEST copy first. `<archive>` comes from
 *     {@link WorktreeStateArchiver.archiveDirFor} — the very helper that chose where finish moved it, so
 *     the two can never disagree about `<name>`;
 *  3. nothing — `null`, and landing keeps its silent skip.
 */
@injectable(bindingScopeValues.Singleton)
export class MergeInfoLocator {
    constructor(
        private readonly mergeState: MergeState,
        private readonly stateArchiver: WorktreeStateArchiver,
    ) {}

    /** The merge-info ROOT (holding `staged/`) whose `staged/<featureName>/` exists, or null. */
    locate(treeRoot: string, featureName: string): string | null {
        const own = this.mergeState.mergeInfoRoot(treeRoot);
        if (this.holds(own, featureName)) return own;
        for (const root of this.archivedRoots(treeRoot)) {
            if (this.holds(root, featureName)) return root;
        }
        return null;
    }

    /**
     * Every `merge-info*` directory in this tree's archive, NEWEST first. The archiver's collision suffix
     * is an ISO stamp (`merge-info-2026-12-10T08-15-00-000Z`), so name order is time order, and the
     * plain `merge-info` — always the first to land there — sorts before every suffixed one.
     */
    private archivedRoots(treeRoot: string): string[] {
        const archiveDir = this.stateArchiver.archiveDirFor(treeRoot);
        if (archiveDir === '' || !fs.existsSync(archiveDir)) return [];
        return fs.readdirSync(archiveDir)
            .filter((name: string): boolean => name === MERGE_INFO_DIR || name.startsWith(`${MERGE_INFO_DIR}-`))
            .sort()
            .reverse()
            .map((name: string): string => path.join(archiveDir, name));
    }

    private holds(mergeInfoRoot: string, featureName: string): boolean {
        return fs.existsSync(path.join(mergeInfoRoot, STAGED_DIR, featureName));
    }
}
