import { execSync } from 'child_process';
import { gitCheckout } from '@webpieces/tooling-common';

import { Option, StartWorkConfig, TurnOffRuleCure } from "@webpieces/rules-config";
import { BranchCreationGuardConfig } from "../../configs/rule-configs";
import { BranchIdentity, DeletableBranch, MergedBranchesCache, MergedBranchesService, WorktreeService, readMainSyncStatus } from '@webpieces/repo-workflow-core';

import type { BashContext, Violation } from '@webpieces/hook-runtime';
import { Violation as V } from '@webpieces/hook-runtime';
import { BashRuleBase } from '@webpieces/hook-runtime';
import { FixHint } from '@webpieces/hook-runtime';
import { CapRemedies } from './cap-remedies';
import { BranchStartCure } from './branch-start-cure';
import { toError } from '@webpieces/tooling-common/to-error';

/** Where this rule's hatches live, as a turn-off cure names it (#1318). */
const BRANCH_CREATION_GUARD_ENTRY =
    'the "branch-creation-guard" entry in its owner rule file (the @webpieces/agent-workflow-rules entry of "rulePacks" in ' +
    'webpieces.config.json, conventionally .webpieces-config/rules/agent-workflow-rules.json)';

// Defaults used when the rule has no explicit value in webpieces.config.json.
// branchFormat is a human sentence telling the AI how to name a branch created off main; it is
// intentionally NOT the sub-branch convention (sub-branches are a separate, human-approved path).
const DEFAULT_BRANCH_FORMAT = 'Name it {whoami}/<short-feature-description> — lowercase, no version numbers, no sub/ prefix (e.g. dean/upgrade-webpieces)';

// Hard cap on local feature branches. Enforced at CREATION because that is the one moment cleanup is
// both cheap and obviously worth it — reaping happens over time, never "ASAP".
//
// The branch cap counts PARKED branches only — branches not checked out in any worktree. Worktree-held
// branches are counted by the worktree cap instead. Two budgets, because they are not substitutes: if
// held branches also spent the branch budget, five worktrees would leave room for zero branches and no
// branch could ever be created again.
const DEFAULT_MAX_LOCAL_BRANCHES = 5;
const DEFAULT_MAX_WORKTREES = 5;

// A plausible git ref name. Deliberately NOT `[^\s-]` — that class matches shell metacharacters, so
// `git branch | wc -l` (a read-only LISTING, piped) was parsed as "create a branch named `|`" and
// blocked. Cleanup work necessarily reads and deletes branches, so a listing must never trip this.
const REF_NAME = String.raw`[A-Za-z0-9][A-Za-z0-9_./-]*`;

const BRANCH_PATTERNS: RegExp[] = [
    new RegExp(String.raw`git\s+checkout\s+-[bB]\s+(${REF_NAME})`),
    new RegExp(String.raw`git\s+switch\s+-[cC]\s+(${REF_NAME})`),
    new RegExp(String.raw`git\s+branch\s+(?!-)(${REF_NAME})`),
    // `git worktree add ../dir -b <name> origin/main` — the form docs/git-workflow.md recommends for
    // starting a feature. It creates a branch just as surely as `checkout -b` does, and until this
    // pattern existed it walked straight past the cap, the reserved-suffix check and the sub-branch
    // check. `(?:\S+\s+)*?` absorbs the path and any other flags, so the -b may precede or follow them.
    new RegExp(String.raw`git\s+worktree\s+add\s+(?:\S+\s+)*?-[bB]\s+(${REF_NAME})`),
];

// ANY worktree creation, with or without -b. The no-`-b` forms (`git worktree add ../dir existing`,
// `--detach`) create no branch but DO create a worktree, so they spend the worktree budget and must
// still hit the cap.
const WORKTREE_ADD = /git\s+worktree\s+add\b/;

// `git worktree add <path> <existing-branch>` — the checkout-an-existing-branch form. Captures the
// LAST bare (non-flag) argument, which is the committish; the first bare argument is the path.
// Flags that take a value (`--reason <s>`, `-b <name>`) are excluded by the caller, which only uses
// this on commands with no `-b`/`-B` at all.
const WORKTREE_ADD_EXISTING = new RegExp(String.raw`git\s+worktree\s+add\s+(?:-{1,2}[A-Za-z-]+\s+)*\S+\s+(${REF_NAME})`);

// `git branch <name> <sha>` — RESTORING a branch at an explicit commit, which is exactly the
// `recover=` command wp-cleanup writes to branch-mutations.log for every branch it reaps.
//
// This must be allowed UNCONDITIONALLY, ahead of even the caps. The entire argument for letting the
// tooling delete branches unattended is that any delete is one logged command away from being undone
// — so a guard that blocks that command turns a real guarantee into a decorative one. (It did: the
// generic `git branch <name>` creation pattern matched the restore and refused it, demanding the
// branch be recreated off origin/main, which is precisely the content the restore is meant to bring
// back.) A restore also cannot grow the branch list beyond what already existed.
const RESTORE_AT_SHA = new RegExp(String.raw`git\s+branch\s+${REF_NAME}\s+[0-9a-f]{7,40}(?:\W|$)`);

// A trailing `wp<number>` was the old squash-merge generation marker (base → basewp2 → basewp3).
// The tooling NO LONGER produces it — a sync now lands back on the same feature name — but the suffix
// stays RESERVED so a human branch can't collide with a leftover `…wpN` still floating in a consumer
// repo mid-transition. Block it at creation time and steer the name back to the plain feature form.
const RESERVED_GENERATION_SUFFIX = /wp\d+$/;

// A branch-creation command that explicitly bases off origin/main (e.g. `git checkout -b feat
// origin/main`). This is exactly the fresh-main base the guard wants, and it works from ANY current
// branch or linked worktree — main need not (and in a worktree cannot) be checked out here. Allowed
// unconditionally so the recovery messages can safely tell you to run it from a worktree.
//
// The trailing check is `\W|$`, not `\s|$`: the ALLOW pattern must not be stricter about delimiters
// than the BLOCK pattern above, or a `git checkout -b x origin/main` that ends at a quote or backtick
// is seen as a branch creation but NOT as an origin/main one — recognised, then wrongly blocked.
const ORIGIN_MAIN_BASE = /git\s+(?:checkout\s+-[bB]|switch\s+-[cC])\s+\S+\s+origin\/main(?:\W|$)/;

// The worktree arm of the same allow: `git worktree add ../dir -b <name> origin/main`. Same fresh-main
// base, same reasoning — and in a worktree it is the ONLY workable base, since `git checkout main`
// fatals there. Kept separate from ORIGIN_MAIN_BASE because the argument shape differs (a path sits
// between the subcommand and the flags).
const WORKTREE_ORIGIN_MAIN_BASE = /git\s+worktree\s+add\s+(?:\S+\s+)*origin\/main(?:\W|$)/;

// The branch-creating forms the guard did not look at before #1529, checked ONLY while
// commands.start-work is ON — with it OFF they stay exactly as unguarded as they always were, so turning the
// feature off changes nothing. `git switch --create <x>`, `git checkout --orphan <x>`, and the copy forms
// `git branch -c|-C|--copy [<old>] <new>` (the LAST name is the one created).
const START_WORK_EXTRA_PATTERNS: RegExp[] = [
    new RegExp(String.raw`git\s+switch\s+--create\s+(${REF_NAME})`),
    new RegExp(String.raw`git\s+checkout\s+--orphan\s+(${REF_NAME})`),
    new RegExp(String.raw`git\s+branch\s+(?:-c|-C|--copy)\s+(?:${REF_NAME}\s+)?(${REF_NAME})`),
];

// webpieces-disable no-function-outside-class -- existing stateless module helper moved intact with its callers; ownership extraction preserves its functional API
function extractBranchName(command: string, startWorkOn: boolean): string | null {
    const patterns = startWorkOn ? [...BRANCH_PATTERNS, ...START_WORK_EXTRA_PATTERNS] : BRANCH_PATTERNS;
    for (const pattern of patterns) {
        const m = pattern.exec(command);
        if (m) return m[1];
    }
    return null;
}

// webpieces-disable no-function-outside-class -- existing stateless module helper moved intact with its callers; ownership extraction preserves its functional API
function truncate(s: string): string {
    const MAX = 120;
    return s.length <= MAX ? s : s.slice(0, MAX) + '…';
}

// webpieces-disable no-function-outside-class -- existing stateless module helper moved intact with its callers; ownership extraction preserves its functional API
function checkMainIsUpToDate(ctx: BashContext, requestedName: string): readonly Violation[] {
    // `--no-write-fetch-head` for the same reason as the background refresher (see
    // MainSyncStatusService.fetchOriginMain): this refresh can run while the agent is mid
    // `git fetch`/`git pull`, and two overlapping writers of the unlocked `.git/FETCH_HEAD` can leave
    // a duplicate for-merge line that makes the agent's `git pull` fatal with "multiple branches". We
    // read `origin/main` below, never FETCH_HEAD. On a git too old for the flag, retry the plain form.
    // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
    try {
        execSync('git fetch --no-write-fetch-head origin main --quiet', {
            cwd: ctx.workspaceRoot,
            encoding: 'utf8',
        });
    } catch (err: unknown) {
        const error = toError(err);
        const text = error.message.toLowerCase();
        const tooOld = text.includes('unknown option') || text.includes('unknown switch') || text.includes('unrecognized option');
        if (!tooOld) throw error;
        execSync('git fetch origin main --quiet', { cwd: ctx.workspaceRoot, encoding: 'utf8' });
    }
    const countStr = execSync('git rev-list HEAD..origin/main --count', {
        cwd: ctx.workspaceRoot,
        encoding: 'utf8',
    }).trim();
    const count = parseInt(countStr, 10);
    if (count > 0) {
        return [new V(1, truncate(ctx.command), `Local main is ${count} commit(s) behind origin/main. Run 'git pull origin main' first, then retry creating branch '${requestedName}'.`)];
    }
    return [];
}

export class BranchCreationGuardRule extends BashRuleBase<BranchCreationGuardConfig> {
    /**
     * `startWork` arrives through the `'startWork'` commandHint (workflow-policy-registry.ts) — the
     * `commands.start-work` block, NOT a field of this rule's own policy entry, so the byte-locked rule
     * schema is untouched (#1529). With `maxDesignRounds: 0` every path below is exactly what it was.
     */
    constructor(config: BranchCreationGuardConfig, startWork: StartWorkConfig) {
        super(config, 'branch-creation-guard', 'branch-creation-guard');
        this.cure = new BranchStartCure(startWork);
    }

    // How a new branch is started — raw `checkout -b` when commands.start-work is OFF, wp-start-work when ON.
    private readonly cure: BranchStartCure;

    // Set by check() when the start-work LOCK is what blocked, so fixHint names wp-start-work alone.
    private startWorkLocked = false;

    readonly description = 'Block new-branch and new-worktree creation when main is stale, when branching off a non-main ' + 'branch, or when the branch/worktree count is at its cap (forces cleanup of dead ones).';
    override readonly defaultOptions = {
        branchFormat: DEFAULT_BRANCH_FORMAT,
        maxLocalBranches: DEFAULT_MAX_LOCAL_BRANCHES,
        maxWorktrees: DEFAULT_MAX_WORKTREES,
    };

    private readonly worktrees = new WorktreeService();
    private readonly mergedBranches = new MergedBranchesService(this.worktrees);
    private readonly branchIdentity = new BranchIdentity();

    // Set by check() when (and only when) a cap is what blocked, so fixHint can render the reap
    // instructions instead of the branch-naming ones. Same instance-field handoff pr-merge-guard uses.
    // Two fields, because the two caps reap different things and their hints share no wording.
    private capCache: MergedBranchesCache | null = null;
    private worktreeCapCache: MergedBranchesCache | null = null;

    // True when the blocked command was a `git worktree add`, so the recovery command we hand back is
    // a worktree command and not a `git checkout -b` the user cannot use here.
    private worktreeAdd = false;

    private get branchFormat(): string {
        return this.config.branchFormat ?? DEFAULT_BRANCH_FORMAT;
    }

    // No `??` fallback: `subBranchNaming` is schema-REQUIRED (#1017), so a config that reached here
    // stated it. A default here would be the framework choosing a consumer's branch convention.
    private get subBranchNaming(): string {
        return this.config.subBranchNaming;
    }

    private get maxLocalBranches(): number {
        return this.config.maxLocalBranches ?? DEFAULT_MAX_LOCAL_BRANCHES;
    }

    private get maxWorktrees(): number {
        return this.config.maxWorktrees ?? DEFAULT_MAX_WORKTREES;
    }

    // The recovery command for "base this off fresh main", in the flavour of whatever was blocked.
    // #1318: the escape is the BRANCH hatch for the exact branch, never a repo-wide future epoch.
    private noSubBranchMessage(currentBranch: string, requestedName: string): string {
        return (
            `You are on '${currentBranch}', not main. Create the branch OFF origin/main instead of ` +
            `stacking it on this branch: ${this.freshMainCommand(requestedName)} ` +
            `(works here and inside a worktree). ${this.branchFormat}. ` +
            `If you truly need a sub-branch (requires human approval), turn this rule off for '${currentBranch}' ` +
            `only with "turnOffRuleWhileOnBranch": "${currentBranch}" on ${BRANCH_CREATION_GUARD_ENTRY} — ` +
            `not with a future turnOffRuleUntilEpoch, which turns it off REPO-WIDE.`
        );
    }

    private freshMainCommand(name: string): string {
        return this.worktreeAdd
            ? this.cure.worktree(`git fetch origin main && git worktree add ../${name.replace(/\//g, '-')} -b ${name} origin/main`, '<absolute-dir>', name)
            : this.cure.branch(`git fetch origin main && git checkout -b ${name} origin/main`, name);
    }

    // Mode-aware fix hints. Branches off main follow branchFormat — never the sub-branch
    // convention. The sub-branch affordance only appears under mode 'ON'; 'ON_NO_SUBBRANCHES'
    // hard-blocks it and points instead at the turnOffRuleWhileOnBranch escape hatch (epoch only as a +1 hour last resort).
    get fixHint(): FixHint {
        const remedies = new CapRemedies();
        if (this.worktreeCapCache) return remedies.worktreeCap();
        if (this.capCache) return remedies.branchCap();
        if (this.startWorkLocked) return this.startWorkFixHint();

        const create = this.worktreeAdd
            ? `Create it off fresh main: ${this.cure.worktree('git fetch origin main && git worktree add ../<dir> -b <name> origin/main', '<absolute-dir>', '<name>')}`
            : `Create it off fresh main from anywhere (incl. a worktree): ${this.cure.branch('git fetch origin main && git checkout -b <name> origin/main', '<name>')}`;

        const options = [new Option(create, true), new Option(`Name a branch off main per branch-creation-guard.branchFormat: ${this.branchFormat}`)];
        if (this.config.mode === 'ON_NO_SUBBRANCHES') {
            // #1318: the BRANCH hatch leads; a future epoch is REPO-WIDE, so it is a +1 hour last resort.
            const turnOff = new TurnOffRuleCure();
            options.push(new Option(`Sub-branches (branching off another feature branch) are disabled. To allow one stacked on the branch you are on (requires human approval): ${turnOff.byBranchText(BRANCH_CREATION_GUARD_ENTRY)}`));
            options.push(new Option(`(requires human approval) ${turnOff.byEpochText(BRANCH_CREATION_GUARD_ENTRY)}`));
        } else {
            options.push(new Option(`If you truly need a stacked sub-branch (requires human approval), name it per branch-creation-guard.subBranchNaming: ${this.subBranchNaming}`));
        }
        return new FixHint('Cannot create this branch (main is stale, or branching off a non-main branch).', 'Create your branch from an up-to-date main. Pick one:', options);
    }

    /**
     * Strip the parts of a shell command that are DATA rather than executable commands, so the guard
     * stops reading prose as instructions.
     *
     * This guard regex-scans the raw command string and has no notion of quoting, so
     * `git commit -m "... git checkout -b foo ..."` — or any heredoc commit message that mentions a
     * branch command — was parsed as an actual branch creation and blocked. That bit three separate
     * times while building the branch cap, including on the cap's own commit. It matters far more now
     * that the cap check runs BEFORE the origin/main allow: at the cap, a merely-MENTIONED branch
     * command would block your commit.
     *
     * A quoted span whose content has no whitespace is kept verbatim (it is a single token — the name
     * in `git checkout -b "dean/foo"`), so quoting a branch name cannot smuggle a creation past the
     * guard. Anything with whitespace inside quotes is prose, and collapses to a space.
     */
    check(ctx: BashContext): readonly Violation[] {
        this.capCache = this.worktreeCapCache = null;
        this.startWorkLocked = false;
        // Match against the command with heredoc bodies and prose-in-quotes removed (BashContext
        // computes it for every guard now — this rule's private copy was the original).
        const command = ctx.commandCode;
        const requestedName = extractBranchName(command, this.cure.enabled);
        this.worktreeAdd = WORKTREE_ADD.test(command);

        // A worktree add with no -b creates no branch, but it DOES spend the worktree budget, so it must
        // survive this early-out and reach the worktree cap below.
        if (!requestedName && !this.worktreeAdd) return [];

        // Restoring a reaped branch at its logged SHA is undo, not creation — always allowed, and
        // checked before the caps so a full branch list can never trap you on the recovery path.
        if (!this.worktreeAdd && RESTORE_AT_SHA.test(command)) return [];

        const reserved = this.checkReservedSuffix(ctx, requestedName);
        if (reserved) return [reserved];

        const capViolation = this.checkCaps(ctx, requestedName !== null);
        if (capViolation) return [capViolation];

        // `git worktree add` of an EXISTING branch (or --detach) creates no branch, so the naming and
        // fresh-main rules below do not apply — but one thing still does: the branch may be DEAD.
        if (!requestedName) return this.checkWorktreeOntoDeadBranch(ctx, command);

        // The exact `/hotfix/` convention explicitly authorizes a nested emergency branch. ABOVE the
        // start-work lock: a hotfix is cut by hand from the production sha (#1371), never by wp-start-work.
        if (this.branchIdentity.isHotfix(requestedName)) return [];

        // commands.start-work ON (#1529): wp-start-work is the ONLY way an agent creates a branch — it
        // records the ticket and opens the DESIGN phase, which a raw `checkout -b` would skip. BEFORE the
        // origin/main allow, or the common `checkout -b x origin/main` would slip past it.
        if (this.cure.enabled) {
            this.startWorkLocked = true;
            return [new V(1, truncate(ctx.command), this.startWorkMessage(requestedName))];
        }

        // Explicitly basing off origin/main is always allowed — it creates the branch from fresh main
        // regardless of the current branch, and is the ONLY way that also works inside a linked worktree
        // (where `git checkout main` fatals). Reserved-name check above still applies.
        if (ORIGIN_MAIN_BASE.test(command)) return [];
        if (this.worktreeAdd && WORKTREE_ORIGIN_MAIN_BASE.test(command)) return [];

        const currentBranch = gitCheckout.requireBranch(ctx.workspaceRoot);

        if (currentBranch === 'main') {
            return checkMainIsUpToDate(ctx, requestedName);
        }

        // Not on main: creating this branch would stack it on a feature branch (a sub-branch).
        if (this.config.mode === 'ON_NO_SUBBRANCHES') {
            return [new V(1, truncate(ctx.command), this.noSubBranchMessage(currentBranch, requestedName))];
        }

        return [
            new V(
                1,
                truncate(ctx.command),
                `You are on '${currentBranch}', not main. Branches must be created from fresh main: ` +
                    `${this.freshMainCommand(requestedName)}. ${this.branchFormat}. ` +
                    `If you truly need a stacked sub-branch (requires human approval), name it per ` +
                    `branch-creation-guard.subBranchNaming ('${this.subBranchNaming}').`,
            ),
        ];
    }

    private startWorkMessage(requestedName: string): string {
        const cure = this.worktreeAdd
            ? this.cure.worktree('', '<absolute-dir>', requestedName)
            : this.cure.branch('', requestedName);
        return `This repo starts every piece of work with wp-start-work (commands.start-work.maxDesignRounds ≥ 1): ` +
            `it creates the branch off origin/main — uncommitted work comes along, exactly as with checkout -b — ` +
            `records it against its ticket, and opens the design phase. Run: ${cure}. ` +
            `A harness worktree-agent-* branch is RENAMED in place by the same command. ${this.branchFormat}.`;
    }

    private startWorkFixHint(): FixHint {
        return new FixHint(
            'Branches are created only by pnpm wp-start-work in this repo (commands.start-work.maxDesignRounds ≥ 1).',
            'Start the work with:',
            [
                new Option(this.worktreeAdd
                    ? this.cure.worktree('', '<absolute-dir>', '<name>')
                    : this.cure.branch('', '<name>'), true),
                new Option('A branch that already has commits: add --adopt to record it straight into IMPLEMENT.'),
                new Option('No ticket yet: create one in your ticketing system first — wp-start-work requires <tracker> <number>.'),
            ],
        );
    }

    /**
     * `git worktree add ../dir <existing-branch>` onto a branch whose PR is ALREADY MERGED.
     *
     * The count caps never catch this: the command creates no branch, and if you are under the
     * worktree cap it sails straight through — materialising a fresh directory full of PRE-MERGE
     * code that the AI will then read, plan from and edit. read-stale-guard blocks the reads and
     * feature-branch-guard blocks the edits once you are in there, but that is a turn wasted per
     * tool call. Refuse at the moment of creation instead, using the SAME merged-PR proof the caps
     * already have precomputed on disk.
     *
     * Fails OPEN exactly like both caps: no cache (fresh clone, no `gh`, refresher hasn't run) or an
     * unparseable command → no opinion.
     */
    private checkWorktreeOntoDeadBranch(ctx: BashContext, command: string): readonly Violation[] {
        if (!this.worktreeAdd) return [];

        const match = WORKTREE_ADD_EXISTING.exec(command);
        if (!match) return [];
        const branch = match[1];
        // `origin/main` (and any remote-tracking ref) is the RECOMMENDED base, never a dead branch.
        if (branch.startsWith('origin/')) return [];

        const cache = this.mergedBranches.readMergedBranches(ctx.workspaceRoot);
        if (!cache) return [];

        const dead = cache.deletable.find((entry: DeletableBranch): boolean => entry.branch === branch);
        if (!dead) return [];

        const dir = branch.replace(/\//g, '-');
        return [
            new V(
                1,
                truncate(ctx.command),
                `Branch '${branch}' is dead — ${dead.reason}. A worktree on it would be a directory full of ` +
                    `PRE-MERGE code: everything you read there is stale relative to origin/main (read-stale-guard ` +
                    `blocks those reads) and every edit is blocked by feature-branch-guard. Base the new worktree ` +
                    `on fresh main instead: ${this.cure.worktree(`git fetch origin main && git worktree add ../${dir} -b <new-branch> origin/main`, '<absolute-dir>')}`,
            ),
        ];
    }

    // The reserved `…wpN` generation suffix — see RESERVED_GENERATION_SUFFIX for why it stays blocked
    // even though the tooling no longer produces it.
    private checkReservedSuffix(ctx: BashContext, requestedName: string | null): Violation | null {
        if (!requestedName || !RESERVED_GENERATION_SUFFIX.test(requestedName)) return null;
        return new V(1, truncate(ctx.command), `Branch name '${requestedName}' ends in 'wp<number>', which is reserved for the ` + `squash-merge tool's generation marker (base → basewp2 → basewp3). ` + `Rename it to a plain feature branch. ${this.branchFormat}.`);
    }

    /**
     * Both budgets, in the order that produces the most useful complaint.
     *
     * Called BEFORE the origin/main allow in check() — `... -b <name> origin/main` is the normal,
     * always-permitted path, so a cap checked after it would never once fire.
     *
     * Worktree cap first: a `git worktree add -b` spends BOTH budgets, and when both are full the
     * worktree is the thing the command was actually trying to make, so it is the thing to talk about.
     */
    private checkCaps(ctx: BashContext, createsBranch: boolean): Violation | null {
        if (this.worktreeAdd) {
            const worktreeViolation = this.checkWorktreeCap(ctx);
            if (worktreeViolation) return worktreeViolation;
        }
        if (createsBranch) return this.checkBranchCap(ctx);
        return null;
    }

    /**
     * The cap. Blocks branch #N+1 until already-merged branches are reaped, which is the ONLY thing
     * keeping the local branch list bounded.
     *
     * Fails OPEN when the cache is absent (fresh clone, `gh` unavailable, refresher hasn't run yet):
     * never block on data we don't have. The detached refresher regenerates it within one hook call,
     * so the cap starts enforcing on its own.
     */
    private checkBranchCap(ctx: BashContext): Violation | null {
        // PARKED branches only — a branch checked out in a worktree is the worktree cap's problem, and
        // counting it twice would let five worktrees exhaust the branch budget on their own.
        const held = this.worktrees.heldBranches(ctx.workspaceRoot);
        const parked = this.mergedBranches.localBranches(ctx.workspaceRoot).filter((branch: string): boolean => !held.has(branch));
        const count = parked.length;
        const cap = this.effectiveBranchCap(ctx);
        if (count < cap) return null;

        const cache = this.loadReconciledCache(ctx);
        if (!cache) return null;

        this.capCache = cache;

        // No count of "how many are dead" any more. It was read off a cache that is stale BY DESIGN,
        // so every branch of that sentence had to hedge ("None of them are dead", "NOT known right
        // now — the cached verdicts are stale"), and none of the three variants changed the next
        // move: run pnpm wp-cleanup, which recomputes from scratch. Say the one thing that is true.
        return new V(1, truncate(ctx.command), `You have ${String(count)} parked local branches (worktree-held ones not counted); the cap ` + `(branch-creation-guard.maxLocalBranches) is ${String(this.maxLocalBranches)}. Run pnpm wp-cleanup.`);
    }

    /**
     * The cache, with entries for branches/worktrees that no longer exist dropped.
     *
     * Reconciling is the fix for the phantom count: the file is written by a detached refresher and is
     * DELIBERATELY allowed to go stale, so it keeps naming branches deleted minutes ago and worktrees
     * already removed. Quoting it verbatim is how the guard announced "8 parked local branches … none of
     * them are dead" over a repo that had ONE, and then blocked a legitimate `git worktree add` on that
     * figure. `reconcile` re-checks existence with instant local git reads; it does NOT re-derive any
     * verdict (that needs the network and belongs in the refresher).
     *
     * Its AGE is no longer read here. The cap messages stopped quoting verdict counts entirely, so
     * there is nothing left for a freshness caveat to qualify — `wp-cleanup` recomputes from scratch.
     */
    private loadReconciledCache(ctx: BashContext): MergedBranchesCache | null {
        const raw = this.mergedBranches.readMergedBranches(ctx.workspaceRoot);
        if (!raw) return null;
        return this.mergedBranches.reconcile(ctx.workspaceRoot, raw);
    }

    /**
     * The branch cap, yielding by ONE when the agent is standing on an already-merged branch.
     *
     * Two individually-correct guards were composing into a trap: merged-branch-bash-guard blocks
     * almost all Bash until you get off a merged branch, and the ONLY way off it that guard advertises
     * is creating a fresh branch — which this cap then refused. Every printed exit led to editing
     * webpieces.config.json, and that is what an unsupervised agent did.
     *
     * One over cap, and only while a merged branch is what is pushing you: the branch about to be
     * created replaces a branch that is already dead, so the steady-state count does not grow. The cap
     * still fires on the NEXT creation, so this defers the cleanup by exactly one branch, never skips it.
     *
     * Fails toward the strict cap: no cache, a cache for another branch, or a clean branch → no yield.
     */
    private effectiveBranchCap(ctx: BashContext): number {
        // The cache is branch-keyed, so the branch we are standing on is what we look the entry up by.
        // A branch the last refresh never saw misses (null) → the strict cap, as before.
        const current = this.currentBranchOrNull(ctx.workspaceRoot);
        if (current === null) return this.maxLocalBranches;
        const status = readMainSyncStatus(ctx.workspaceRoot, current);
        if (status === null || !status.branchAlreadyMerged) return this.maxLocalBranches;
        if (status.branch !== current) return this.maxLocalBranches;
        return this.maxLocalBranches + 1;
    }

    private currentBranchOrNull(workspaceRoot: string): string | null {
        return gitCheckout.branch(workspaceRoot);
    }

    /**
     * The worktree cap — the second budget. Same gate, same fail-open rule as the branch cap: a
     * worktree list we cannot classify (no cache on disk) blocks nothing.
     *
     * Counts LINKED worktrees only. The primary clone is not a thing anyone can remove, so charging the
     * budget for it would just silently cost you one worktree.
     */
    private checkWorktreeCap(ctx: BashContext): Violation | null {
        const count = this.worktrees.linkedWorktrees(ctx.workspaceRoot).length;
        if (count < this.maxWorktrees) return null;

        const cache = this.loadReconciledCache(ctx);
        if (!cache) return null;

        this.worktreeCapCache = cache;

        return new V(1, truncate(ctx.command), `You have ${String(count)} linked worktrees; the cap (branch-creation-guard.maxWorktrees) ` + `is ${String(this.maxWorktrees)}. Run pnpm wp-cleanup.`);
    }
}
