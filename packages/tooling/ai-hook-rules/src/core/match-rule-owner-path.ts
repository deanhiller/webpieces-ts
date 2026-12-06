import * as path from 'path';

import { AiType, TargetCheckout, WorktreeLocator } from '@webpieces/hook-runtime';

/**
 * The path a match-rule's owner allowlist (`allowedPaths`) is judged against, for a CODEX edit into a
 * registered git worktree of the coordinator's repository (issue #1451).
 *
 * WHY. Codex cannot give a subagent its own worktree at spawn time, so the shared-tree guard sends the
 * worker to a separate registered worktree — often OUTSIDE the coordinator checkout
 * (`/private/tmp/<name>`) — and has it address files by absolute path. The hook still runs with the
 * COORDINATOR's cwd, so the governed-root-relative path of such a file is
 * `../../../../private/tmp/<name>/services/server/x-svr/src/a.ts`, and an owner glob written the way
 * every consumer writes it (`services/server/x-svr/**`) never matches. The same file judged from inside
 * its own checkout — the CLI, or a session rooted there — is `services/server/x-svr/src/a.ts`. This
 * hands the hook that same answer.
 *
 * WHAT IT TRUSTS. Only a worktree WorktreeLocator proves is registered for the coordinator's own
 * repository (`.git` pointer and the registry's back-pointer agree, under the coordinator's common dir).
 * A directory that merely contains a matching name grants nothing: the answer is null and the caller
 * keeps today's coordinator-relative path. Policy itself is still loaded from the coordinator; only the
 * path the owner globs read changes.
 *
 * WHO. Codex only. Every other harness gets null — Claude Code's behaviour (including its nested
 * `.claude/worktrees/<name>` paths) is byte-identical to before this class existed.
 */
export class MatchRuleOwnerPath {
    constructor(private readonly locator: WorktreeLocator) {}

    /**
     * `filePath` relative to its own registered worktree root, or null when today's governed-root path
     * must stand (not Codex, or not a registered worktree of the coordinator's repository).
     */
    resolve(aiType: AiType, filePath: string, coordinatorRoot: string): string | null {
        if (aiType !== 'codex') return null;
        const target: TargetCheckout = this.locator.locate(filePath, coordinatorRoot);
        if (!target.registeredWorktree || target.worktreeRoot === null) return null;
        return path.relative(target.worktreeRoot, target.file);
    }
}
