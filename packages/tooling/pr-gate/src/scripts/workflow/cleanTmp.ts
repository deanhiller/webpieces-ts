import * as fs from 'fs';
import * as path from 'path';
import { AgedTreeSweeper, RETENTION_DAYS, RepoRootFinder, SweepCount, TMP_SCRATCH_RETENTION_DAYS, TmpScratchSweeper } from '@webpieces/rules-config';
import { DotWebpieces, dotWebpieces, WORKTREE_STATE_DIR } from '@webpieces/tooling-common';
import { injectable, bindingScopeValues } from 'inversify';

const SEP = '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n';

/**
 * 30-day garbage collection of this tree's `.webpieces` scratch state.
 *
 * Runs at the end of every merge/PR flow (see merge-end.ts). Any file older than the cutoff is deleted
 * and any directory left empty afterwards is pruned; the root itself is never removed.
 *
 * Everything the tooling still needs is rewritten on each run under a fresh mtime (instruct-ai/ docs,
 * the active logs, the *-status.json state files), and every writer `mkdirSync(..., { recursive: true })`s
 * its target first — so pruning a stale home dir is harmless; the next write recreates it.
 *
 * The roots are THIS tree's state dir — `DotWebpieces.tree()` — and the repo's worktree ARCHIVE,
 * `<primary>/.webpieces/worktrees/` (WORKTREE_STATE_DIR), where `WorktreeStateArchiver` carries a linked
 * worktree's state when its PR goes up and when it is reaped (issue #1530). The archive is swept from
 * EVERY tree, not only from the primary clone, because the flows that run this are mostly run from
 * agent worktrees; sweeping it only from the primary would let it grow for as long as nobody ran a flow
 * there. In the primary clone the archive is already beneath `tree()` and is swept once.
 *
 * It never reaches into ANOTHER live worktree's own `<worktree>/.webpieces` — that tree's state is its
 * own until it is archived. The rest of the repo-wide `shared()` dir is never swept either: its entries
 * belong to every worktree at once.
 * This used to sweep a second, machine-global root (`~/.webpieces/prs/...`, which survived `rm -rf <clone>`
 * and so had no other owner). That store is gone — the gated merge body is the PR's own description now.
 * See `decisions/0005-the-pr-description-is-the-merge-body.md`.
 *
 * ─── That removal came with a claim that was false, and this is the correction ─────────────────────
 * This docblock used to end "and with it the only artifact webpieces ever wrote outside a repo". It was
 * not: every `packages/tooling/**` spec mints its fixture with `fs.mkdtempSync(os.tmpdir(), 'wp-...')`,
 * and so did two runtime paths. Nothing reaped any of them, and because THIS comment asserted there was
 * nothing out there to reap, nobody went looking. Measured on one developer machine: 270,200 abandoned
 * `wp-*` directories in `$TMPDIR`.
 *
 * The fix is ownership at the call site — `SpecTempDirs` for fixtures, `RepoScratchDirs` (which lands
 * under the `.webpieces` scope swept below) for the two runtime paths. `TmpScratchSweeper` is the
 * backstop for the residue an exit handler cannot cover: a SIGKILLed worker, a lost power rail.
 */
@injectable(bindingScopeValues.Singleton)
export class CleanTmp {
    constructor(
        private readonly repoRootFinder: RepoRootFinder,
        private readonly sweeper: AgedTreeSweeper,
        private readonly tmpSweeper: TmpScratchSweeper,
        private readonly dotDir: DotWebpieces = dotWebpieces,
    ) {}

    async cleanTmp(): Promise<void> {
        const repoRoot = this.repoRootFinder.resolveRepoRoot(process.cwd());
        // This tree's own state, plus the worktree archive — never the rest of the repo-wide dir, whose
        // entries (merged-branches.json, the main-sync status and its lock) belong to every worktree at
        // once, and never another live worktree's `.webpieces`.
        const bases = this.sweepBases(repoRoot);
        if (bases.length === 0) return;

        process.stdout.write('\n' + SEP + '🧹 Garbage-Collecting .webpieces\n' + SEP + '\n');
        for (const base of bases) process.stdout.write(`Location: ${base}\n`);
        process.stdout.write(`Retention: ${RETENTION_DAYS} days (older files reaped; empty dirs pruned)\n\n`);

        const cutoffMs = RETENTION_DAYS * 24 * 60 * 60 * 1000;
        const total = new SweepCount();
        for (const base of bases) total.add(this.sweeper.sweep(base, cutoffMs, this.reporter(base)));

        // The `$TMPDIR` backstop. Counted into the same total so one line reports one cleanup, and run
        // last because it is the only part that touches a directory webpieces does not own.
        const tmpCutoffMs = TMP_SCRATCH_RETENTION_DAYS * 24 * 60 * 60 * 1000;
        total.add(this.tmpSweeper.sweep(tmpCutoffMs, (removed: string): void => {
            process.stdout.write(`  🗑️  dir:   ${removed}/\n`);
        }));

        if (total.empty) {
            process.stdout.write(`  ✅ Nothing older than ${RETENTION_DAYS} days; no empty directories\n`);
        } else {
            const fileWord = total.files === 1 ? 'file' : 'files';
            const dirWord = total.dirs === 1 ? 'directory' : 'directories';
            process.stdout.write(`\n  ✅ Reaped ${total.files} old ${fileWord} and pruned ${total.dirs} empty ${dirWord}\n`);
        }

        process.stdout.write('\n' + SEP + '\n');
    }

    /**
     * The roots that exist, with any root that sits INSIDE another dropped. In the primary clone the
     * archive is `<tree()>/worktrees`, so sweeping it on its own as well would double-count and print
     * every removal twice; in a linked worktree the two are disjoint and both are swept.
     */
    private sweepBases(repoRoot: string): string[] {
        const candidates = [this.dotDir.tree(repoRoot), this.dotDir.sharedFile(repoRoot, WORKTREE_STATE_DIR)]
            .filter((base: string): boolean => fs.existsSync(base));
        return candidates.filter((base: string, index: number): boolean =>
            !candidates.some((other: string, otherIndex: number): boolean =>
                otherIndex !== index && (other === base ? otherIndex < index : base.startsWith(other + path.sep))));
    }

    // One line per removal, relative to the root it came from, so the two roots read as one report.
    private reporter(base: string): (removed: string, isDir: boolean) => void {
        return (removed: string, isDir: boolean): void => {
            const label = isDir ? 'dir:  ' : 'file: ';
            process.stdout.write(`  🗑️  ${label} ${path.relative(base, removed)}${isDir ? '/' : ''}\n`);
        };
    }
}
