import * as fs from 'fs';
import * as path from 'path';
import { injectable, bindingScopeValues } from 'inversify';

import { WEBPIECES_TMP_DIR } from './state-path-constants';
import { GitCheckout, gitCheckout } from './git-checkout';

// The ARCHIVE namespace inside the primary clone's `.webpieces/`: `<primary>/.webpieces/worktrees/<name>/`.
// Nothing LIVE writes here. While a linked worktree lives, every byte of its state is in
// `<worktree>/.webpieces` (see `tree()`); this directory only RECEIVES that state — copied and moved by
// `WorktreeStateArchiver` (repo-workflow-core) when `wp-finish-upsert-pr` posts a PR, and moved again by
// the worktree reaper just before `git worktree remove` (issue #1530). The 30-day sweep (`CleanTmp`)
// covers it.
export const WORKTREE_STATE_DIR = 'worktrees';

// The directory NAME every log lives under — `<tree()>/logs/`. Every log webpieces writes is there: the
// L1 binary's logs, the L0 sh shim's log, the rejection DETAIL files, `branch-mutations.log`, and the
// logs a command prints a `FullLog :` path to (the build gate and the stage console logs). One directory
// per tree, one answer to "where are the logs?" (#1393, #1530). In a linked worktree that is
// `<worktree>/.webpieces/logs/` while the tree lives, and `<primary>/.webpieces/worktrees/<name>/logs/`
// once its state was archived.
//
// What sits INSIDE it is ai-hook-rules' business (see its log-streams.ts and LogStream): one directory
// per LAYER, and inside that one file per WRITER, named <sessionId>-<agentId|coordinator>-<hook>.log —
// because Claude Code runs all matching PreToolUse hooks IN PARALLEL and subagents/windows share a tree,
// so writers must never share a file.
export const LOGS_STATE_DIR = 'logs';

// git prints the shared git dir as `<primary>/.git` for a conventional clone. Anything else (a bare
// repo, `--separate-git-dir`) is a layout we decline to derive a working tree from.
const GIT_DIR_NAME = '.git';

/**
 * Data-only carrier for the two paths git is asked for. Per CLAUDE.md: classes for data.
 *
 * `gitDir` is the PER-WORKTREE git dir (`<primary>/.git/worktrees/<name>` in a linked worktree,
 * `<primary>/.git` in the primary clone). `commonDir` is the SHARED one — always `<primary>/.git`.
 * They differ if and only if this is a linked worktree; that is git's own canonical test.
 */
export class GitDirs {
    readonly gitDir: string;
    readonly commonDir: string;

    constructor(gitDir: string, commonDir: string) {
        this.gitDir = gitDir;
        this.commonDir = commonDir;
    }

    get isLinkedWorktree(): boolean {
        return path.resolve(this.gitDir) !== path.resolve(this.commonDir);
    }
}

/**
 * WHERE a piece of `.webpieces/` state belongs — the ONE resolver every reader and writer must go
 * through, with TWO named methods because there are exactly two answers and a call site must DECLARE
 * which one it means.
 *
 *   dotWebpieces.shared(dir)   → <primary>/.webpieces    (repo-wide facts)
 *   dotWebpieces.tree(dir)     → <worktree>/.webpieces   (this tree's own state, everything else)
 *                              → <primary>/.webpieces    (…in the primary clone)
 *
 * ─── The rule (issue #1530) ────────────────────────────────────────────────────────────────────────
 * While a tree is alive, everything about it is IN the tree. The main agent writes
 * `<primary>/.webpieces`; a subagent or a worktree writes `<worktree>/.webpieces`. One directory per tree,
 * one answer to "where is that worktree's state?". When the tree's work reaches a PR, and again when the
 * tree is reaped, `WorktreeStateArchiver` (repo-workflow-core) carries that state into
 * `<primary>/.webpieces/worktrees/<name>/` (WORKTREE_STATE_DIR), where it outlives the directory.
 *
 * It used to be THREE scopes. A `local()` put tooling-written state (guard logs, review stamps,
 * `merge-info/`, `branch-mutations.log`) under `<primary>/.webpieces/worktrees/<name>/` while the tree was
 * alive, and an `aiFacing()` put what an AGENT writes or reads (`pr-review/`, the printed `FullLog :`
 * logs) in `<worktree>/.webpieces`. So one worktree's state was in two directories while it lived, a
 * `StateDirMigrator` drained one into the other on every process, and on reap the `aiFacing()` half —
 * summary.json, every verdict, every build log — died with the directory.
 *
 * ─── Why the worktree's OWN root, for everything ───────────────────────────────────────────────────
 * A worktree-isolated agent may write ONLY inside its own worktree — its harness refuses any Write/Edit
 * whose path is under the shared checkout — and an agent in auto mode, a sandbox, or Codex's
 * workspace-write may be refused a READ outside it as well (#1393: three Bugfixer runs died reading a
 * `FullLog :` path under the primary). Every state file an agent is told to write or read must therefore
 * be in the tree, and once those are, nothing is gained by keeping the tooling's half elsewhere.
 *
 * ─── The repo-wide scope ───────────────────────────────────────────────────────────────────────────
 * `.webpieces/` is gitignored, and it was once anchored at the directory holding webpieces.config.json —
 * which in a linked worktree is the WORKTREE. So a repo with seven worktrees had SEVEN independent copies
 * of files that describe the WHOLE REPO. `merged-branches.json` holds verdicts for every branch AND every
 * worktree in the repo; N copies is N divergent truths, and the guards read them as fact. Observed in the
 * field: branch-creation-guard asserted "8 parked local branches" while `git branch --list` showed ONE.
 * shared():
 *   • merged-branches.json — verdicts for every branch and worktree in the repo. Atomically written.
 *   • main-sync-status.json AND main-sync.lock.json — there is one `main` and one `.git`, so there is
 *     one refresher. A lock inside a per-worktree directory locks nothing.
 * tree():
 *   • everything else: logs/, pr-review/<branch>/, merge-info/, instruct-ai/, review-stamps/, scratch.
 *
 * ─── Why explicit methods and not a symlink ────────────────────────────────────────────────────────
 * A symlink would have left every call site untouched, which is seductive and wrong. Nothing hooks
 * `git worktree add`, so the link needs LAZY creation that also has to handle "link already exists",
 * "link points somewhere else", and "a real directory is already there" — invisible filesystem magic
 * with a Windows failure mode. Worse, the safe way to write a shared file under concurrency is
 * temp-file-then-`rename()`, and `rename(2)` acts on the PATH, not the link: it REPLACES a symlink with
 * a real file. An explicit call is greppable, testable, and forces each site to say which scope it means.
 *
 * ─── The boundary that must not be blurred ─────────────────────────────────────────────────────────
 * ONLY the gitignored `.webpieces/` STATE is resolved here. `webpieces.config.json` is TRACKED IN GIT and
 * is therefore part of the BRANCH: a branch may legitimately change its own rules and that must keep
 * working. Config resolution is untouched — still per-worktree, via findConfigFile /
 * RepoRootFinder.resolveRepoRoot. Nothing in this class reads or moves config.
 *
 * ─── Why the git dir / common git dir, and not one of the existing services ────────────────────────
 * They are git's own notion of "which checkout", from any subdirectory. They come from `GitCheckout`
 * (git-checkout.ts), the ONE process-wide resolver, which reads them from the filesystem the way git's
 * discovery does — `.git` dir, or `.git` file + `commondir` — with NO git process, because this runs on
 * every guard-hook invocation (#1355); this class only turns its answers into paths.
 *   • `WorktreeService` answers "what worktrees exist and what do they hold" — a repo-wide ENUMERATION
 *     (`git worktree list --porcelain`) that fails SOFT to `[]`, which here would read as "there is no
 *     primary clone" on exactly the degraded repo where the answer matters most.
 *   • `EffectiveTreeResolver` (#524) answers "which tree does this COMMAND act on" — a policy input to
 *     the bash guards, not a filesystem-path resolver.
 *
 * Fails CLOSED: when git cannot answer, every path here collapses to `<startDir>/.webpieces`. Degrading
 * to merely-suboptimal beats throwing on a hook's blocking path.
 */
@injectable(bindingScopeValues.Singleton)
export class DotWebpieces {
    // Every git answer comes from the ONE process-wide resolver (#1355). This class keeps no git cache of
    // its own: it used to, per INSTANCE, and with a DI singleton beside the module-level `dotWebpieces`
    // that was two caches and twice the `git rev-parse` processes on every hook invocation; now none.
    constructor(private readonly git: GitCheckout = gitCheckout) {}

    /**
     * REPO-WIDE state: `<primary>/.webpieces`. Use ONLY for facts about the repo rather than about one
     * worktree — today that is merged-branches.json and the main-sync status + lock — and for the
     * WORKTREE_STATE_DIR archive. Identical from every worktree, so an atomic `rename()` into it is safe.
     */
    shared(startDir: string): string {
        return path.join(this.primaryRoot(startDir), WEBPIECES_TMP_DIR);
    }

    /** A path beneath the repo-wide state dir. */
    sharedFile(startDir: string, ...segments: string[]): string {
        return path.join(this.shared(startDir), ...segments);
    }

    /**
     * THIS TREE's state: `<worktree>/.webpieces` in a linked worktree, `<primary>/.webpieces` in the
     * primary clone. Fully isolated — two worktrees never write the same path, so nothing here needs a
     * lock — and inside the only directory a worktree-isolated agent may write and read.
     */
    tree(startDir: string): string {
        const toplevel = this.treeRoot(startDir);
        // Fails CLOSED to shared() when git cannot answer, on the same terms as every other path here.
        if (toplevel === null) return this.shared(startDir);
        return path.join(toplevel, WEBPIECES_TMP_DIR);
    }

    /** A path beneath this tree's state dir — `dotWebpieces.treeFile(root, LOGS_STATE_DIR, …)`. */
    treeFile(startDir: string, ...segments: string[]): string {
        return path.join(this.tree(startDir), ...segments);
    }

    /**
     * The two git dirs for `startDir` (GitCheckout's process-wide answer) — null when it is not a git repo / git is
     * unavailable.
     *
     * PUBLIC because TREE IDENTITY is decided from these two strings and nothing else. `commonDir`
     * is the same for every checkout of ONE repo, so `commonDir(a) === commonDir(b)` is "same repo,
     * different placement" — the test that tells a linked worktree (ours, wherever it sits, including
     * inside the repo at `.claude/worktrees/**`) from a nested clone under `repositories/**` (not
     * ours). `gitDirs.isLinkedWorktree` then separates primary from linked. See
     * `EffectiveTreeResolver.classify`, the caller that runs this on the hook's blocking path, which is
     * why it goes through GitCheckout rather than spawning its own `rev-parse`.
     */
    gitDirs(startDir: string): GitDirs | null {
        const facts = this.git.facts(startDir);
        if (facts.gitDir === null || facts.commonDir === null) return null;
        return new GitDirs(facts.gitDir, facts.commonDir);
    }

    /**
     * The WORKING TREE root containing `startDir` (what `git rev-parse --show-toplevel` prints), from GitCheckout, or null
     * when `startDir` is not in a git repo. In a linked worktree this is the WORKTREE's own root, which
     * is exactly what a caller judging "which checkout am I standing in" needs.
     *
     * THE tree-root accessor for state paths. There used to be three byte-identical `spawnSync …
     * --show-toplevel` copies — this one, `RepoRootFinder`'s and `effective-tree.ts`'s; all three now
     * end in `GitCheckout.facts()`, which answers it from the filesystem with the two git dirs (#1355).
     * Do not add a spawn here or anywhere else.
     */
    treeRoot(startDir: string): string | null {
        return this.git.facts(startDir).toplevel;
    }

    /**
     * git's own name for this linked worktree — the basename of `<primary>/.git/worktrees/<name>`, and
     * the key of its archive under `worktrees/`. Empty for the primary clone. git's name rather than the
     * directory's basename, so two worktrees checked out into same-named directories under different
     * parents cannot collide.
     */
    worktreeName(startDir: string): string {
        const dirs = this.gitDirs(startDir);
        if (dirs === null || !dirs.isLinkedWorktree) return '';
        return path.basename(dirs.gitDir);
    }

    /** The primary clone's root, from any worktree. Falls back to git's toplevel-less best guess. */
    primaryRoot(startDir: string): string {
        const dirs = this.gitDirs(startDir);
        if (dirs === null) return startDir;
        if (path.basename(dirs.commonDir) !== GIT_DIR_NAME) return startDir;
        const primary = path.dirname(dirs.commonDir);
        return fs.existsSync(primary) ? primary : startDir;
    }
}

// Process-wide instance for the many non-DI call sites (hooks, detached refreshers, wp-* bins, eslint
// rules). The git answers are GitCheckout's, shared process-wide by every instance; inversify still
// injects the singleton wherever a container is in play.
export const dotWebpieces = new DotWebpieces();
