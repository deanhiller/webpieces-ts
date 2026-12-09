import * as path from 'path';

import { Option, RuleFailError, StartWorkConfig, loadAndValidate, renderRuleFailForAi } from '@webpieces/rules-config';
import { BranchStartCure } from '../core/rules/branch-start-cure';
import { DESIGN_REVIEW_DIR, PR_REVIEW_DIR, WEBPIECES_TMP_DIR } from '@webpieces/tooling-common';
import { WRITE_REVIEW_BIN } from '@webpieces/repo-workflow-core';

import { AgentHookEvent, FileOperation } from '@webpieces/hook-runtime';
import { BlockedResult } from '@webpieces/hook-runtime';
import { TargetCheckout, WorktreeLocator } from '@webpieces/hook-runtime';

export const CODEX_SUBAGENT_RULE = 'codex-subagent-no-write-in-shared-tree';

/** The upstream bug a coordinator hand-back into a worktree runs into (owner globs judged from the wrong root). */
export const OWNER_NORMALIZATION_ISSUE = 'https://github.com/deanhiller/webpieces-ts/issues/1451';

// Agents measurably routed around this block by rewriting source through exec_command (47 of 80
// blocked subagents, issue #1521), which skips every edit-time code rule.
const NO_SHELL_WRITES =
    'Rewriting the file through a shell heredoc, `python … write_text` or `sed -i` to get around this ' +
    'block is not acceptable — it skips the edit-time code rules.';

/**
 * A Codex SUBAGENT may not write into the tree its coordinator's session is rooted at.
 *
 * This exists because of a MEASURED structural gap, not a style preference. Claude Code can hand a
 * subagent its own git worktree (`isolation: "worktree"`). Codex cannot do that at spawn time:
 * `spawn_agent`'s schema is `{fork_turns?, message, model?, reasoning_effort?, task_name}` — no cwd,
 * workdir or worktree — and `apply_patch` has no working-directory argument either (`exec_command`
 * does take `workdir`). A spawned subagent's hooks are therefore rooted at the coordinator's checkout.
 *
 * What DOES work (Codex CLI 0.174.0, issue #1521): a separate TOP-LEVEL session started with
 * `codex exec --cd <abs worktree> --approve-for-me '<task>'`. Its agent id is empty, its hooks judge
 * the worktree root, and apply_patch passes with every other guard on. That launch is the cure here.
 *
 * ─── Diagnosis, not a prefix check ───────────────────────────────────────────────────────────────────
 * Every target is resolved to its REAL git worktree (symlink-canonical) through WorktreeLocator. Two
 * shapes are told apart, and BOTH are still denied:
 *   • the coordinator's own checkout — including a directory that only LOOKS like a worktree
 *     (`.claude/worktrees/x` with no registration grants nothing);
 *   • a distinct REGISTERED worktree nested under the coordinator root. It is genuinely isolated, but
 *     this patch is being judged by the COORDINATOR's hook: the code rules resolve their root from the
 *     session cwd, so the worktree's file is matched as `.claude/worktrees/<name>/...` against owner
 *     globs and branch state is read for the coordinator's branch (#1451). Allowing it would wave a file
 *     through a pipeline evaluating the wrong checkout, so the guard names the worktree and prescribes a
 *     session rooted IN it, where every rule sees the right root.
 * A target OUTSIDE the coordinator root (a sibling worktree, anywhere else) is not this guard's business.
 *
 * Reviewers WRITE too, and that is not a side detail: one verdict per checklist is a reviewer's whole
 * output. This guard once blocked a Codex reviewer's `review-<id>.json`, the coordinator then took this
 * guard's own "hand the edit back to the coordinator" option and wrote all five verdicts itself, and the
 * gate accepted them (issue #863). So a verdict is never a patch: every reviewer SUBMITS it through
 * `pnpm wp-write-review`, a Bash call this guard does not see, and a blocked write under
 * `.webpieces/pr-review/` names that bin — and NEVER offers the coordinator hand-back, because a
 * coordinator writing a reviewer's verdict is precisely the forgery the gate refuses.
 *
 * NOT a configurable rule yet, and that is deliberate. A rule registered with the engine must have an
 * entry in webpieces.config.json, and the validator that would accept a new key is a RELEASE behind
 * the source that defines it — adding both at once rejects the key as unknown and blocks every tool
 * call in the repo. So the guard ships here, gated on `aiType === 'codex'`, and becomes a config-keyed
 * rule in the follow-up PR that lands after the publish.
 */
/**
 * Where the Codex guard gets `commands.start-work` from — LAZILY, and only on its deny path (#1529).
 *
 * The guard runs in hook-core BEFORE `run()` loads the config, and on every allow it must not load it at
 * all: that would be a second config load per hook call. On a deny, `emitDeny` ends the invocation and
 * `run()` never executes, so loading here costs the one load that call would otherwise have made — still
 * exactly one per hook call. A spec swaps in a fixed answer.
 */
export class StartWorkConfigSource {
    forRoot(root: string): StartWorkConfig {
        return loadAndValidate(root).commands.startWork;
    }
}

export class CodexSubagentSharedTreeGuard {
    constructor(
        private readonly locator: WorktreeLocator,
        private readonly startWork: StartWorkConfigSource,
    ) {}

    /**
     * Returns a block when a Codex SUBAGENT's patch targets a file inside `root`, else null.
     * Claude Code events return null unconditionally — the harness has real isolation.
     */
    check(event: AgentHookEvent, root: string): BlockedResult | null {
        if (event.aiType !== 'codex') return null;
        if (event.agentId === '') return null;
        const coordinator = this.locator.coordinatorRoot(root);
        const inside = event.files
            .map((f: FileOperation): string => this.locator.canonical(f.input.filePath))
            .filter((file: string): boolean => this.isInside(file, coordinator));
        if (inside.length === 0) return null;
        const targets = inside.map((file: string): string => path.relative(coordinator, file)).join(', ');
        if (inside.some((file: string): boolean => this.isReviewState(file, coordinator))) {
            return new BlockedResult(renderRuleFailForAi(this.verdictWriteError(targets)));
        }
        const located = inside.map((file: string): TargetCheckout => this.locator.locate(file, root));
        const shared = located.filter((t: TargetCheckout): boolean => !t.registeredWorktree);
        const error = shared.length > 0
            ? this.sharedCheckoutError(targets, coordinator, shared, this.locator.primaryRoot(root), root)
            : this.registeredWorktreeError(targets, coordinator, located);
        return new BlockedResult(renderRuleFailForAi(error));
    }

    /** The target IS the coordinator's checkout (or a lookalike directory git never registered). */
    // eslint-disable-next-line @typescript-eslint/max-params
    private sharedCheckoutError(targets: string, coordinator: string, shared: TargetCheckout[], primary: string, root: string): RuleFailError {
        const roots = this.distinctRoots(shared, '(none — not a git checkout)');
        const worktree = path.join(primary, '.claude', 'worktrees', '<name>');
        // commands.start-work ON: branch-creation-guard refuses the raw `worktree add -b`, so the cure is
        // wp-start-work's --worktree form, which also records the work against its ticket.
        const create = new BranchStartCure(this.startWork.forRoot(root))
            .worktree(`git worktree add ${worktree} -b <branch>`, worktree, '<branch>');
        return new RuleFailError(
            CODEX_SUBAGENT_RULE,
            `A Codex subagent is patching the checkout its coordinator's session is rooted at: ${targets}\n` +
            this.diagnosis(coordinator, roots, 'yes — not a registered worktree of its own') +
            `\nEvery sibling subagent edits these same files. spawn_agent and apply_patch have no cwd selector ` +
            `(exec_command takes \`workdir\`), so isolation needs a session rooted in its own worktree.\n` +
            NO_SHELL_WRITES,
            undefined,
            undefined,
            [
                new Option(
                    `Reuse this task's worktree if \`git worktree list\` already shows one; otherwise create it: ` +
                    `${create}. Then ${this.launch(worktree)}`,
                    true,
                ),
                this.handBackOption(),
            ],
        );
    }

    /** Every target is inside a distinct REGISTERED worktree nested under the coordinator root. */
    private registeredWorktreeError(targets: string, coordinator: string, located: TargetCheckout[]): RuleFailError {
        const roots = this.distinctRoots(located, '');
        const worktree = roots[0];
        return new RuleFailError(
            CODEX_SUBAGENT_RULE,
            `A Codex subagent is patching a registered worktree through its coordinator's session: ${targets}\n` +
            this.diagnosis(coordinator, roots, 'no — a registered linked worktree') +
            `\nThis hook is rooted at the coordinator, so the worktree's branch state and code rules would be ` +
            `judged against the wrong checkout. spawn_agent and apply_patch have no cwd selector ` +
            `(exec_command takes \`workdir\`).\n` +
            NO_SHELL_WRITES,
            undefined,
            undefined,
            [
                new Option(
                    `Your worktree ${worktree} exists, but this patch is evaluated in the coordinator's session. ` +
                    `Start a worker session rooted in it: ${this.launch(worktree)}`,
                    true,
                ),
                this.handBackOption(),
            ],
        );
    }

    private diagnosis(coordinator: string, roots: string[], sameCheckout: string): string {
        return `  coordinator root:     ${coordinator}\n` +
            `  target worktree root: ${roots.join(', ')}\n` +
            `  same checkout:        ${sameCheckout}`;
    }

    private launch(worktree: string): string {
        return `codex exec --cd ${worktree} --approve-for-me '<task>' (no --sandbox flag: --approve-for-me ` +
            `already selects workspace-write); verify \`pwd\` and \`git rev-parse --show-toplevel\` print ` +
            `${worktree} before editing.`;
    }

    private handBackOption(): Option {
        return new Option(
            `Hand the edit back to the coordinator: have this agent report what to change instead of changing ` +
            `it. Known failure mode of this route for a file in a worktree: owner-scoped rules judge it relative ` +
            `to the coordinator root (${OWNER_NORMALIZATION_ISSUE}) — if that refusal appears, it is #1451; do ` +
            `not add broad allowedPaths exceptions to get past it.`,
        );
    }

    private distinctRoots(targets: TargetCheckout[], missing: string): string[] {
        const roots = targets.map((t: TargetCheckout): string => t.worktreeRoot ?? missing);
        return [...new Set(roots)];
    }

    /**
     * A write under `.webpieces/pr-review/` — a verdict, or anything beside one. There is exactly one
     * route for it, and it is not a patch. No "hand it to the coordinator" option: the coordinator may
     * never write a reviewer's verdict, and `wp-finish-upsert-pr` rejects one that did not come through
     * the bin.
     */
    private verdictWriteError(targets: string): RuleFailError {
        return new RuleFailError(
            CODEX_SUBAGENT_RULE,
            `A Codex subagent is writing review state directly: ${targets}\n\n` +
            `A reviewer verdict is never written as a file. Submit it through ${WRITE_REVIEW_BIN}, which ` +
            `validates it and records who wrote it — a review-round<N>-<id>.json written any other way is rejected ` +
            `by pnpm wp-finish-upsert-pr and pnpm wp-finish-design.`,
            undefined,
            undefined,
            [
                new Option(`Submit the verdict JSON on stdin: pnpm ${WRITE_REVIEW_BIN} --checklist <id> <<'EOF' … EOF (or --file <a path OUTSIDE this tree>); a DESIGN verdict adds --stage design`, true),
            ],
        );
    }

    // pr-review/ and design-review/ (#1529): both hold verdicts that only wp-write-review may write.
    private isReviewState(file: string, root: string): boolean {
        return [PR_REVIEW_DIR, DESIGN_REVIEW_DIR].some((dir: string): boolean =>
            file.startsWith(path.join(root, WEBPIECES_TMP_DIR, dir) + path.sep));
    }

    private isInside(file: string, root: string): boolean {
        const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
        return file.startsWith(rootWithSep);
    }
}
