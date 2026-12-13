import { ReviewStageReceipt, ReviewStageReceiptService } from '../workflow/review-stage-receipt';
import * as fs from 'fs';
import * as path from 'path';
import { injectable, bindingScopeValues } from 'inversify';
import { BuildsLog, Option, RuleFailError, LoadedConfig, UxReviewConfig, StartWorkConfig, WP_START_UPSERT_PR, loadAndValidate } from '@webpieces/rules-config';
import { DESIGN_REVIEW_DIR, DETACHED_HEAD, DotWebpieces, GitCheckout, GitProcessApi, GitResultDto, TimerApi } from '@webpieces/tooling-common';
import { BranchIdentity, DESIGN_FILE, PHASE_DESIGN, PHASE_DESIGN_DISABLED, PHASE_DESIGN_UX_DISABLED, PHASE_IMPLEMENT, WorkRecord, WorkRecordReader, WorkRecordService } from '@webpieces/repo-workflow-core';

import { BranchNaming } from '../workflow/branch-naming';
import { WorkTicket } from '../workflow/work-ticket';
import { WorkPhaseEvent, WorkPhaseLog } from '../workflow/work-phase-log';
import { DESIGN_SCHEMA } from '../workflow/design-doc';

/** The rule name every wp-start-work refusal is reported under, so it is greppable from a transcript. */
export const START_WORK_RULE = 'wp-start-work';
/** The two kinds of work `--kind` accepts; `commands.start-work.prompts` has one prompt per kind. */
export const START_WORK_KINDS: readonly string[] = ['bug', 'feature'];
/** The prefix of a branch the Claude Code harness creates for an isolated subagent worktree. */
export const HARNESS_BRANCH_PREFIX = 'worktree-agent-';

// Above ~30k characters Claude Code turns a Bash result into a file pointer the agent may never open, so
// the whole printout — prompts, design paths and the inline architecture — is kept under this (#1430).
const OUTPUT_BUDGET = 25000;
// The generated architecture files printed inline, in priority order (#1430).
const ARCHITECTURE_FILES: readonly string[] = ['architecture/build-deps.md', 'architecture/runtime-deps.md'];
// git refuses (or silently corrupts) a branch switch mid-operation: `checkout -b` mid-merge drops MERGE_HEAD.
const IN_PROGRESS_MARKERS: readonly string[] = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'BISECT_LOG'];
// Backup suffixes wp-cleanup deletes, and the retired generation marker branch-creation-guard reserves.
const RESERVED_SUFFIX = /(?:Squash|PreMerge\d*|wp\d+)$/;

/** `pnpm wp-start-work <tracker> <number> --branch <name> --kind bug|feature [--adopt] [--worktree <abs dir>]`. Data-only. */
export class StartWorkOptions {
    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        readonly ticket: WorkTicket,
        readonly branch: string,
        readonly kind: string,
        readonly adopt: boolean,
        readonly worktree: string,
        readonly cwd: string,
    ) {}
}

/** What the branch step did, for the status line and the log. Data-only. */
class BranchOutcome {
    constructor(
        readonly tree: string,
        readonly action: string,
        readonly commits: number,
    ) {}
}

/**
 * `wp-start-work` (#1529, absorbing #1430's start-task design): the ONE command a piece of work starts with.
 *
 * It creates or names the branch, records the work against its ticket in the common `.git/config`
 * (WorkRecordService), appends a START line to `<tree>/.webpieces/logs/work-phases.log`, and prints the
 * repo's prompts. Under `commands.start-work.maxDesignRounds ≥ 1` the work starts in the DESIGN phase and
 * the printout names the design file; `branch-creation-guard` then refuses every other way to create a
 * branch, so this is the cure it prints.
 *
 * The branch step, first match wins:
 *   1. `--worktree <abs dir>` (Codex, whose subagents have no per-agent checkout): `git worktree add <dir> -b
 *      <name> origin/main` after a fetch.
 *   2. already ON `<name>`: nothing to create — record it (a branch with commits needs `--adopt`, which
 *      records it straight into IMPLEMENT).
 *   3. a harness `worktree-agent-*` branch: `git branch -m <name>` — renamed in place, HEAD never moves
 *      (the harness cut it from fresh origin/main). With commits it needs `--adopt`.
 *   4. anywhere else (main, another feature branch): `git fetch origin main && git checkout -b <name>
 *      origin/main` — the exact call agents typed before, so uncommitted work still comes along.
 * Refused before any git write: a merge / rebase / cherry-pick / revert / bisect in progress, a detached
 * HEAD, an invalid or reserved name, a name that already exists, a `/hotfix/` name (hotfixes are cut by
 * hand from the production sha), and — when ON — the ticketless `none`.
 *
 * A ticket that already has a record is JOINED: the branch is tagged with it and inherits its phase, so a
 * helper subagent never starts a second design. webpieces never calls a ticketing system; `<tracker>
 * <number>` is opaque, exactly as for `wp-build`.
 */
@injectable(bindingScopeValues.Singleton)
export class StartWorkCommand {
    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        private readonly git: GitProcessApi,
        private readonly checkout: GitCheckout,
        private readonly records: WorkRecordService,
        private readonly reader: WorkRecordReader,
        private readonly phaseLog: WorkPhaseLog,
        private readonly branchNaming: BranchNaming,
        private readonly buildsLog: BuildsLog,
        private readonly dotDir: DotWebpieces,
        private readonly timer: TimerApi,
        private readonly receipts: ReviewStageReceiptService,
    ) {}

    async run(options: StartWorkOptions, write: (text: string) => void): Promise<void> {
        const requested = loadAndValidate(options.cwd);
        const caller = requested.commands.startWork;
        caller.selectBranch(options.cwd, options.branch);
        const startTree = this.checkout.facts(options.cwd).toplevel;
        if (startTree === null) throw this.refuse(`${options.cwd} is not inside a git checkout. Run it from the repository you are working in.`);
        this.assertArgs(options, caller);
        this.assertNoOperationInProgress(startTree);
        await this.assertBranchName(options, startTree);

        const outcome = await this.startBranch(options, startTree, caller);
        const startWork = this.targetStartWork(options, outcome, requested);
        const ticket = options.ticket;
        const existing = ticket.isNone() ? null : this.reader.read(outcome.tree, ticket.label);
        const rerun = existing !== null && this.reader.ticketOfBranch(outcome.tree, options.branch) === ticket.label;
        const record = existing ?? this.newRecord(options, outcome, startWork);
        if (!ticket.isNone()) {
            if (existing === null) await this.records.write(outcome.tree, record);
            await this.records.tagBranch(outcome.tree, options.branch, ticket.label);
        }
        if (existing === null && startWork.enabled && startWork.experiment !== undefined) {
            const initial = new ReviewStageReceipt();
            initial.designExperiment = startWork.experiment;
            initial.maxReviewerRounds = startWork.maxDesignRounds;
            initial.reviewerAgentCap = startWork.reviewer.maxAgents;
            this.receipts.writeIn(record.designDir, initial);
        }
        const base = await this.headSha(outcome.tree);
        if (!rerun) this.log(options, outcome, startWork, existing === null ? 'START' : 'JOIN', record, base);
        write(this.render(options, outcome, startWork, record, existing !== null && !rerun, base));
    }

    private targetStartWork(
        options: StartWorkOptions,
        outcome: BranchOutcome,
        requested: LoadedConfig,
    ): StartWorkConfig {
        const file = path.join(outcome.tree, 'webpieces.config.json');
        const caller = new StartWorkExperimentSelection(requested, options.cwd, options.branch);
        const target = fs.existsSync(file) ? loadAndValidate(outcome.tree) : null;
        const selected = target === null ? null : new StartWorkExperimentSelection(target, outcome.tree, options.branch);
        if (!caller.present() && !selected?.present()) return requested.commands.startWork;
        if (target === null || selected === null || JSON.stringify(caller) !== JSON.stringify(selected))
            throw this.refuse([
                `Experimental start-work policy differs for target branch ${options.branch}.`,
                `Caller config: ${requested.configPath}`,
                `Target config: ${file}${selected === null ? ' (missing)' : ''}`,
                `Target tree: ${outcome.tree}; new branches/worktrees inherit origin/main.`,
                'No new work record or receipt was written; the created branch/tree and existing records are preserved.',
                'Upgrade the primary installation first. Local primary policy edits do not propagate to origin-based worktrees.',
                'Configure the actual target file to the intended policy, or commit/sync the intended policy before creation.',
                'Then retry from the preserved target tree (omit --worktree; use --adopt only for existing implementation commits):',
                `  pnpm wp-start-work ${options.ticket.args} \\`,
                `    --branch ${options.branch} \\`,
                `    --kind ${options.kind}`,
            ].join('\n'));
        target.commands.startWork.selectBranch(outcome.tree, options.branch);
        return target.commands.startWork;
    }

    private newRecord(
        options: StartWorkOptions,
        outcome: BranchOutcome,
        startWork: StartWorkConfig,
    ): WorkRecord {
        const phase = startWork.enabled && !options.adopt ? PHASE_DESIGN : PHASE_IMPLEMENT;
        return new WorkRecord(
            options.ticket.label,
            phase,
            options.kind,
            new Date(this.timer.now()).toISOString(),
            this.designDirFor(options.branch, outcome.tree),
            options.branch,
        );
    }

    private assertArgs(options: StartWorkOptions, startWork: StartWorkConfig): void {
        if (options.branch.trim() === '') {
            throw this.refuse('`--branch <name>` is required: the full name of the branch this work happens on.');
        }
        if (!START_WORK_KINDS.includes(options.kind)) {
            throw this.refuse(`\`--kind\` must be one of ${START_WORK_KINDS.join(' | ')} (got ${options.kind === '' ? 'nothing' : `\`${options.kind}\``}).`);
        }
        if (startWork.enabled && options.ticket.isNone()) {
            throw this.refuse(
                'This repo requires a ticket to start work (commands.start-work.maxDesignRounds ≥ 1): the design has to ' +
                'land somewhere that outlives the branch. Create a ticket in your ticketing system first, then pass it ' +
                `as \`<tracker> <number>\`: pnpm wp-start-work <tracker> <number> --branch ${options.branch} --kind ${options.kind}`);
        }
        if (options.worktree !== '' && !path.isAbsolute(options.worktree)) {
            throw this.refuse(`\`--worktree\` takes an ABSOLUTE directory (got \`${options.worktree}\`).`);
        }
    }

    private assertNoOperationInProgress(tree: string): void {
        const gitDir = this.checkout.facts(tree).gitDir;
        if (gitDir === null) return;
        const found = IN_PROGRESS_MARKERS.filter((marker: string): boolean => fs.existsSync(path.join(gitDir, marker)));
        if (found.length === 0) return;
        throw this.refuse(
            `${tree} has a git operation in progress (${found.join(', ')}). Switching branches now would drop it — ` +
            '`git checkout -b` mid-merge silently deletes MERGE_HEAD. Nothing was changed. Finish or abort that operation ' +
            '(`git status` names it), then re-run this command.');
    }

    private async assertBranchName(options: StartWorkOptions, tree: string): Promise<void> {
        const name = options.branch;
        if (new BranchIdentity().isHotfix(name)) {
            throw this.refuse(`\`${name}\` is a /hotfix/ branch. A hotfix is cut by hand from the sha running in production, ` +
                'never from origin/main, and is published with `pnpm wp-upsert-hotfix-pr <tracker> <number>`; wp-start-work does not create one.');
        }
        if (name === 'main' || RESERVED_SUFFIX.test(name)) {
            throw this.refuse(`\`${name}\` is reserved: \`main\` itself, and the Squash / PreMerge<N> / wp<N> suffixes wp-cleanup deletes. Pick another name.`);
        }
        const format = await this.git.run(['check-ref-format', '--branch', name], tree);
        if (!format.ok) throw this.refuse(`\`${name}\` is not a valid git branch name: ${format.stderr.trim() || 'git check-ref-format refused it'}.`);
    }

    private async startBranch(options: StartWorkOptions, tree: string, startWork: StartWorkConfig): Promise<BranchOutcome> {
        if (options.worktree !== '') return this.addWorktree(options, tree);
        const current = this.checkout.branch(tree);
        if (current === null || current === DETACHED_HEAD) {
            throw this.refuse(`${tree} is on a detached HEAD. Check out a branch first (\`git switch main\`), then re-run this command.`);
        }
        if (current === options.branch) {
            const commits = await this.commitsAhead(tree);
            this.assertAdoptable(options, startWork, commits, tree);
            return new BranchOutcome(tree, `already on ${current}`, commits);
        }
        if (current.startsWith(HARNESS_BRANCH_PREFIX) && this.checkout.isLinkedWorktree(tree)) {
            const commits = await this.commitsAhead(tree);
            this.assertAdoptable(options, startWork, commits, tree);
            await this.assertBranchFree(options.branch, tree);
            await this.mutate(['branch', '-m', options.branch], tree);
            return new BranchOutcome(tree, `renamed ${current} → ${options.branch}`, commits);
        }
        await this.assertBranchFree(options.branch, tree);
        await this.mutate(['fetch', 'origin', 'main'], tree);
        const result = await this.git.run(['checkout', '-b', options.branch, 'origin/main'], tree);
        if (!result.ok) {
            throw new RuleFailError(START_WORK_RULE,
                `\`git checkout -b ${options.branch} origin/main\` failed in ${tree}: ${result.stderr.trim()}. No branch was created ` +
                'and no work was recorded.', undefined, undefined, [
                    new Option('If it refused because origin/main changed the same files you have uncommitted edits in: ' +
                        '`git stash` (never blocked), re-run this command, then `git stash pop`.', true),
                ]);
        }
        return new BranchOutcome(tree, `created ${options.branch} off origin/main (from ${current})`, 0);
    }

    private async addWorktree(options: StartWorkOptions, tree: string): Promise<BranchOutcome> {
        if (fs.existsSync(options.worktree)) {
            throw this.refuse(`\`--worktree ${options.worktree}\` already exists. Name a directory that does not exist yet.`);
        }
        await this.assertBranchFree(options.branch, tree);
        await this.mutate(['fetch', 'origin', 'main'], tree);
        await this.mutate(['worktree', 'add', options.worktree, '-b', options.branch, 'origin/main'], tree);
        return new BranchOutcome(options.worktree, `created worktree ${options.worktree} on ${options.branch} off origin/main`, 0);
    }

    // A branch that already has commits is ADOPTED, never silently put back into DESIGN.
    private assertAdoptable(options: StartWorkOptions, startWork: StartWorkConfig, commits: number, tree: string): void {
        if (commits === 0 || options.adopt || !startWork.enabled) return;
        if (!options.ticket.isNone() && this.reader.ticketOfBranch(tree, options.branch) === options.ticket.label) return;
        throw new RuleFailError(START_WORK_RULE,
            `This branch already has ${commits} commit(s) not on origin/main, so its design phase is over. Nothing was changed.`,
            undefined, undefined, [
                new Option(`Record it straight into IMPLEMENT: pnpm wp-start-work ${options.ticket.args} --branch ${options.branch} ` +
                    `--kind ${options.kind} --adopt`, true),
            ]);
    }

    private async assertBranchFree(name: string, tree: string): Promise<void> {
        const exists = await this.git.run(['show-ref', '--verify', '--quiet', `refs/heads/${name}`], tree);
        if (!exists.ok) return;
        throw this.refuse(`A local branch \`${name}\` already exists (\`git worktree list\` shows whether another worktree holds it). ` +
            'Reusing a name inherits its history and its merged-PR verdict. Pick a new name, or check that branch out and re-run with the same name to adopt it.');
    }

    // Unreadable is REFUSED, never read as 0: a 0 would rename a branch that already has commits back into
    // DESIGN without --adopt.
    private async commitsAhead(tree: string): Promise<number> {
        const result = await this.git.run(['rev-list', '--count', 'origin/main..HEAD'], tree);
        const count = parseInt(result.stdout.trim(), 10);
        if (result.ok && Number.isFinite(count)) return count;
        throw this.refuse(`Could not count this branch's commits ahead of origin/main in ${tree} ` +
            `(\`git rev-list --count origin/main..HEAD\`: ${result.stderr.trim() || `exit ${result.code}`}). Nothing was changed. ` +
            'Run `git fetch origin main` so origin/main exists here, then re-run this command.');
    }

    private async headSha(tree: string): Promise<string> {
        const result = await this.git.run(['rev-parse', 'HEAD'], tree);
        return result.ok ? result.stdout.trim() : '';
    }

    private async mutate(args: string[], tree: string): Promise<GitResultDto> {
        const result = await this.git.run(args, tree);
        if (result.ok) return result;
        throw this.refuse(`\`git ${args.join(' ')}\` failed in ${tree}: ${result.stderr.trim() || `exit ${result.code}`}.`);
    }

    // eslint-disable-next-line @typescript-eslint/max-params
    private log(options: StartWorkOptions, outcome: BranchOutcome, startWork: StartWorkConfig, event: string, record: WorkRecord, base: string): void {
        const harness = this.phaseLog.harness();
        const agent = this.phaseLog.agentRole(outcome.tree);
        const detail = event === 'START'
            ? `phase=${record.phase} base=${base || '-'} wp=${this.buildsLog.executingVersion()}${options.adopt ? ' adopted=true' : ''}`
            : `phase=${record.phase}`;
        this.phaseLog.append(outcome.tree, new WorkPhaseEvent(options.ticket.label, options.branch, options.kind,
            harness, agent, startWork.stamp(), event, detail));
    }

    // eslint-disable-next-line @typescript-eslint/max-params
    private render(options: StartWorkOptions, outcome: BranchOutcome, startWork: StartWorkConfig, record: WorkRecord, joined: boolean, base: string): string {
        const lines: string[] = [
            `wp-start-work: ${outcome.action}${joined ? ` — JOINED ${record.ticket}, which is already in ${record.phase}` : ''}`,
            `  ticket ${options.ticket.args}   kind ${options.kind}   phase ${record.phase}   base ${base === '' ? '?' : base.slice(0, 12)}`,
            `  tree   ${outcome.tree}`,
            `  log    ${this.phaseLog.pathFor(outcome.tree)}`,
            '',
        ];
        const prompts = [startWork.prompts.common, options.kind === 'bug' ? startWork.prompts.bug : startWork.prompts.feature]
            .filter((prompt: string): boolean => prompt.trim() !== '');
        if (prompts.length > 0) lines.push('This repo asks (commands.start-work.prompts):', ...prompts.map((p: string): string => `  ${p}`), '');
        if (record.phase === PHASE_DESIGN) lines.push(...this.designSection(record));
        lines.push(this.nextStep(record, options.ticket.args, startWork));
        return this.withArchitecture(lines.join('\n'), outcome.tree);
    }

    // `<tree>/.webpieces/design-review/<slug>/` — the same slug pr-review/<slug>/ uses (AiBranchName).
    private designDirFor(branch: string, tree: string): string {
        return this.dotDir.treeFile(tree, DESIGN_REVIEW_DIR, this.branchNaming.baseBranchName(branch).replace(/\//g, '-'));
    }

    private designSection(record: WorkRecord): string[] {
        const dir = record.designDir;
        return [
            'This work starts in the DESIGN phase. Say WHAT you will change before changing it:',
            `  design: ${path.join(dir, DESIGN_FILE)}`,
            `  spike:  ${path.join(dir, 'spike')}${path.sep}   (experiments that settle the design go here — gitignored, never shipped)`,
            'design.json schema:',
            DESIGN_SCHEMA,
            '',
        ];
    }

    private nextStep(record: WorkRecord, ticketArgs: string, startWork: StartWorkConfig): string {
        if ([PHASE_DESIGN_DISABLED, PHASE_DESIGN_UX_DISABLED].includes(record.phase)) {
            const off = !startWork.enabled || (record.phase === PHASE_DESIGN_UX_DISABLED && startWork.uxReview?.mode === 'OFF');
            return off ? 'Next: experiment disabled/incomplete; implementation edits are allowed, with ordinary engineering/build gates retained.'
                : `Next: resume the original design with pnpm wp-review-design ${ticketArgs}; consumed pool counters and findings remain unchanged.`;
        }
        const after = `then edit, commit, and post the PR with \`${WP_START_UPSERT_PR}\`.`;
        if (record.phase === PHASE_DESIGN) {
            return `Next: write design.json above, then run \`pnpm wp-review-design ${ticketArgs}\`. Code edits are refused until it ` +
                'moves this work to IMPLEMENT (it skips the review when you declare fewer than commands.start-work.designReviewMinFiles).';
        }
        return `Next: ${after}`;
    }

    // #1430: the generated architecture goes INTO the output, so it is in context at the first edit whether or
    // not the agent chooses to open it — within the budget; what does not fit is named instead.
    private withArchitecture(head: string, tree: string): string {
        let out = head;
        for (const rel of ARCHITECTURE_FILES) {
            const file = path.join(tree, rel);
            if (!fs.existsSync(file)) continue;
            const body = fs.readFileSync(file, 'utf8');
            const section = `\n\n──── ${rel} ────\n${body.trimEnd()}`;
            out += out.length + section.length + 200 <= OUTPUT_BUDGET
                ? section
                : `\n\nRead ${rel} before touching what it describes (not printed: it would push this output past ${OUTPUT_BUDGET} characters).`;
        }
        return out + '\n';
    }

    private refuse(message: string): RuleFailError {
        return new RuleFailError(START_WORK_RULE, message);
    }
}

/** Only active new behavior/budgets are compared, never inactive selectors or unrelated policy. */
class StartWorkExperimentSelection {
    readonly designExperiment?: true;
    readonly designRounds?: number;
    readonly designMinFiles?: number;
    readonly engineeringAgents?: number;
    readonly designUx?: SelectedUxBudget;
    readonly prUx?: SelectedUxBudget;

    constructor(config: LoadedConfig, root: string, branch: string) {
        const start = config.commands.startWork;
        start.selectBranch(root, branch);
        if (start.enabled && start.experiment !== undefined) this.designExperiment = true;
        if (start.enabled && start.uxReview?.active(root, branch))
            this.designUx = new SelectedUxBudget(start.uxReview);
        if (this.designExperiment || this.designUx) {
            this.designRounds = start.maxDesignRounds;
            this.designMinFiles = start.designReviewMinFiles;
            this.engineeringAgents = start.reviewer.maxAgents;
        }
        if (config.prGate.uxReview?.active(root, branch))
            this.prUx = new SelectedUxBudget(config.prGate.uxReview);
    }

    present(): boolean {
        return this.designExperiment !== undefined || this.designUx !== undefined || this.prUx !== undefined;
    }
}

class SelectedUxBudget {
    readonly agents: number;
    readonly rounds: number;

    constructor(config: UxReviewConfig) {
        this.agents = config.reviewerAgents;
        this.rounds = config.maxReviewerRounds;
    }
}
