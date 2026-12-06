import * as fs from 'fs';
import * as path from 'path';

import { GitCheckout } from '@webpieces/tooling-common';
import { toError } from '@webpieces/tooling-common/to-error';

/**
 * Which checkout one file a patch targets really lives in. Data only (CLAUDE.md rule 1).
 *
 * `file` and `worktreeRoot` are symlink-canonical. `worktreeRoot` is null when no checkout owns the
 * file (a `.git` pointer to nowhere). `registeredWorktree` is true ONLY for a linked worktree of the
 * coordinator's own repository that git itself has registered — see WorktreeLocator.isRegistered.
 */
export class TargetCheckout {
    readonly file: string;
    readonly worktreeRoot: string | null;
    readonly registeredWorktree: boolean;

    constructor(file: string, worktreeRoot: string | null, registeredWorktree: boolean) {
        this.file = file;
        this.worktreeRoot = worktreeRoot;
        this.registeredWorktree = registeredWorktree;
    }
}

/**
 * Resolves a patch target to its real git worktree — reading git's own bookkeeping files through
 * `GitCheckout`, never starting a git process (the guard hook runs on every tool call).
 *
 * Exists because a LEXICAL prefix check cannot tell `<root>/src/a.ts` (the coordinator's own checkout)
 * from `<root>/.claude/worktrees/x/src/a.ts` (a separate registered worktree nested under it), and the
 * shared-tree guard told both the same — wrong — story (issue #1521).
 */
export class WorktreeLocator {
    constructor(private readonly checkout: GitCheckout) {}

    /**
     * `filePath` with symlinks resolved. A file a patch is about to CREATE does not exist yet, so the
     * deepest EXISTING ancestor is resolved and the rest is appended as written.
     */
    canonical(filePath: string): string {
        const absolute = path.resolve(filePath);
        let existing = absolute;
        while (this.realpath(existing) === null) {
            const parent = path.dirname(existing);
            if (parent === existing) return absolute;
            existing = parent;
        }
        const real = this.realpath(existing) ?? existing;
        return path.join(real, path.relative(existing, absolute));
    }

    /** The coordinator's checkout root, canonical (its git toplevel when it has one). */
    coordinatorRoot(root: string): string {
        const top = this.checkout.facts(this.canonical(root)).toplevel;
        return top ?? this.canonical(root);
    }

    /**
     * The PRIMARY clone's root — where the `.claude/worktrees/<name>` convention lives, even when the
     * coordinator itself runs in a linked worktree. Falls back to the coordinator root.
     */
    primaryRoot(root: string): string {
        const commonDir = this.checkout.facts(this.canonical(root)).commonDir;
        if (commonDir !== null && path.basename(commonDir) === '.git') return path.dirname(commonDir);
        return this.coordinatorRoot(root);
    }

    /** Which checkout `filePath` lives in, judged against the coordinator at `root`. */
    locate(filePath: string, root: string): TargetCheckout {
        const file = this.canonical(filePath);
        const facts = this.checkout.facts(this.existingDir(file));
        const registered = this.isRegistered(facts.toplevel, facts.gitDir, facts.commonDir, root);
        return new TargetCheckout(file, facts.toplevel, registered);
    }

    /**
     * A linked worktree git REGISTERED for the coordinator's repository — what `git worktree list`
     * reads, checked from both ends:
     *   • the worktree's `.git` FILE points at `<common>/worktrees/<name>`, under the SAME common dir as
     *     the coordinator (so it is this repository, not a foreign clone);
     *   • that record's `gitdir` file points back at this worktree's `.git`.
     * A directory that merely LOOKS like a worktree (`.claude/worktrees/x` with no record, or a `.git`
     * file pointing at a record that names somebody else) fails one end and grants nothing.
     */
    private isRegistered(toplevel: string | null, gitDir: string | null, commonDir: string | null, root: string): boolean {
        if (toplevel === null || gitDir === null || commonDir === null) return false;
        if (gitDir === commonDir) return false;
        const coordinatorCommon = this.checkout.facts(this.canonical(root)).commonDir;
        if (coordinatorCommon === null || coordinatorCommon !== commonDir) return false;
        if (path.dirname(gitDir) !== path.join(commonDir, 'worktrees')) return false;
        const backPointer = this.readLine(path.join(gitDir, 'gitdir'));
        if (backPointer === null || backPointer === '') return false;
        return this.canonical(path.resolve(gitDir, backPointer)) === this.canonical(path.join(toplevel, '.git'));
    }

    // The deepest existing DIRECTORY at or above `file` — where git's discovery walk starts.
    private existingDir(file: string): string {
        let dir = path.dirname(file);
        while (!this.isDirectory(dir)) {
            const parent = path.dirname(dir);
            if (parent === dir) return dir;
            dir = parent;
        }
        return dir;
    }

    private isDirectory(dir: string): boolean {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            return fs.statSync(dir).isDirectory();
        } catch (err: unknown) { // webpieces-disable catch-must-propagate -- a missing directory is the ordinary "look one level up" answer of the walk
            const error = toError(err);
            void error;
            return false;
        }
    }

    private realpath(p: string): string | null {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            return fs.realpathSync(p);
        } catch (err: unknown) { // webpieces-disable catch-must-propagate -- a path that does not exist yet is resolved through its deepest existing ancestor
            const error = toError(err);
            void error;
            return null;
        }
    }

    private readLine(file: string): string | null {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            return fs.readFileSync(file, 'utf8').split('\n')[0].trim();
        } catch (err: unknown) { // webpieces-disable catch-must-propagate -- a missing `gitdir` record means "not registered", which is the answer
            const error = toError(err);
            void error;
            return null;
        }
    }
}
