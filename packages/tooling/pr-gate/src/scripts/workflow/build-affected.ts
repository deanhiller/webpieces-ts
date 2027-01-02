import {
    loadAndValidate, CliExitError, DEFAULT_BUILD_COMMAND, BuildsLog, BuildTermination, BuildTicket,
    HOTFIX_BUILD_COMMAND, QueuedPlacement, REASON_NOT_STARTED, REASON_PREEMPTED, WorkSize,
} from '@webpieces/rules-config';
import { BranchIdentity } from '@webpieces/repo-workflow-core';
import { injectable, bindingScopeValues } from 'inversify';
import { BuildDaemonClient, DaemonBuildRequest, DaemonLease } from '../buildd/build-daemon-client';
import { QueuePriority, WORK_KIND_BUILD, WorkPricing } from '../buildd/build-daemon-protocol';
import { PriorityEscalation } from '../buildd/priority-escalation';
import { BuildGateLog } from './build-gate-log';
import { BuildProcessName } from './build-process-name';
import { StageOutputLog } from './stage-output-log';
import { WorkTicket } from './work-ticket';

// Single source of truth for RUNNING the build gate. `wp-start-upsert-pr` runs NO build; stage ②
// (`wp-review-upsert-pr`) runs it authoritatively before any reviewer is spawned, and stage ③
// (`wp-finish-upsert-pr`) re-runs it only when HEAD has moved since. nx `affected` only rebuilds
// changed projects. The fallback command itself lives in @webpieces/rules-config as
// DEFAULT_BUILD_COMMAND — whole-repo-build-guard prints the same string, and one definition is what
// keeps the refusal message naming the build that actually runs.

/** Where a build waits in the build daemon's line (#1495). */
export const QUEUE_PLACE_FIFO = 'FIFO';
/** `wp-upsert-hotfix-pr`: ahead of every ordinary waiter (still behind a pre-empted build, still in the band). */
export const QUEUE_PLACE_HOTFIX_FIRST = 'HOTFIX_FIRST';
export type QueuePlace = typeof QUEUE_PLACE_FIFO | typeof QUEUE_PLACE_HOTFIX_FIRST;

/**
 * The caller-supplied framing for the build gate (label, re-run command, failure headline, stage id). Kept
 * as a parameter object so runBuildGate stays agnostic of who invokes it. A class (not an object literal)
 * per the codebase's data-structure convention.
 */
export class BuildGateOptions {
    label: string; // section header shown above the gate
    rerunCommand: string; // command the AI re-runs after fixing the build
    failureHeadline: string; // first line printed on failure
    // WHICH stage's gate this is — REVIEW_STAGE, FINISH_STAGE or BUILD_STAGE. Required, with no default:
    // it decides the captured log's filename, and a default would silently make two stages share one file.
    stage: string;
    // WHERE this build waits in the build daemon's line (#1495) — QUEUE_PLACE_FIFO for every ordinary
    // build, QUEUE_PLACE_HOTFIX_FIRST for wp-upsert-hotfix-pr. Required, with no default, for the same reason
    // as `stage`: a hotfix that silently queued FIFO is exactly the miss a default would hide.
    queuePlace: QueuePlace;
    // (#1508) `--priority NORMAL|HIGH|HOTFIX|EMERGENCY` — NORMAL from every caller that has no flag. EMERGENCY arrives
    // here only after a human typed `human` at the CLI's prompt (#1516), HOTFIX only after the CLI checked the
    // `/hotfix/` branch (#1584). Required, with no default, like `queuePlace`.
    priority: QueuePriority;
    // The ticket this build is for (#1491): it names the build's processes `wp-<tracker>-<number>` and is
    // recorded as `ticket=` on its ledger rows. Required, with no default — the caller's own args.
    ticket: WorkTicket;

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        label: string, rerunCommand: string, failureHeadline: string, stage: string, queuePlace: QueuePlace,
        ticket: WorkTicket, priority: QueuePriority,
    ) {
        this.ticket = ticket;
        this.priority = priority;
        this.label = label;
        this.rerunCommand = rerunCommand;
        this.failureHeadline = failureHeadline;
        this.stage = stage;
        this.queuePlace = queuePlace;
    }
}

/** Runs the authoritative nx-affected build gate for wp-review-upsert-pr and wp-finish-upsert-pr. */
@injectable(bindingScopeValues.Singleton)
export class BuildAffected {
    constructor(
        private readonly buildLog: BuildGateLog,
        private readonly buildsLog: BuildsLog,
        private readonly stageConsole: StageOutputLog,
        private readonly branchIdentity: BranchIdentity,
        private readonly daemon: BuildDaemonClient,
        private readonly processName: BuildProcessName,
        private readonly escalation: PriorityEscalation,
    ) {}

    /**
     * Resolve the exact build command this gate will run: the project's configured
     * PrGateConfig.buildCommand, or the default affected-ci command when none is set.
     */
    resolveBuildCommand(repoRoot: string): string {
        if (this.branchIdentity.isHotfix()) return HOTFIX_BUILD_COMMAND;
        const configured = loadAndValidate(repoRoot).prGate.buildCommand;
        return configured !== undefined && configured.trim() !== ''
            ? configured
            : DEFAULT_BUILD_COMMAND;
    }

    /**
     * Run the configured build gate with consistent framing, throwing CliExitError(buildCode) on
     * failure so the bin's main()/runMain owns the exit. THE single source of truth for running a build:
     * wp-build, wp-review-upsert-pr and wp-finish-upsert-pr all call THIS (only the BuildGateOptions
     * differ), and there is no other way to reach the spawn.
     *
     * ─── EVERY BUILD ON THIS MACHINE IS LEDGERED FROM HERE ───────────────────────────────────────────
     * A START row goes into `~/.webpieces/builds.log` before the spawn and a DONE row after it, in a
     * `finally` so a throw on the failure path still closes the pair. `opts.stage` — `build` | `review` |
     * `finish` — IS the caller id the row records; there is deliberately no second `caller` field, since
     * two spellings of one fact is the shim `.claude/rules/no-backwards-compat.md` rejects.
     *
     * The ledger is best-effort by construction (see BuildsLog): it can never throw, so no build can die
     * because a log file was busy.
     */
    async runBuildGate(repoRoot: string, opts: BuildGateOptions): Promise<void> {
        return this.run(repoRoot, this.resolveBuildCommand(repoRoot), opts, false, '');
    }

    /** The human escape hatch uses the same gate but follows build.log on the terminal while it runs. */
    async runBuildGateStreaming(repoRoot: string, opts: BuildGateOptions): Promise<void> {
        return this.run(repoRoot, this.resolveBuildCommand(repoRoot), opts, true, '');
    }

    /**
     * The same gate — log file, heartbeat, ledger rows, failure rendering — for a command the CALLER
     * resolved. Used only by the dev build (#1397), whose command is `commands.push-dev.buildCommand` and
     * has no default (DevBuild owns that read and its refusal). Everything after the command is shared,
     * so a dev build fails exactly the way `wp-build` does.
     */
    async runBuildGateWith(repoRoot: string, buildCommand: string, opts: BuildGateOptions): Promise<void> {
        return this.run(repoRoot, buildCommand, opts, false, '');
    }

    /**
     * `wp-build <tracker> <number> -- <command>` (#1577): the agent's own nx/vitest command, resolved by
     * ScopedBuildCommand, through the SAME gate — daemon admission, process name, ledger rows, and the same
     * `build.log` / `.bak`. `notice` is printed right under the command line, so a reader sees what
     * webpieces added to the command (the fork-point base) before the build starts.
     */
    async runScopedBuildGate(repoRoot: string, buildCommand: string, notice: string, opts: BuildGateOptions): Promise<void> {
        return this.run(repoRoot, buildCommand, opts, false, notice);
    }

    // eslint-disable-next-line @typescript-eslint/max-params
    private async run(
        repoRoot: string, buildCommand: string, opts: BuildGateOptions, stream: boolean, notice: string,
    ): Promise<void> {
        // TWO lines on the happy path — the command, then the result. The old framing spent a banner and a
        // paragraph explaining how to reproduce a build that was about to pass anyway; that explanation is
        // only useful when the build FAILS, so it now lives solely on the failure path below.
        //
        // `say`, so it survives a stage that is capturing its own console (see StageOutputLog): the
        // command being run and the result of running it are exactly what a caller watching a long build
        // needs to see live.
        //
        // The log's path goes out FIRST, before the command line and before any work (issue #1393): for
        // `wp-build` it is the very first line on stdout, so a caller that backgrounds the build, or whose
        // harness captures the console into a file of its own, already knows which file to read.
        const logPath = await this.buildLog.pathFor(repoRoot, opts.stage);
        this.stageConsole.say(this.buildLog.startLine(logPath));
        this.stageConsole.say(`\n${opts.label}: ${buildCommand}\n`);
        if (notice !== '') this.stageConsole.say(`${notice}\n`);
        const say = (text: string): void => this.stageConsole.say(text);
        const termination = await this.runAdmitted(repoRoot, buildCommand, logPath, stream, opts, say);
        const buildCode =
            termination.code === null || termination.signal !== null ? 1 : termination.code;
        if (buildCode !== 0) {
            throw new CliExitError(
                buildCode,
                this.failureText(opts, buildCommand, logPath, termination),
            );
        }
        this.stageConsole.say(this.buildLog.successMessage(logPath));
    }

    /**
     * THE BUILD DAEMON (#1495). Every build waits here until `wp-buildd` admits it (an EMERGENCY or HOTFIX one at once,
     * #1508, #1584) —
     * and if no daemon can be started or reached it FAILS rather than running unqueued. The build stays this
     * process's child; the daemon only decides. When the daemon pre-empts it, the build is stopped, its DONE
     * row says `reason=preempted`, and it waits again (first in line) under a fresh ticket.
     */
    // eslint-disable-next-line @typescript-eslint/max-params
    private async runAdmitted(
        repoRoot: string, buildCommand: string, logPath: string, stream: boolean, opts: BuildGateOptions,
        say: (text: string) => void,
    ): Promise<BuildTermination> {
        const attested = this.escalation.attestedFor(opts.priority);
        const size = new WorkSize(WORK_KIND_BUILD, new WorkPricing().weightOf(WORK_KIND_BUILD), opts.priority, attested);
        let ticket = this.buildsLog.reserve(opts.stage, repoRoot, opts.ticket.label, size);
        const request = new DaemonBuildRequest(ticket.id, repoRoot, ticket.repo, opts.stage,
            opts.queuePlace === QUEUE_PLACE_HOTFIX_FIRST, opts.ticket.label, WORK_KIND_BUILD, opts.priority, attested);
        let lease: DaemonLease | null = null;
        let termination = new BuildTermination(1, null, REASON_NOT_STARTED);
        // webpieces-disable no-unmanaged-exceptions -- chokepoint: the slot is given back to the daemon and the DONE
        // row written whether the build passed, failed or never started; the throw is re-raised untouched
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            lease = await this.daemon.acquire(request, say);
            const current = (): BuildTicket => ticket;
            lease.onQueued((placement: QueuedPlacement): void => this.buildsLog.queued(current(), repoRoot, placement));
            for (;;) {
                const waitedMs = await lease.admitted();
                this.buildsLog.startAfterWait(ticket, repoRoot, waitedMs);
                const controller = new AbortController();
                lease.onPreempt((): void => controller.abort());
                const preamble = waitedMs >= 1000
                    ? `Waited ${String(Math.round(waitedMs / 1000))}s for the build daemon to admit this build.\n` : '';
                termination = await this.spawn(
                    repoRoot, buildCommand, logPath, stream, opts.ticket, preamble, controller.signal);
                if (!lease.takePreempted()) return termination;
                this.buildsLog.finish(ticket, new BuildTermination(termination.code, termination.signal, REASON_PREEMPTED));
                ticket = this.buildsLog.reserve(opts.stage, repoRoot, opts.ticket.label, size);
                termination = new BuildTermination(1, null, REASON_NOT_STARTED);
            }
        } finally {
            // The daemon's observed process-tree peak becomes `peakMb=` on the DONE row.
            if (lease !== null) ticket.peakMb = await this.daemon.release(lease);
            this.buildsLog.finish(ticket, termination);
        }
    }

    // The spawn: named `wp-<tracker>-<number>` in Activity Monitor (#1491; `wp-<repo>` for `none`) — or, when
    // the link cannot be made, plain node and one line saying so — resolved AFTER the wait, so a node upgrade
    // mid-wait is still linked.
    // eslint-disable-next-line @typescript-eslint/max-params
    private async spawn(
        repoRoot: string, buildCommand: string, logPath: string, stream: boolean, workTicket: WorkTicket,
        preamble: string, signal: AbortSignal | null,
    ): Promise<BuildTermination> {
        const environment = this.processName.environmentFor(repoRoot, workTicket, process.env);
        if (environment.notice !== '') this.stageConsole.say(`${environment.notice}\n`);
        return stream
            ? this.buildLog.runStreaming(repoRoot, buildCommand, logPath, preamble, environment.env, signal)
            : this.buildLog.run(repoRoot, buildCommand, logPath, preamble, environment.env, signal);
    }

    /**
     * The failure text: this gate's own headline, then the pointer at the log the build already wrote.
     *
     * There is no second, streamed variant any more. Capturing used to be behind an EXPERIMENTAL
     * machine-local opt-in, which meant the refusal an agent read depended on a file almost nobody had —
     * and the un-captured branch's advice was "run the build again yourself", which is the single most
     * expensive thing an agent can be told. Reading a FILE is now the only answer this gate gives.
     */
    private failureText(
        opts: BuildGateOptions,
        buildCommand: string,
        logPath: string,
        termination: BuildTermination,
    ): string {
        return (
            `\n❌ ${opts.failureHeadline}\n` +
            this.buildLog.failureMessage(buildCommand, logPath, termination) +
            `Fix what that log shows, then re-run ${opts.rerunCommand}.\n`
        );
    }
}
