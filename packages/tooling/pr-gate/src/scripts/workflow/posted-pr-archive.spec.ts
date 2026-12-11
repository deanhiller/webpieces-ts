import { describe, it, expect, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { checkoutLayout, specTempDirs } from '@webpieces/tooling-testkit';

import { PrGateFeature } from '../../__tests__/feature-harness';
import { MergeMarker, MergeState } from './merge-state';
import { PostedBranch, PostedPrArchive } from './posted-pr-archive';

/**
 * The last step of `wp-finish-upsert-pr` / `wp-human-post-pr` (issue #1530), resolved from the SHIPPED
 * container. Checkouts are laid out on disk as git lays them out; no git process runs.
 */
let archive: PostedPrArchive;
let mergeState: MergeState;
let primary: string;
let worktree: string;

function write(file: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'x');
}

function archived(...segments: string[]): string {
    return path.join(primary, '.webpieces', 'worktrees', 'wt-a', ...segments);
}

beforeEach(async () => {
    const feature = await PrGateFeature.create();
    archive = feature.container.get(PostedPrArchive);
    mergeState = feature.container.get(MergeState);
    const base = specTempDirs.makeReal('wp-posted-archive-');
    primary = path.join(base, 'primary');
    worktree = path.join(base, 'wt-a');
    checkoutLayout.primaryWithWorktree(primary, worktree, 'dean/feature');
    write(path.join(worktree, '.webpieces', 'pr-review', 'dean-feature', 'summary.json'));
    write(path.join(worktree, '.webpieces', 'logs', 'wp-finish-upsert-pr.log'));
    write(path.join(mergeState.stagedDirFor(worktree, 'dean-feature'), 'merge-1', 'updatemain-hashes.json'));
});

describe('PostedPrArchive — only once a PR went up', () => {
    it('archives NOTHING when no PR was posted (the #1114 rule: the run stays re-runnable)', () => {
        const out = archive.archive(worktree, new PostedBranch('', 'dean/feature', 'dean-feature'), 'wp-finish-upsert-pr');

        expect(out).toBe('');
        expect(fs.existsSync(archived())).toBe(false);
        expect(fs.existsSync(path.join(worktree, '.webpieces', 'logs', 'wp-finish-upsert-pr.log'))).toBe(true);
    });

    it('copies the review, moves logs/ and merge-info/, and says where they went', () => {
        const out = archive.archive(worktree, new PostedBranch('1530', 'dean/feature', 'dean-feature'), 'wp-finish-upsert-pr');

        expect(out).toContain(`archived to ${archived()}`);
        expect(out).toContain('a FullLog path printed above now lives under that directory');
        expect(fs.existsSync(archived('pr-review', 'dean-feature', 'summary.json'))).toBe(true);
        expect(fs.existsSync(archived('logs', 'wp-finish-upsert-pr.log'))).toBe(true);
        expect(fs.existsSync(archived('merge-info', 'staged', 'dean-feature', 'merge-1'))).toBe(true);
        expect(fs.existsSync(path.join(worktree, '.webpieces', 'pr-review', 'dean-feature', 'summary.json'))).toBe(true);
    });

    it('leaves merge-info/ in the tree while a 3-point merge is in flight', () => {
        const run = path.join(mergeState.stagedDirFor(worktree, 'dean-feature'), 'merge-2');
        mergeState.writeMergeMarker(run, new MergeMarker('dean/feature', '', '', '', ['a.ts'], 'f', 'h', 'm', false));

        archive.archive(worktree, new PostedBranch('1530', 'dean/feature', 'dean-feature'), 'wp-finish-upsert-pr');

        expect(fs.existsSync(run)).toBe(true);
        expect(fs.existsSync(archived('merge-info'))).toBe(false);
        expect(fs.existsSync(archived('logs', 'wp-finish-upsert-pr.log'))).toBe(true);
    });

    it('does nothing in the primary clone', () => {
        write(path.join(primary, '.webpieces', 'logs', 'wp-finish-upsert-pr.log'));

        const out = archive.archive(primary, new PostedBranch('1530', 'main-feature', 'dean-feature'), 'wp-finish-upsert-pr');

        expect(out).toBe('');
        expect(fs.existsSync(path.join(primary, '.webpieces', 'logs', 'wp-finish-upsert-pr.log'))).toBe(true);
    });
});
