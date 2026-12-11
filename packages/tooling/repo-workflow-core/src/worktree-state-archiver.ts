import * as fs from 'fs';
import * as path from 'path';
import { injectable, bindingScopeValues } from 'inversify';

import { DESIGN_REVIEW_DIR, DotWebpieces, dotWebpieces, PR_REVIEW_DIR, WORKTREE_STATE_DIR } from '@webpieces/tooling-common';
import { toError } from '@webpieces/tooling-common/to-error';

// The per-branch review directories, archived alike: the PR's review and its design's (#1529).
const REVIEW_STATE_DIRS: readonly string[] = [PR_REVIEW_DIR, DESIGN_REVIEW_DIR];

import { BranchMutationEvent, BranchMutationLog, MutationVerb } from './branch-mutation-log';

/**
 * Carries a LINKED worktree's `.webpieces` state into the primary clone, where it outlives the tree
 * (issue #1530).
 *
 * While a tree is alive, everything about it is in `<worktree>/.webpieces` (`DotWebpieces.tree()`).
 * That is the only directory a worktree-isolated agent may write and read, and it makes "where is that
 * worktree's state?" a one-sentence answer. But `git worktree remove` deletes it, and with it the
 * evidence an audit (`/audit-webpieces`) needs afterwards: summary.json, every reviewer verdict, the
 * build and stage logs, the guard-decision logs. So state is carried into
 * `<primary>/.webpieces/worktrees/<worktreeName>/` at two moments, and ONLY for a tree whose work reached
 * a PR (Dean, 2026-12-09: a tree the harness auto-deletes because it changed nothing is meant to lose
 * its state).
 *
 * 1. `archiveAfterPublish` — the LAST step of `wp-finish-upsert-pr` / `wp-human-post-pr`, only when a
 *    PR went up:
 *      • COPY `pr-review/<branch>/` minus `diff/` and `instructions/` (stage ② regenerates both from git,
 *        and they are most of the bytes — what is left is ~50–250 KB). COPY and not move, because the
 *        worktree KEEPS its copy: a same-PR update re-runs ①②③ and reuses its green verdicts (#1114),
 *        so there is no restore step.
 *      • MOVE (`rename()`) the named big, finished directories — `logs/` and `merge-info/`, the latter
 *        only when no 3-point merge is in flight (the caller decides; in-flight merge state stays where
 *        the merge reads it). `merge-info/` has been measured at 250–520 MB, which is why it is a
 *        rename and never a copy. New writes afterwards simply start a fresh directory in the tree.
 * 2. `archiveLeftovers` — just before `git worktree remove`, the reaper MOVES whatever is still in
 *    `<worktree>/.webpieces`: logs written after the PR was posted, and trees that never reached finish.
 *    The tree's `pr-review/` is laid OVER the finish-time copy, so the archive ends with one complete
 *    review directory, `diff/` and `instructions/` included — what `wp-recover-review --from` needs.
 *
 * THE OCCUPANT RULE. Worktree names are unique while they live but may be reused later, so the archive
 * dir may already hold an earlier tree's state. A `worktree-archive.json` record names the branch that
 * wrote it:
 *   • a DIFFERENT branch → the occupant is renamed aside to `<name>.bak-<iso>` and never merged into;
 *   • the SAME branch (a second finish, or the reap after a finish) → review files are overwritten in
 *     place, and a moved directory that would collide lands beside it as `<dir>-<iso>/`;
 *   • no record at all → adopted as this tree's own (an older release wrote the tooling's half of a
 *     live tree's state there, under that same unique-while-alive name).
 *
 * `rename()` is instant on one filesystem — harness worktrees sit at `<primary>/.claude/worktrees/*`. A
 * sibling worktree on another volume gets `EXDEV`, and falls back to copy-then-delete.
 *
 * NEVER THROWS. It runs after a PR is already posted, or on the way to removing a tree that is already
 * dead; failing either command over an archive would misreport real work as a failure. A problem is
 * returned on the report and rendered by the caller. Every archive is audited to the primary clone's
 * `branch-mutations.log` with a `recover=` line.
 */

/** The record that says which branch a `worktrees/<name>/` archive belongs to. */
export const WORKTREE_ARCHIVE_RECORD = 'worktree-archive.json';

/** The `pr-review/<branch>/` subdirectories stage ② regenerates from git — never worth archiving. */
export const REGENERATED_REVIEW_DIRS: readonly string[] = ['diff', 'instructions'];

/** The contents of WORKTREE_ARCHIVE_RECORD. Data-only. */
export class WorktreeArchiveRecord {
    branch: string;
    worktreePath: string;
    archivedAt: string;

    constructor(branch: string, worktreePath: string, archivedAt: string) {
        this.branch = branch;
        this.worktreePath = worktreePath;
        this.archivedAt = archivedAt;
    }
}

/**
 * What one archive did. Data-only. `archiveDir` is '' when nothing was attempted (the primary clone,
 * or nothing to carry); `error` is '' unless something failed part-way.
 */
export class WorktreeArchiveReport {
    archiveDir: string = '';
    copied: string[] = [];
    moved: string[] = [];
    // The earlier occupant renamed aside, '' when there was none.
    setAside: string = '';
    error: string = '';

    get archivedAnything(): boolean {
        return this.copied.length > 0 || this.moved.length > 0;
    }
}

/** The finish-time request. Data-only. */
export class PublishedTreeArchive {
    treeRoot: string;
    branch: string;
    // The `pr-review/<reviewDirName>/` directory to copy — the branch's feature name.
    reviewDirName: string;
    // Top-level `.webpieces` entries to MOVE (e.g. `logs`, and `merge-info` when no merge is in flight).
    moveDirs: string[];
    verb: MutationVerb;

    constructor(treeRoot: string, branch: string, reviewDirName: string, moveDirs: string[], verb: MutationVerb) {
        this.treeRoot = treeRoot;
        this.branch = branch;
        this.reviewDirName = reviewDirName;
        this.moveDirs = moveDirs;
        this.verb = verb;
    }
}

// Internal: where one archive goes, and the stamp collisions are suffixed with. Data-only.
class ArchiveTarget {
    constructor(
        readonly primaryRoot: string,
        readonly sourceDir: string,
        readonly archiveDir: string,
        readonly stamp: string,
    ) {}
}

@injectable(bindingScopeValues.Singleton)
export class WorktreeStateArchiver {
    constructor(
        private readonly dotDir: DotWebpieces = dotWebpieces,
        private readonly mutationLog: BranchMutationLog = new BranchMutationLog(),
    ) {}

    /** The archive directory for the linked worktree containing `startDir`, '' in the primary clone. */
    archiveDirFor(startDir: string): string {
        const name = this.dotDir.worktreeName(startDir);
        if (name === '') return '';
        return this.dotDir.sharedFile(startDir, WORKTREE_STATE_DIR, name);
    }

    /**
     * Every archived `pr-review/<reviewDirName>/` in this repo, NEWEST first — set-aside occupants
     * included. What `wp-land-pr` falls back to when the tree that wrote summary.json is gone.
     */
    archivedReviewDirs(startDir: string, reviewDirName: string): string[] {
        const root = this.dotDir.sharedFile(startDir, WORKTREE_STATE_DIR);
        if (!fs.existsSync(root)) return [];
        const found: string[] = [];
        for (const entry of fs.readdirSync(root)) {
            const dir = path.join(root, entry, PR_REVIEW_DIR, reviewDirName);
            if (fs.existsSync(dir)) found.push(dir);
        }
        return found.sort((a: string, b: string): number => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    }

    /** The end of a PR flow, after the PR is posted: COPY the review files, MOVE `request.moveDirs`. */
    archiveAfterPublish(request: PublishedTreeArchive): WorktreeArchiveReport {
        const report = new WorktreeArchiveReport();
        const target = this.targetFor(request.treeRoot);
        if (target === null) return report;
        report.archiveDir = target.archiveDir;
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            this.prepare(target, request.branch, request.treeRoot, report);
            for (const dir of REVIEW_STATE_DIRS) this.copyReview(target, dir, request.reviewDirName, report);
            for (const name of request.moveDirs) this.moveEntry(target, name, report);
        // webpieces-disable catch-must-propagate -- the PR is already posted; an archive failure is reported on the result, never thrown over a published PR
        } catch (err: unknown) {
            const error = toError(err);
            report.error = error.message;
        }
        this.audit(target, request.verb, request.branch, report);
        return report;
    }

    /**
     * Just before `git worktree remove`: MOVE everything still in `<worktree>/.webpieces` into the
     * archive, so the directory removal takes nothing with it.
     */
    archiveLeftovers(worktreePath: string, branch: string, verb: MutationVerb): WorktreeArchiveReport {
        const report = new WorktreeArchiveReport();
        const target = this.targetFor(worktreePath);
        if (target === null || !fs.existsSync(target.sourceDir)) return report;
        const entries = fs.readdirSync(target.sourceDir);
        if (entries.length === 0) return report;
        report.archiveDir = target.archiveDir;
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            this.prepare(target, branch, worktreePath, report);
            for (const name of entries) {
                if (REVIEW_STATE_DIRS.includes(name)) this.mergeReview(target, name, report);
                else this.moveEntry(target, name, report);
            }
            fs.rmdirSync(target.sourceDir);
        // webpieces-disable catch-must-propagate -- the tree is dead and about to be removed; a failed archive is reported on the result and must not stop the reap
        } catch (err: unknown) {
            const error = toError(err);
            report.error = error.message;
        }
        this.audit(target, verb, branch, report);
        return report;
    }

    // null in the primary clone (its `.webpieces` already IS the main one) and when git cannot place it.
    private targetFor(startDir: string): ArchiveTarget | null {
        const archiveDir = this.archiveDirFor(startDir);
        if (archiveDir === '') return null;
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        return new ArchiveTarget(this.dotDir.primaryRoot(startDir), this.dotDir.tree(startDir), archiveDir, stamp);
    }

    // The occupant rule — see the class comment. Leaves a record naming THIS branch either way.
    private prepare(target: ArchiveTarget, branch: string, treeRoot: string, report: WorktreeArchiveReport): void {
        const occupant = this.readRecord(target.archiveDir);
        if (occupant !== null && occupant.branch !== branch) {
            const aside = `${target.archiveDir}.bak-${target.stamp}`;
            this.move(target.archiveDir, aside);
            report.setAside = aside;
        }
        fs.mkdirSync(target.archiveDir, { recursive: true });
        const record = new WorktreeArchiveRecord(branch, path.resolve(treeRoot), new Date().toISOString());
        fs.writeFileSync(path.join(target.archiveDir, WORKTREE_ARCHIVE_RECORD), JSON.stringify(record, null, 2) + '\n');
    }

    private readRecord(archiveDir: string): WorktreeArchiveRecord | null {
        const file = path.join(archiveDir, WORKTREE_ARCHIVE_RECORD);
        if (!fs.existsSync(file)) return null;
        // webpieces-disable no-any-unknown -- the record is opaque JSON until each field is narrowed below
        const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
        const branch = typeof raw['branch'] === 'string' ? raw['branch'] : '';
        const worktreePath = typeof raw['worktreePath'] === 'string' ? raw['worktreePath'] : '';
        const archivedAt = typeof raw['archivedAt'] === 'string' ? raw['archivedAt'] : '';
        return new WorktreeArchiveRecord(branch, worktreePath, archivedAt);
    }

    // COPY `<stateDir>/<name>/` (pr-review or design-review) minus the regenerated subdirectories, in place.
    // eslint-disable-next-line @typescript-eslint/max-params
    private copyReview(target: ArchiveTarget, stateDir: string, reviewDirName: string, report: WorktreeArchiveReport): void {
        const source = path.join(target.sourceDir, stateDir, reviewDirName);
        if (!fs.existsSync(source)) return;
        const destination = path.join(target.archiveDir, stateDir, reviewDirName);
        fs.mkdirSync(destination, { recursive: true });
        fs.cpSync(source, destination, {
            recursive: true,
            force: true,
            filter: (from: string): boolean => {
                const top = path.relative(source, from).split(path.sep)[0];
                return !REGENERATED_REVIEW_DIRS.includes(top);
            },
        });
        report.copied.push(path.join(stateDir, reviewDirName));
    }

    // MOVE one top-level entry; a collision lands beside the occupant as `<name>-<iso>`, never over it.
    private moveEntry(target: ArchiveTarget, name: string, report: WorktreeArchiveReport): void {
        const source = path.join(target.sourceDir, name);
        if (!fs.existsSync(source)) return;
        const plain = path.join(target.archiveDir, name);
        const destination = fs.existsSync(plain) ? `${plain}-${target.stamp}` : plain;
        this.move(source, destination);
        report.moved.push(path.relative(target.archiveDir, destination));
    }

    /**
     * At reap, the tree's `pr-review/` is a SUPERSET of the finish-time copy (same branch — a different
     * one was set aside in `prepare`) and newer: it still holds `diff/` and `instructions/`, which
     * `wp-recover-review --from` requires. So it is laid OVER the archived copy rather than beside it,
     * leaving one complete `pr-review/<branch>/` a recovery or an audit can point at.
     */
    private mergeReview(target: ArchiveTarget, stateDir: string, report: WorktreeArchiveReport): void {
        const source = path.join(target.sourceDir, stateDir);
        const destination = path.join(target.archiveDir, stateDir);
        if (!fs.existsSync(destination)) {
            this.moveEntry(target, stateDir, report);
            return;
        }
        fs.cpSync(source, destination, { recursive: true, force: true });
        fs.rmSync(source, { recursive: true, force: true });
        report.moved.push(stateDir);
    }

    // rename(), or copy-then-delete when the two paths are on different filesystems.
    private move(source: string, destination: string): void {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            fs.renameSync(source, destination);
        } catch (err: unknown) {
            const error = toError(err);
            if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
            fs.cpSync(source, destination, { recursive: true, force: true });
            fs.rmSync(source, { recursive: true, force: true });
        }
    }

    // One ARCHIVE_STATE line in the PRIMARY clone's branch-mutations.log, which no archive ever moves.
    private audit(target: ArchiveTarget, verb: MutationVerb, branch: string, report: WorktreeArchiveReport): void {
        if (!report.archivedAnything && report.error === '') return;
        const event = new BranchMutationEvent(verb, 'ARCHIVE_STATE');
        event.fromBranch = branch;
        event.stateSourceDir = target.sourceDir;
        event.stateArchiveDir = target.archiveDir;
        const parts = [
            report.copied.length > 0 ? `copied ${report.copied.join(',')}` : '',
            report.moved.length > 0 ? `moved ${report.moved.join(',')}` : '',
            report.setAside !== '' ? `set aside ${report.setAside}` : '',
            report.error !== '' ? `FAILED (${report.error})` : '',
        ];
        event.outcome = parts.filter((part: string): boolean => part !== '').join('; ');
        this.mutationLog.logBranchMutation(target.primaryRoot, event);
    }
}
