import * as path from 'path';
import { GitResultDto } from '@webpieces/tooling-common';
import { ProcessCallDto } from '@webpieces/tooling-testkit';

/**
 * A clone of a repository with NO git (#1381), for `wp-land-pr`'s feature tests: its refs and which tree
 * holds which branch live in memory, and the mocked git edge answers the bookkeeping half's commands
 * (`worktree list --porcelain`, `tag`, `rev-parse`, `branch --show-current`) from it exactly as git would.
 */

/** One working tree of a clone: where it is, and what it has checked out. Data only. */
export class TreeState {
    // lockReason: what `git worktree lock --reason` recorded ('' = not locked) — the harness writes one.
    constructor(readonly path: string, public branch: string, public lockReason: string = '') {}
}

/**
 * One clone of "acme/widgets" as git knows it: ONE set of refs (branch tips, tags) shared by the primary
 * tree and every linked worktree, and which branch each tree has checked out.
 */
export class ScriptedClone {
    readonly branches = new Map<string, string>();
    readonly tags = new Map<string, string>();
    readonly trees: TreeState[] = [];

    // `branch`: what the primary tree has checked out when the clone is made.
    constructor(readonly primary: string, branch: string) {
        this.trees.push(new TreeState(primary, branch));
    }

    /** Does `cwd` lie in one of this clone's trees? The innermost (longest) tree wins. */
    treeAt(cwd: string): TreeState | undefined {
        return this.trees
            .filter((tree: TreeState): boolean => cwd === tree.path || cwd.startsWith(`${tree.path}${path.sep}`))
            .sort((a: TreeState, b: TreeState): number => b.path.length - a.path.length)[0];
    }

    answer(call: ProcessCallDto, tree: TreeState): GitResultDto {
        const args = call.args;
        const line = args.join(' ');
        if (line === 'branch --show-current') return this.ok(tree.branch);
        if (line === 'worktree list --porcelain') return new GitResultDto(0, this.porcelain(), '');
        if (args[0] === 'tag' && args.length === 3) {
            if (this.tags.has(args[1])) return new GitResultDto(128, '', `fatal: tag '${args[1]}' already exists`);
            this.tags.set(args[1], args[2]);
            return new GitResultDto(0, '', '');
        }
        if (args[0] === 'rev-parse' && args[1] === '--verify') {
            return new GitResultDto(this.tags.has(args[3].replace('refs/tags/', '')) ? 0 : 1, '', '');
        }
        if (args[0] === 'rev-parse' && args[1].startsWith('refs/tags/')) {
            const sha = this.tags.get(args[1].replace('refs/tags/', '').replace('^{commit}', ''));
            return sha === undefined ? this.unknown(args[1]) : this.ok(sha);
        }
        if (args[0] === 'rev-parse' && args.length === 2) {
            const sha = this.branches.get(args[1]);
            // No remote has ever been fetched, so `origin/main` is unknown — exactly as in a fresh clone.
            return sha === undefined ? this.unknown(args[1]) : this.ok(sha);
        }
        return new GitResultDto(1, '', `unscripted git ${line}`);
    }

    /** The archive tags in this clone — what `git tag --list 'archive/*'` would print. */
    archiveTags(): string {
        return [...this.tags.keys()].filter((tag: string): boolean => tag.startsWith('archive/')).join('\n');
    }

    private porcelain(): string {
        return this.trees.map((tree: TreeState): string =>
            `worktree ${tree.path}\nHEAD ${this.branches.get(tree.branch) ?? ''}\nbranch refs/heads/${tree.branch}\n`
            + (tree.lockReason !== '' ? `locked ${tree.lockReason}\n` : '')).join('\n');
    }

    private ok(stdout: string): GitResultDto {
        return new GitResultDto(0, `${stdout}\n`, '');
    }

    private unknown(ref: string): GitResultDto {
        return new GitResultDto(128, `${ref}\n`, `fatal: ambiguous argument '${ref}': unknown revision or path not in the working tree.`);
    }
}
