import { atRoot } from '@webpieces/rules-config';
import { injectable, bindingScopeValues } from 'inversify';

const SEP = '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n';

/**
 * Data-only (per CLAUDE.md, classes for data). The live Claude Code agent whose own worktree just
 * landed, and the harness evidence that says it is still running in there.
 */
export class LiveTreeOwner {
    /** The harness's own name for the agent, from the worktree's lock reason (e.g. `agent-a017f6be…`). */
    readonly agent: string;
    /** What the harness said about it, verbatim from HarnessAgentActivityReader. */
    readonly detail: string;

    constructor(agent: string, detail: string) {
        this.agent = agent;
        this.detail = detail;
    }
}

/**
 * Data-only. Everything the notice names: the PR that landed, the tree that stays, and where cleanup
 * runs from.
 */
export class LandedAgentTreeFacts {
    readonly prNumber: string;
    readonly worktreePath: string;
    readonly branch: string;
    readonly primaryPath: string;
    readonly owner: LiveTreeOwner;

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(prNumber: string, worktreePath: string, branch: string, primaryPath: string, owner: LiveTreeOwner) {
        this.prNumber = prNumber;
        this.worktreePath = worktreePath;
        this.branch = branch;
        this.primaryPath = primaryPath;
        this.owner = owner;
    }
}

/**
 * What `wp-land-pr` prints INSTEAD of a reap when an agent lands its own PR from its own worktree
 * (issue #1563).
 *
 * WHY NO REAP IS ATTEMPTED. The reap child honours the harness veto — a worktree whose agent is
 * mid-tool-call is never removed — and the agent running `wp-land-pr` is, by construction, mid-tool-call.
 * So the reap could only ever be refused, and the refusal used to fall through to the #512 manual notice
 * ("run cleanup from the primary clone"), which an isolated subagent cannot follow: its guards block git
 * outside its own tree, and even from the primary clone its own tree is still vetoed. Observed result:
 * an agent spending its last turns on a cleanup it could never complete, then handing back "Worktree not
 * removed" as if landing had partly failed.
 *
 * WHAT IT SAYS INSTEAD. Landing succeeded; the tree staying is expected; the cleanup belongs to whoever
 * spawned the agent, after it exits — so the one useful act is to put that command in the report. It
 * deliberately says nothing about when to end a turn (`.claude/rules/never-tell-an-ai-to-end-its-turn.md`):
 * the agent may well have more to do (closing a ticket, its report), and that is its call.
 */
@injectable(bindingScopeValues.Singleton)
export class LandedAgentTreeNotice {
    render(facts: LandedAgentTreeFacts): string {
        return '\n' + SEP + `✅ PR #${facts.prNumber} is landed on main.\n` + SEP + '\n'
            + `   ${facts.worktreePath} cannot be removed while you are running in it.\n`
            + '   That is expected, not a failure, so no reap was attempted.\n'
            + `   (The Claude Code harness says ${facts.owner.agent}: ${facts.owner.detail}.)\n\n`
            + '   Landing succeeded. Include this in your report to the main agent, to run after you exit:\n'
            + `     ${atRoot(facts.primaryPath, 'pnpm wp-cleanup')}\n`
            + `   It archives ${facts.branch} as a tag, removes ${facts.worktreePath}, then deletes the branch.\n`
            + '   Running wp-cleanup yourself, from here or from the primary clone, cannot remove this tree\n'
            + '   while you are in it.\n';
    }
}
