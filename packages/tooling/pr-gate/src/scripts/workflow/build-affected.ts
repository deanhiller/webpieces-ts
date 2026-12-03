import {
    loadAndValidate, CliExitError, DEFAULT_BUILD_COMMAND, BuildsLog, BuildTermination, BuildTicket, BuildQueue,
    REASON_NOT_STARTED,
    HomeConfigService, HOTFIX_BUILD_COMMAND, QueuePlace, QueueRequest, QUEUE_PLACE_HOTFIX_FIRST, QUEUE_PLACE_SKIP,
} from '@webpieces/rules-config';
import { BranchIdentity } from '@webpieces/repo-workflow-core';
import { MachineApi } from '@webpieces/tooling-common';
import { injectable, bindingScopeValues } from 'inversify';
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
    // WHERE this build goes in the machine-wide build queue (#1474) — QUEUE_PLACE_FIFO for every ordinary
    // build, QUEUE_PLACE_HOTFIX_FIRST for wp-upsert-hotfix-pr, QUEUE_PLACE_SKIP for `wp-build --force`.
    // Required, with no default, for the same reason as `stage`: a hotfix that silently queued FIFO is
    // exactly the miss a default would hide. Inert while the queue is off (HomeConfig.buildQueue).
    queuePlace: QueuePlace;
    // The ticket this build is for (#1491): it names the build's processes `wp-<tracker>-<number>` and is
    // recorded as `ticket=` on its ledger rows. Required, with no default — the caller's own args.
    ticket: WorkTicket;

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        label: string, rerunCommand: string, failureHeadline: string, stage: string, queuePlace: QueuePlace,
        ticket: WorkTicket,
    ) {
        this.ticket = ticket;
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
        private readonly buildQueue: BuildQueue,
        private readonly homeConfig: HomeConfigService,
        private readonly machine: MachineApi,
        private readonly processName: BuildProcessName,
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
        return this.run(repoRoot, this.resolveBuildCommand(repoRoot), opts, false);
    }

    /** The human escape hatch uses the same gate but follows build.log on the terminal while it runs. */
    async runBuildGateStreaming(repoRoot: string, opts: BuildGateOptions): Promise<void> {
        return this.run(repoRoot, this.resolveBuildCommand(repoRoot), opts, true);
    }

    /**
     * The same gate — log file, heartbeat, ledger rows, failure rendering — for a command the CALLER
     * resolved. Used only by the dev build (#1397), whose command is `commands.push-dev.buildCommand` and
     * has no default (DevBuild owns that read and its refusal). Everything after the command is shared,
     * so a dev build fails exactly the way `wp-build` does.
     */
    async runBuildGateWith(repoRoot: string, buildCommand: string, opts: BuildGateOptions): Promise<void> {
        return this.run(repoRoot, buildCommand, opts, false);
    }

    private async run(repoRoot: string, buildCommand: string, opts: BuildGateOptions, stream: boolean): Promise<void> {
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
        // THE MACHINE-WIDE BUILD QUEUE (#1474) — only when `experimental.maxConcurrentBuilds` is set in
        // ~/.webpieces/config.json. Off, this is the exact path it always was: one START row, no wait, no
        // queue file touched. On, the build waits here for a slot (nothing refuses), and its START carries
        // `waited=` so the wait is never counted in `took=`.
        const config = this.homeConfig.load(this.machine.homeDir());
        const queued = config.buildQueue && opts.queuePlace !== QUEUE_PLACE_SKIP;
        const ticket: BuildTicket = queued
            ? this.buildsLog.reserve(opts.stage, repoRoot, opts.ticket.label)
            : this.buildsLog.start(opts.stage, repoRoot, opts.ticket.label);
        let preamble = '';
        // Stays this only when something threw BEFORE the build command ran (the queue, the spawn), so the
        // DONE row then says `reason=not-started` rather than blaming a build that never existed.
        let termination = new BuildTermination(1, null, REASON_NOT_STARTED);
        // webpieces-disable no-unmanaged-exceptions -- chokepoint: the DONE row must be written, and the queue
        // slot given back, whether the build passed, failed, or the spawn itself blew up; the throw is
        // re-raised untouched below
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            if (queued) {
                // No limits in the request (#1482): the queue re-reads them from ~/.webpieces/config.json
                // under its lock on every poll, so an edit reaches a build that is already waiting.
                const slot = await this.buildQueue.acquire(
                    new QueueRequest(ticket, repoRoot, opts.queuePlace === QUEUE_PLACE_HOTFIX_FIRST, logPath),
                    (text: string): void => this.stageConsole.say(text));
                this.buildsLog.startAfterWait(ticket, repoRoot, slot.waitedMs);
                preamble = slot.summary;
            }
            // Named `wp-<tracker>-<number>` in Activity Monitor (#1491; `wp-<repo>` for `none`) — or, when the
            // link cannot be made, plain node and one line saying so. Resolved AFTER the queue wait, so a node
            // upgrade mid-wait is still linked.
            const environment = this.processName.environmentFor(repoRoot, opts.ticket, process.env);
            if (environment.notice !== '') this.stageConsole.say(`${environment.notice}\n`);
            termination = stream
                ? await this.buildLog.runStreaming(repoRoot, buildCommand, logPath, preamble, environment.env)
                : await this.buildLog.run(repoRoot, buildCommand, logPath, preamble, environment.env);
        } finally {
            // The build's memory samples become ONE number, `peakMb=` on the DONE row (#1482), before it is written.
            if (queued) this.buildQueue.endSampling(ticket);
            this.buildsLog.finish(ticket, termination);
            if (queued) await this.buildQueue.release(ticket.id);
        }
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
