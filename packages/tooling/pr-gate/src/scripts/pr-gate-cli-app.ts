import { GitProcessApi, InformAiError } from '@webpieces/tooling-common';
import { RecoverReviewOptions } from './commands/recover-review-command';
import {
    EmergencyHotfixCommand,
    EmergencyHotfixOptions,
} from './commands/emergency-hotfix-command';
import * as path from 'path';

import {
    VisualEvidencePreflight,
    VisualReviewContract,
    CliArgs,
    CliArgSet,
    CliExitError,
    CliFlag,
    CliPositional,
    CliUsage,
    DESIGN_STAGE,
    PR_STAGE,
    ReviewStageName,
    RuleFailError,
    renderRuleFailForHuman,
} from '@webpieces/rules-config';
import { toError } from '@webpieces/tooling-common/to-error';
import { bindingScopeValues, injectable } from 'inversify';

import { AwaitChecksArgs } from './commands/await-checks-command';
import { QueuePriority } from './buildd/build-daemon-protocol';
import { PriorityEscalation } from './buildd/priority-escalation';
import { BuildOptions } from './commands/build-command';
import { BuildQueueOptions } from './commands/build-queue-command';
import {
    CleanupOptions,
    CleanupUsage,
    DeleteSelection,
    FLAG_DELETE_BRANCHES,
    FLAG_DELETE_WORKTREES,
    FLAG_IGNORE_STALE_LOCKS,
    FLAG_INTERACTIVE,
    FLAG_REPORT,
} from './commands/cleanup-options';
import { BuildPushDevOptions } from './commands/build-push-dev-command';
import { FinishPushDevOptions } from './commands/finish-push-dev-command';
import { LandPrRequest } from './commands/land-pr-command';
import {
    ReviewBudgetCheckOptions,
    WriteReviewInput,
    WriteReviewOptions,
} from './commands/write-review-command';
import {
    WriteReviewFixesInput,
    WriteReviewFixesOptions,
} from './commands/write-review-fixes-command';
import { StartWorkOptions } from './commands/start-work-command';
import { DesignCommandOptions } from './commands/review-design-command';
import { PrGateApp } from './pr-gate-app';
import { PrGateCliInvocation } from './pr-gate-cli-invocation';
import { TICKET_POSITIONALS, WorkTicket, WorkTicketArgs } from './workflow/work-ticket';

const ABORT = '--abort';
const CHECK = '--check';
const CHECKLIST = '--checklist';
const FILE = '--file';
const PRIORITY = '--priority';
const LIST = '--list';
const PR = '--pr';
const RELEASE = '--release';
const REMOVE = '--remove';
const BRANCH = '--branch';
const KIND = '--kind';
const ADOPT = '--adopt';
const WORKTREE = '--worktree';
const STAGE = '--stage';

/** Stable application boundary for every published `wp-*` command. */
@injectable(bindingScopeValues.Singleton)
export class PrGateCliApp {
    constructor(
        private readonly app: PrGateApp,
        private readonly cleanupUsage: CleanupUsage,
        private readonly writeReviewInput: WriteReviewInput,
        private readonly writeReviewFixesInput: WriteReviewFixesInput,
        private readonly workTicketArgs: WorkTicketArgs,
        private readonly escalation: PriorityEscalation,
        private readonly emergencyHotfix: EmergencyHotfixCommand,
        private readonly gitProcess: GitProcessApi,
    ) {}

    async run(invocation: PrGateCliInvocation): Promise<void> {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            await this.dispatch(path.basename(invocation.binName), invocation);
        } catch (err: unknown) {
            const error = toError(err);
            if (err instanceof CliExitError) {
                if (err.message !== '') {
                    (err.exitCode === 0 ? invocation.stdout : invocation.stderr).write(
                        err.message + '\n',
                    );
                }
                invocation.processExit.exit(err.exitCode);
                return;
            }
            const message =
                err instanceof RuleFailError ? renderRuleFailForHuman(err) : error.message;
            invocation.stderr.write(message + '\n');
            invocation.processExit.exit(1);
        }
    }

    private async dispatch(binName: string, invocation: PrGateCliInvocation): Promise<void> {
        if (binName === 'wp-visual-evidence') {
            await this.visualEvidence(invocation);
            return;
        }
        if (await this.dispatchUpdateCommand(binName, invocation)) return;
        if (await this.dispatchPrCommand(binName, invocation)) return;
        if (await this.dispatchRepoCommand(binName, invocation)) return;
        if (await this.dispatchReviewCommand(binName, invocation)) return;
        throw new CliExitError(2, `Unknown PR-gate command: ${binName}`);
    }

    private async visualEvidence(invocation: PrGateCliInvocation): Promise<void> {
        const binName = 'wp-visual-evidence';
        const args = this.parse(
            invocation,
            new CliUsage(
                binName,
                'Validate client-owned visual-v1 input structure without claiming reviewer inspection.',
                [
                    new CliFlag('--scope', 'Captured scope JSON path.', true),
                    new CliFlag(
                        '--expectations',
                        'Independent client-authoritative expected inventory JSON path.',
                        true,
                    ),
                    new CliFlag('--design', 'Original registered design.json path.', true),
                    new CliFlag(
                        '--captures',
                        'Optional capture-index JSON to preflight real reference/actual pairs without inspection claims.',
                        true,
                    ),
                    new CliFlag(
                        '--manifest',
                        'Optional current application source manifest JSON path.',
                        true,
                    ),
                    new CliFlag('--head', 'Exact source HEAD for the manifest.', true),
                    new CliFlag('--dirty', 'Source is dirty.'),
                ],
            ),
        );
        let head = args.has('--head') ? args.value('--head') : '';
        let dirty = args.has('--dirty');
        if (args.has('--manifest')) {
            const actual = await this.gitProcess.run(['rev-parse', 'HEAD'], invocation.cwd);
            const status = await this.gitProcess.run(['status', '--porcelain', '--untracked-files=all'], invocation.cwd);
            if (!actual.ok || !status.ok) throw new InformAiError('Cannot establish current source HEAD/dirty for visual preflight.');
            if (head !== '' && head !== actual.stdout.trim()) throw new InformAiError('Provided source HEAD differs from the actual target checkout.');
            head = actual.stdout.trim();
            if (dirty && status.stdout.trim() === '') throw new InformAiError('Provided dirty flag differs from the actual target checkout.');
            dirty = status.stdout.trim() !== '';
        }
        const identity = new VisualReviewContract().workIdentity(
            invocation.cwd,
            args.value('--design'),
        );
        invocation.stdout.write(
            new VisualEvidencePreflight().validate(
                args.value('--scope'),
                args.value('--expectations'),
                identity,
                args.has('--manifest') ? args.value('--manifest') : '',
                head,
                dirty,
                args.has('--captures') ? args.value('--captures') : '',
            ) + '\n',
        );
    }

    private async dispatchUpdateCommand(
        binName: string,
        invocation: PrGateCliInvocation,
    ): Promise<boolean> {
        if (binName === 'wp-finish-upsert-pr') {
            const usage = this.finishUpsertUsage();
            const args = this.parse(invocation, usage);
            const ticket = this.workTicketArgs.parse(usage.command, args.positionals);
            await this.app.finishUpsertPr(ticket, await this.priorityOf(args, `pnpm ${usage.command} ${ticket.args}`, invocation.cwd));
            return true;
        }
        if (binName === 'wp-start-upsert-pr') {
            await this.noArgs(
                invocation,
                this.startUpsertUsage(),
                (): Promise<void> => this.app.startUpsertPr(),
            );
            return true;
        }
        if (binName === 'wp-start-update') {
            await this.noArgs(
                invocation,
                this.startUpdateUsage(),
                (): Promise<void> => this.app.startUpdate(),
            );
            return true;
        }
        if (binName === 'wp-finish-update') {
            await this.noArgs(
                invocation,
                this.finishUpdateUsage(),
                (): Promise<void> => this.app.finishUpdate(),
            );
            return true;
        }
        if (binName === 'wp-start-work') {
            const usage = this.startWorkUsage();
            const args = this.parse(invocation, usage);
            const ticket = this.workTicketArgs.parse(usage.command, args.positionals);
            await this.app.startWork(
                new StartWorkOptions(ticket, args.value(BRANCH), args.value(KIND), args.has(ADOPT),
                    args.has(WORKTREE) ? args.value(WORKTREE) : '', invocation.cwd),
                (text: string): void => invocation.stdout.write(text),
            );
            return true;
        }
        if (binName === 'wp-review-design' || binName === 'wp-finish-design') {
            const usage = this.designUsage(binName);
            const args = this.parse(invocation, usage);
            const options = new DesignCommandOptions(this.workTicketArgs.parse(usage.command, args.positionals), invocation.cwd);
            const write = (text: string): void => { invocation.stdout.write(text); };
            if (binName === 'wp-review-design') await this.app.reviewDesign(options, write);
            else await this.app.finishDesign(options, write);
            return true;
        }
        if (binName === 'wp-sync-main') {
            await this.noArgs(
                invocation,
                this.syncMainUsage(),
                (): Promise<void> => this.app.syncMain(),
            );
            return true;
        }
        return false;
    }

    private async dispatchPrCommand(
        binName: string,
        invocation: PrGateCliInvocation,
    ): Promise<boolean> {
        if (binName === 'wp-human-post-pr') {
            await this.app.humanPostPr(this.ticketOf(invocation, this.humanPostUsage()));
            return true;
        }
        if (binName === 'wp-upsert-hotfix-pr') {
            const args = this.parse(invocation, this.hotfixUsage());
            const ticket = this.workTicketArgs.parse(binName, args.positionals);
            if (args.has('--emergency')) {
                await this.emergencyHotfix.run(
                    new EmergencyHotfixOptions(
                        args.value('--emergency'),
                        args.value('--authorization'),
                        args.value('--base'),
                        args.value('--delivery'),
                        args.value('--follow-up'),
                        invocation.cwd,
                        ticket,
                    ),
                    (text: string): void => invocation.stdout.write(text),
                );
            } else await this.app.upsertHotfixPr(ticket);
            return true;
        }
        if (binName === 'wp-check-pr') {
            await this.noArgs(
                invocation,
                this.checkPrUsage(),
                (): Promise<void> => this.app.checkPr(),
            );
            return true;
        }
        if (binName === 'wp-review-upsert-pr') {
            const usage = this.reviewUpsertUsage();
            const args = this.parse(invocation, usage);
            const ticket = this.workTicketArgs.parse(usage.command, args.positionals);
            await this.app.reviewUpsertPr(
                ticket,
                await this.priorityOf(args, `pnpm ${usage.command} ${ticket.args}`, invocation.cwd),
            );
            return true;
        }
        if (binName === 'wp-await-reviews') {
            await this.noArgs(
                invocation,
                this.awaitReviewsUsage(),
                (): Promise<void> => this.app.awaitReviews(),
            );
            return true;
        }
        return false;
    }

    // `wp-build` and `wp-build-queue` — the two commands that carry a `--priority` (#1508).
    private async dispatchBuildCommand(
        binName: string,
        invocation: PrGateCliInvocation,
    ): Promise<boolean> {
        if (binName === 'wp-build') {
            const args = this.parse(invocation, this.buildUsage());
            const ticket = this.workTicketArgs.parse('wp-build', args.positionals);
            await this.app.build(
                new BuildOptions(await this.priorityOf(args, `pnpm wp-build ${ticket.args}`, invocation.cwd), ticket, args.passthrough),
            );
            return true;
        }
        if (binName === 'wp-build-queue') {
            const args = this.parse(invocation, this.buildQueueUsage());
            const options = new BuildQueueOptions(args.has(RELEASE), args.value(RELEASE), args.has(PRIORITY),
                args.value(PRIORITY), args.positionals[0] ?? '');
            await this.app.buildQueue(options, (text: string): void => invocation.stdout.write(text));
            return true;
        }
        return false;
    }

    private async dispatchRepoCommand(
        binName: string,
        invocation: PrGateCliInvocation,
    ): Promise<boolean> {
        if (await this.dispatchBuildCommand(binName, invocation)) return true;
        if (binName === 'wp-cleanup') {
            const args = this.parse(invocation, this.cleanupUsage.declare());
            await this.app.cleanup(
                new CleanupOptions(
                    new DeleteSelection(
                        FLAG_DELETE_BRANCHES,
                        args.has(FLAG_DELETE_BRANCHES),
                        args.value(FLAG_DELETE_BRANCHES),
                    ),
                    new DeleteSelection(
                        FLAG_DELETE_WORKTREES,
                        args.has(FLAG_DELETE_WORKTREES),
                        args.value(FLAG_DELETE_WORKTREES),
                    ),
                    args.has(FLAG_REPORT),
                    args.has(FLAG_INTERACTIVE),
                    args.has(FLAG_IGNORE_STALE_LOCKS),
                ),
            );
            return true;
        }
        if (binName === 'wp-land-pr') {
            const args = this.parse(invocation, this.landUsage());
            await this.app.landPr(new LandPrRequest(args.has(PR), args.value(PR)));
            return true;
        }
        if (binName === 'wp-start-push-dev') {
            await this.noArgs(
                invocation,
                this.startPushDevUsage(),
                (): Promise<void> => this.app.startPushDev(),
            );
            return true;
        }
        if (binName === 'wp-build-push-dev') {
            const args = this.parse(invocation, this.buildPushDevUsage());
            const ticket = this.workTicketArgs.parse('wp-build-push-dev', args.positionals);
            await this.app.buildPushDev(new BuildPushDevOptions(args.has(ABORT), ticket));
            return true;
        }
        if (binName === 'wp-finish-push-dev') {
            const args = this.parse(invocation, this.finishPushDevUsage());
            const opts = new FinishPushDevOptions();
            opts.list = args.has(LIST);
            opts.remove = args.has(REMOVE);
            await this.app.finishPushDev(opts);
            return true;
        }
        if (binName === 'wp-await-checks') {
            const args = this.parse(invocation, this.awaitChecksUsage());
            await this.app.awaitChecks(new AwaitChecksArgs().parse(args.value(PR)));
            return true;
        }
        return false;
    }

    private async dispatchReviewCommand(
        binName: string,
        invocation: PrGateCliInvocation,
    ): Promise<boolean> {
        if (binName === 'wp-write-review') {
            const args = this.parse(invocation, this.writeReviewUsage());
            if (args.has(CHECK)) {
                await this.app.checkReviewBudget(
                    new ReviewBudgetCheckOptions(
                        args.value(CHECKLIST),
                        invocation.cwd,
                        this.stageOf(args),
                    ),
                );
                return true;
            }
            const json = this.writeReviewInput.read(args.value(FILE), invocation.stdin);
            await this.app.writeReview(
                new WriteReviewOptions(
                    args.value(CHECKLIST),
                    json,
                    invocation.cwd,
                    this.stageOf(args),
                ),
            );
            return true;
        }
        if (binName === 'wp-recover-review') {
            const args = this.parse(
                invocation,
                new CliUsage(
                    'wp-recover-review',
                    'Validate original published review state; --apply restores it without old build approval.',
                    [
                        new CliFlag('--from', 'Original review directory', true),
                        new CliFlag(PR, 'Existing PR number', true),
                        new CliFlag('--apply', 'Restore validated historical state'),
                        new CliFlag(
                            '--migrate-selection',
                            'Verify original briefing and Git configuration for a legacy single-round selection; preserves original receipt.',
                        ),
                    ],
                ),
            );
            await this.app.recoverReview(
                new RecoverReviewOptions(
                    args.value('--from'),
                    args.value(PR),
                    args.has('--apply'),
                    invocation.cwd,
                    args.has('--migrate-selection'),
                ),
            );
            return true;
        }
        if (binName === 'wp-write-review-fixes') {
            const args = this.parse(invocation, this.writeReviewFixesUsage());
            const json = this.writeReviewFixesInput.read(args.value(FILE), invocation.stdin);
            await this.app.writeReviewFixes(
                new WriteReviewFixesOptions(json, invocation.cwd, this.stageOf(args)),
            );
            return true;
        }
        return false;
    }

    private parse(invocation: PrGateCliInvocation, usage: CliUsage): CliArgSet {
        return new CliArgs().parseArgs(invocation.argv, usage);
    }

    /**
     * The REQUIRED `<tracker> <number>` (or `none`) of a command that builds (#1491), parsed BEFORE the
     * command touches anything — a missing or malformed pair refuses with the lines to type.
     */
    private ticketOf(invocation: PrGateCliInvocation, usage: CliUsage): WorkTicket {
        return this.workTicketArgs.parse(usage.command, this.parse(invocation, usage).positionals);
    }

    /**
     * (#1508) `--priority NORMAL|HIGH|HOTFIX|EMERGENCY`, NORMAL when absent; a misspelling refuses naming the four
     * words. (#1584) HOTFIX is refused HERE unless `cwd` is on a `/hotfix/` branch, and (#1516) EMERGENCY asks "are you
     * a human?" on the terminal HERE — both before the command touches anything.
     */
    private async priorityOf(args: CliArgSet, command: string, cwd: string): Promise<QueuePriority> {
        const level = this.escalation.parse(args.has(PRIORITY) ? args.value(PRIORITY) : '', command);
        const high = `${command} ${PRIORITY} ${QueuePriority.HIGH}`;
        this.escalation.requireHotfixBranch(level, cwd, `\`${command} ${PRIORITY} ${level}\``, `Run \`${high}\``);
        await this.escalation.confirm(level, `${command} ${PRIORITY} ${level}`, high);
        return level;
    }

    private async noArgs(
        invocation: PrGateCliInvocation,
        usage: CliUsage,
        action: () => Promise<void>,
    ): Promise<void> {
        this.parse(invocation, usage);
        await action();
    }

    private buildUsage(): CliUsage {
        return new CliUsage(
            'wp-build',
            'Run this repo`s configured build (commands.pr-gate.buildCommand) — the same command the PR gate runs — ' +
                'or, after `--`, your own nx or vitest command through the same build daemon and build.log.',
            [this.priorityFlag()],
            TICKET_POSITIONALS,
            new CliPositional(
                '<command>',
                'An nx or vitest command to run INSTEAD of the configured build, verbatim (e.g. -- nx run <project>:ci). ' +
                    'A `nx affected` with no --base gets the configured build\'s fork-point base and --head=HEAD added, ' +
                    'and the run says so. A scoped run never counts as the PR gate\'s verification.',
            ),
        );
    }

    private buildQueueUsage(): CliUsage {
        return new CliUsage(
            'wp-build-queue',
            'Show the machine-wide build daemon\'s view: running builds with their wait time, build time and ' +
                'memory, then the waiting line in order, the memory band and why the next build is not admitted.',
            [
                new CliFlag(
                    RELEASE,
                    'Free the slot of a build that died without finishing: write its DONE-FAIL row (reason=released) and ' +
                        'refresh the status file. Refused for a build that is still running.',
                    true,
                ),
                new CliFlag(
                    PRIORITY,
                    'Re-level ONE waiting build or deploy: `--priority <id> <LEVEL>`, the id (or a unique prefix) then ' +
                        'NORMAL | HIGH | HOTFIX | EMERGENCY. HIGH goes to the front of the line; HOTFIX is admitted on the ' +
                        'next decision past the memory marks, pre-empting the newest running builds when its slots are ' +
                        'not free; EMERGENCY is admitted on the next decision past the memory marks and the slots. HIGH ' +
                        'is open to anyone, agents included; HOTFIX too, for an entry on a /hotfix/ branch only; ' +
                        'EMERGENCY asks "are you a human?" on the terminal first.',
                    true,
                ),
            ],
            [new CliPositional('<LEVEL>', 'With --priority: NORMAL, HIGH, HOTFIX or EMERGENCY.')],
        );
    }

    /** (#1508) The one `--priority` flag of every command that builds. */
    private priorityFlag(): CliFlag {
        return new CliFlag(
            PRIORITY,
            'NORMAL (default), HIGH, HOTFIX or EMERGENCY. HIGH (anyone, agents included) waits at the front of the build ' +
                'daemon\'s line; HOTFIX (anyone, agents included, from a /hotfix/ branch only) starts at once past the ' +
                'memory marks, pre-empting the newest running builds when no slot is free, and raises a desktop alert; ' +
                'EMERGENCY asks "are you a human?" on the terminal, then starts at once past the memory marks and the ' +
                'slots, and raises a desktop alert.',
            true,
        );
    }

    private finishUpsertUsage(): CliUsage {
        return new CliUsage(
            'wp-finish-upsert-pr',
            'Finalize the merge, run the authoritative build gate, render the dashboard, and create/update the PR.',
            [this.priorityFlag()],
            TICKET_POSITIONALS,
        );
    }
    private humanPostUsage(): CliUsage {
        return new CliUsage(
            'wp-human-post-pr',
            'Interactively attest that a human is posting the current clean, current-main feature branch.',
            [],
            TICKET_POSITIONALS,
        );
    }
    private hotfixUsage(): CliUsage {
        return new CliUsage(
            'wp-upsert-hotfix-pr',
            'Publish the current /hotfix/ branch through the hotfix gate.',
            [
                new CliFlag(
                    '--emergency',
                    'Scoped operator recovery: page | deliver | restore | complete. All normal gates are SKIPPED.',
                    true,
                ),
                new CliFlag('--base', 'Deployed commit for the HOTFIX PAGE.', true),
                new CliFlag(
                    '--authorization',
                    'Authorization downloaded by the explicit HOTFIX PAGE action.',
                    true,
                ),
                new CliFlag('--delivery', 'Verified delivery evidence URL when restoring.', true),
                new CliFlag(
                    '--follow-up',
                    'Independent post-delivery review/fix PR URL when restoring.',
                    true,
                ),
            ],
            TICKET_POSITIONALS,
        );
    }
    private startUpsertUsage(): CliUsage {
        return new CliUsage(
            'wp-start-upsert-pr',
            'Update from main and hand off the PR review stage.',
        );
    }
    private startUpdateUsage(): CliUsage {
        return new CliUsage(
            'wp-start-update',
            '3-point squash-update this feature branch from main (no PR).',
        );
    }
    private finishUpdateUsage(): CliUsage {
        return new CliUsage(
            'wp-finish-update',
            'Validate + finalize a resolved 3-point merge (no PR).',
        );
    }
    private startWorkUsage(): CliUsage {
        return new CliUsage(
            'wp-start-work',
            'Start a piece of work: create (or rename a harness worktree-agent-* branch to) the branch, record it ' +
                'against its ticket, log the START, and print this repo\'s commands.start-work prompts. Under ' +
                'commands.start-work.maxDesignRounds ≥ 1 it is the only way to create a branch, and a ticket is required.',
            [
                new CliFlag(BRANCH, 'REQUIRED. The full name of the branch this work happens on.', true),
                new CliFlag(KIND, 'REQUIRED. bug | feature — selects which commands.start-work prompt is printed.', true),
                new CliFlag(ADOPT, 'Record a branch that already has commits straight into IMPLEMENT.'),
                new CliFlag(WORKTREE, 'An ABSOLUTE directory: create the branch in a new worktree there (Codex).', true),
            ],
            TICKET_POSITIONALS,
        );
    }
    private syncMainUsage(): CliUsage {
        return new CliUsage(
            'wp-sync-main',
            'Go to main, fast-forward it, reap dead worktrees and branches, and sweep orphan directories.',
        );
    }
    private checkPrUsage(): CliUsage {
        return new CliUsage(
            'wp-check-pr',
            'CI check: verify this PR was created through the webpieces gated flow (valid gate token).',
        );
    }
    private reviewUpsertUsage(): CliUsage {
        return new CliUsage(
            'wp-review-upsert-pr',
            'Validate the merge, build, extract the diff, and brief required reviewers.',
            [this.priorityFlag()],
            TICKET_POSITIONALS,
        );
    }
    private awaitReviewsUsage(): CliUsage {
        return new CliUsage('wp-await-reviews', 'Block until every reviewer verdict has landed.');
    }

    private landUsage(): CliUsage {
        return new CliUsage(
            'wp-land-pr',
            'Squash-merge a PR into main with its description as the commit body.',
            [new CliFlag(PR, 'The PR number to land.', true)],
        );
    }

    private startPushDevUsage(): CliUsage {
        return new CliUsage(
            'wp-start-push-dev',
            'Dev-deploy stage 1: 3-point merge this branch from origin/main, only if it is behind it.',
        );
    }

    private buildPushDevUsage(): CliUsage {
        return new CliUsage(
            'wp-build-push-dev',
            'Dev-deploy stage 2: build the branch against main (commands.pr-gate.buildCommand, code rules ON), then merge origin/dev into a throwaway branch, pnpm install, run commands.push-dev.buildCommand (compile + tests only), and record the copy to publish. Conflicts caused only by copies already on main take your side automatically; re-run it to continue after resolving any other conflict.',
            [new CliFlag(ABORT, 'Throw a conflict resolution in progress away.')],
            TICKET_POSITIONALS,
        );
    }

    private finishPushDevUsage(): CliUsage {
        return new CliUsage(
            'wp-finish-push-dev',
            'Dev-deploy stage 3: publish the copy wp-build-push-dev verified as a disposable dev copy.',
            [
                new CliFlag(LIST, 'List published dev copies.'),
                new CliFlag(
                    REMOVE,
                    "Delete this branch's dev copy, then push the <removeNamespace>/<branch> marker" +
                        ' (default dev-remove) that triggers the dev rebuild.',
                ),
            ],
        );
    }

    private awaitChecksUsage(): CliUsage {
        return new CliUsage('wp-await-checks', 'Block until checks on one PR stop running.', [
            new CliFlag(PR, 'REQUIRED. The PR number to wait on.', true),
        ]);
    }

    private writeReviewUsage(): CliUsage {
        return new CliUsage('wp-write-review', 'Submit one reviewer verdict for one checklist.', [
            new CliFlag(CHECKLIST, 'REQUIRED. The checklist id.', true),
            new CliFlag(FILE, 'The verdict JSON file. Omit to read stdin.', true),
            new CliFlag(CHECK, 'Only check whether this checklist may still be reviewed.'),
            this.stageFlag(),
        ]);
    }

    private writeReviewFixesUsage(): CliUsage {
        return new CliUsage(
            'wp-write-review-fixes',
            'Record the coordinator response to red findings.',
            [new CliFlag(FILE, 'JSON file. Omit to read stdin.', true), this.stageFlag()],
        );
    }

    private stageFlag(): CliFlag {
        return new CliFlag(STAGE, '`design` for a design review (wp-review-design); omit for the PR review.', true);
    }

    /** `--stage design` → the design review; absent → the PR flow's stage ②; anything else refuses. */
    private stageOf(args: CliArgSet): ReviewStageName {
        if (!args.has(STAGE)) return PR_STAGE;
        if (args.value(STAGE) === DESIGN_STAGE) return DESIGN_STAGE;
        throw new CliExitError(2, `${STAGE} takes exactly one value, \`${DESIGN_STAGE}\` (got \`${args.value(STAGE)}\`). Omit it for the PR review.`);
    }

    private designUsage(binName: string): CliUsage {
        const what = binName === 'wp-review-design'
            ? 'Review this work\'s design.json before any code is written: skip straight to IMPLEMENT below ' +
                'commands.start-work.designReviewMinFiles, otherwise brief the design checklists that match its declared paths.'
            : 'Judge the design review\'s verdicts; when none blocks, render design.md and move the work to IMPLEMENT.';
        return new CliUsage(binName, what, [], TICKET_POSITIONALS);
    }
}
