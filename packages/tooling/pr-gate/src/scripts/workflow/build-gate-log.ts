import * as fs from 'fs';
import {
    BuildTermination,
    REASON_EXIT_CODE,
    REASON_NOT_STARTED,
    REASON_SIGNAL,
    REASON_SUCCESS,
    REASON_TASKS_FAILED,
    TerminationReason,
} from '@webpieces/rules-config';
import { gitCheckout, GitProcessApi, NativeProcessApi, ShellTerminationDto } from '@webpieces/tooling-common';
import { injectable, bindingScopeValues } from 'inversify';

import { GateLogFile } from './gate-log-file';
import { StageOutputLog } from './stage-output-log';
import { BuildLogFollower } from './build-log-follower';

// ─── Why ───────────────────────────────────────────────────────────────────────────────────────────────
// The build gate already builds everything. When the output only ever went to the CONSOLE, an agent that
// wanted a different slice of it re-ran the WHOLE BUILD to get it: one measured session spent 23.9 minutes
// across nine `nx affected` runs, five of them with NO code change in between — `| tail -50`, then
// `> /tmp/file`, then `| grep`, then `| sed -n '1100,1230p'`. ~19 minutes spent re-reading a log.
//
// So the build's output is not streamed; it is REDIRECTED, in full, to a file whose path the caller is
// handed on completion. Reading a different slice is then a `grep` of a FILE, not a second build.
//
// ─── Why a redirect and not `tee` ──────────────────────────────────────────────────────────────────────
// An earlier cut of this used `cmd 2>&1 | tee log`, to keep the terminal byte-identical. That is what
// makes the transcript expensive in the first place — an AI caller carries every line of it in context.
// The redirect keeps the console to a handful of lines (a heartbeat, then a pointer at the file), which is
// the entire productivity claim. Losing `tee` also deletes the `$?`-into-a-side-file dance it needed: in a
// pipeline the shell reports TEE's status, which is 0 whether the build passed or failed, so the status
// had to be smuggled out through a side file. With no pipe, the child's own exit code IS the answer.
//
// ─── Why async (a child that does not block, not a synchronous spawn) ──────────────────────────────────────────────────────────────
// A synchronous spawn blocks the event loop for the length of the build, so NOTHING can print while it runs — and
// a silent terminal for 3–7 minutes is indistinguishable from a hang. The heartbeat is the reason this is
// async, and it is why `run` returns a Promise and `BuildAffected.runBuildGate` is async with it.
//
// It is also the reason the heartbeat goes through `StageOutputLog.say` rather than `process.stdout` —
// stage ② and stage ③ capture their own console output to a file, and a heartbeat captured into a file is
// a heartbeat nobody can see. The 600-second watchdog that kills a silent command does not read files.

/** How often the heartbeat reports the log's size. Hardcoded: a knob here would be a knob the PR gate's
 * own build never receives, and the two must stay the same command. */
export const HEARTBEAT_MS = 10_000;

/** How many trailing log lines the failure message echoes, so the immediate cause is visible without a
 * second command. Small on purpose — the FULL log is one grep away and the message must not become the
 * transcript it exists to replace. */
export const FAILURE_TAIL_LINES = 20;

/**
 * nx's end-of-run summary heading for the tasks that FAILED. Its presence is the evidence that a non-zero,
 * unsignalled exit was a failed check (#1480) — nx returns 130 for that whenever a dependent task was left
 * unrun, which without this would read as a Ctrl-C.
 */
const NX_FAILED_TASKS = /^\s*Failed tasks:\s*$/m;

/**
 * Which stage's gate is being captured. The value decides the log FILENAME.
 */
export const REVIEW_STAGE = 'review';
export const FINISH_STAGE = 'finish';
// `wp-build`, which is not a stage of the PR flow but runs the SAME gate (BuildAffected.runBuildGate).
export const BUILD_STAGE = 'build';
// `wp-build-push-dev`'s build of the merge with dev (#1397, #1403): the SAME gate, running
// `commands.push-dev.buildCommand` instead.
export const DEV_BUILD_STAGE = 'build-dev';
// `wp-build-push-dev`'s FIRST build (#1405): `commands.pr-gate.buildCommand` on the feature branch alone,
// so the code rules judge exactly what will land on main. Named per branch + sha like the PR-flow stages,
// because it builds the feature branch, not a throwaway.
export const PUSH_DEV_MAIN_BUILD_STAGE = 'push-dev-main';

/** The fixed log names — see BuildGateLog.fileNameFor for why only the two ad-hoc builds get one. */
export const BUILD_LOG_NAME = 'build.log';
export const DEV_BUILD_LOG_NAME = 'build-dev.log';

/**
 * The heartbeat's state: the line count reported on the PREVIOUS tick, so a tick that has not moved can
 * say so. Stateful per RUN, which is why it is constructed per run rather than injected.
 *
 * `still` is the load-bearing word. A build that is linking, or waiting on a cold nx cache, produces no
 * output for minutes; without `still` the caller sees the same number twice and cannot tell a stalled
 * BUILD from a stalled REPORTER.
 */
export class BuildLogHeartbeat {
    private previous: number | null = null;

    constructor(
        private readonly files: GateLogFile,
        private readonly logPath: string,
        private readonly displayPath: string,
    ) {}

    /** One heartbeat line — `<path> size <n> lines`, plus ` still` when <n> has not moved. */
    tick(): string {
        const count = this.files.lineCount(this.logPath);
        const still = this.previous !== null && count === this.previous ? ' still' : '';
        this.previous = count;
        return `${this.displayPath} size ${count} lines${still}`;
    }
}

/**
 * Captures the build gate's full output to a file, reports progress while it runs, and renders the
 * pointer the caller is handed instead of a rebuild instruction.
 *
 * WHERE the file goes, how the previous run is kept, and what the pointer reads like are `GateLogFile`'s
 * — one mechanism, shared with the stage console log, so there is a single answer to "where is it?".
 *
 * ─── One directory, two naming schemes, one rule each ──────────────────────────────────────────────────
 * Every build log sits in `<tree>/.webpieces/logs/` (GateLogFile.logsPath — inside the checkout the
 * command ran in, a linked worktree's own root included; issue #1393).
 *   • `wp-build` (BUILD_STAGE) writes ONE fixed name, `build.log`. History comes from the rotation.
 *   • stage ② and stage ③ write `build-gate-<stage>-<branch>-<shortSha>.log`, because those two gates CAN
 *     run against one commit and a failure message from one must not be pointing at a file the other
 *     overwrote.
 * Nobody needs to type either name: the absolute path is printed as the FIRST line of the build, before
 * it starts, and again in the closing pointer.
 *
 * ─── Concurrency ───────────────────────────────────────────────────────────────────────────────────────
 * The DIRECTORY is per checkout — a linked worktree writes under its own root — so "N agents in N
 * worktrees" is safe by construction rather than by naming. The residual case is two builds in the SAME
 * worktree at once, which is already unsupported: both would be driving one git index.
 */
@injectable(bindingScopeValues.Singleton)
export class BuildGateLog {
    constructor(
        private readonly files: GateLogFile,
        private readonly stageConsole: StageOutputLog,
        private readonly git: GitProcessApi,
        private readonly processes: NativeProcessApi,
    ) {}

    /** Absolute path of the log for `stage` at the current HEAD, creating its directory. */
    pathFor(repoRoot: string, stage: string): Promise<string> {
        return this.resolvePath(repoRoot, stage);
    }

    /** The same path, and '' when no log has been WRITTEN there yet. Used by finish's skip path. */
    async existingLogFor(repoRoot: string, stage: string): Promise<string> {
        const file = await this.resolvePath(repoRoot, stage);
        return fs.existsSync(file) ? file : '';
    }

    /** `build.log` for `wp-build`; `build-dev.log` for the dev build; `build-gate-<stage>-<branch>-<shortSha>.log` for the PR-flow stages. */
    async fileNameFor(repoRoot: string, stage: string): Promise<string> {
        if (stage === BUILD_STAGE) return BUILD_LOG_NAME;
        // Fixed, like build.log: the dev build runs on a THROWAWAY branch whose name and sha say nothing
        // to the reader, and history comes from the same rotation.
        if (stage === DEV_BUILD_STAGE) return DEV_BUILD_LOG_NAME;
        const branch = this.slug(gitCheckout.branch(repoRoot) ?? '');
        const sha = this.slug(await this.gitOut(repoRoot, ['rev-parse', '--short', 'HEAD']));
        return `build-gate-${this.slug(stage)}-${branch === '' ? 'nobranch' : branch}-${sha === '' ? 'nosha' : sha}.log`;
    }

    /**
     * Run `buildCommand` with its stdout AND stderr redirected in full to `logPath`, printing a heartbeat
     * every HEARTBEAT_MS so the caller can see it is alive. Returns the BUILD's raw termination facts.
     * Nothing is truncated. Ordinary AI-facing callers do not stream; the explicitly human-attested
     * PR escape hatch may wrap this with runStreaming(), which follows the same durable file live.
     */
    // `signal` (#1495): the build daemon's pre-emption — aborting it ends the build and its whole process tree.
    // eslint-disable-next-line @typescript-eslint/max-params
    async run(
        repoRoot: string, buildCommand: string, logPath: string, preamble: string, env: NodeJS.ProcessEnv,
        signal: AbortSignal | null,
    ): Promise<BuildTermination> {
        this.files.rotate(logPath);
        const fd = fs.openSync(logPath, 'w');
        // The build daemon's line ("waited Xm Ys at position N", #1495), so a reader of this log never mistakes
        // queue time for build time. '' when the build skipped the daemon (`wp-build --force`).
        if (preamble !== '') fs.writeSync(fd, `${preamble}\n\n`);
        const heartbeat = new BuildLogHeartbeat(
            this.files,
            logPath,
            this.files.displayPath(repoRoot, logPath),
        );
        const timer = setInterval((): void => {
            this.stageConsole.say(`${heartbeat.tick()}\n`);
        }, HEARTBEAT_MS);
        // webpieces-disable no-unmanaged-exceptions -- chokepoint: the timer and the fd MUST be released
        // whatever the child does, and the exit code is returned rather than thrown so runBuildGate owns
        // the one CliExitError.
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            return this.recordTermination(await this.processes.runShellToFile(buildCommand, repoRoot, fd, env, signal), fd, logPath);
        } finally {
            clearInterval(timer);
            fs.closeSync(fd);
        }
    }

    /** Human-only variant: preserve the durable log and follow its appended bytes live. */
    // eslint-disable-next-line @typescript-eslint/max-params
    runStreaming(
        repoRoot: string,
        buildCommand: string,
        logPath: string,
        preamble: string,
        env: NodeJS.ProcessEnv,
        signal: AbortSignal | null,
    ): Promise<BuildTermination> {
        // run() synchronously rotates and opens the file before reaching its first await, so the follower
        // cannot accidentally replay the previous build that was at this path.
        const completion = this.run(repoRoot, buildCommand, logPath, preamble, env, signal);
        const follower = new BuildLogFollower(logPath, this.stageConsole);
        follower.start();
        return completion.finally((): void => follower.stop());
    }

    /** The `FullLog : <path>` line printed before the build starts — see GateLogFile.startLine. */
    startLine(logPath: string): string {
        return this.files.startLine(logPath);
    }

    /**
     * The success summary: the caller is told WHERE the full output is, not handed the output.
     */
    successMessage(logPath: string): string {
        return `\nBuild success\n${this.files.pointer(logPath)}`;
    }

    /**
     * The ENTIRE message the caller gets on a failed build. It names the log, echoes the last
     * FAILURE_TAIL_LINES lines so the immediate cause needs no second command, and forbids the rebuild
     * this whole file exists to prevent.
     *
     * The last sentence is not filler. If the log holds no visible failure then something upstream is wrong
     * (a runner that died without printing, a truncated redirect), and the worst possible response is an
     * agent guessing or rebuilding — so it is told to surface the contradiction to the human and stop.
     */
    failureMessage(buildCommand: string, logPath: string, termination: BuildTermination): string {
        return (
            `\nBuild Failed: ${buildCommand}\n${this.files.pointer(logPath)}\n` +
            `${this.terminationRecord(termination)}\n` +
            `Last ${FAILURE_TAIL_LINES} lines of that log:\n${this.files.tail(logPath, FAILURE_TAIL_LINES)}\n` +
            `Read that FILE for the failures. Do NOT re-run the build to see them.\n` +
            `If you do not see failures in that log, report that to the user and stop.\n`
        );
    }

    // The child's close code AND signal. A command that never starts (a shell that is missing, a cwd that
    // vanished) fails CLOSED to 1 — calling a build that never ran green is the one outcome that must be
    // impossible — and the reason is APPENDED TO THE LOG, so the failure message's pointer still leads to
    // it rather than to an empty file.
    private recordTermination(ended: ShellTerminationDto, fd: number, logPath: string): BuildTermination {
        if (ended.startError !== null) {
            fs.writeSync(fd, `\nThe build command could not be started: ${ended.startError}\n`);
            return new BuildTermination(1, null, REASON_NOT_STARTED);
        }
        const termination = new BuildTermination(ended.code, ended.signal, this.reasonFor(ended, logPath));
        if (ended.code === null || ended.signal !== null)
            fs.writeSync(fd, `\n${this.terminationRecord(termination)}\n`);
        return termination;
    }

    // WHY it ended, from evidence rather than from the number (#1480). Only a delivered signal means
    // "interrupted"; an unsignalled non-zero exit whose log carries nx's `Failed tasks:` block is a failed
    // check, whatever code nx chose for it. The log is read once, after the child has closed it.
    private reasonFor(ended: ShellTerminationDto, logPath: string): TerminationReason {
        if (ended.signal !== null) return REASON_SIGNAL;
        if (ended.code === 0) return REASON_SUCCESS;
        if (ended.code !== null && NX_FAILED_TASKS.test(fs.readFileSync(logPath, 'utf8'))) return REASON_TASKS_FAILED;
        return REASON_EXIT_CODE;
    }

    /** One stable, human-readable spelling shared by the FullLog and the immediate failure output. */
    private terminationRecord(termination: BuildTermination): string {
        const code = termination.code === null ? 'null' : String(termination.code);
        const signal = termination.signal === null ? 'none' : termination.signal;
        return `Build process termination: exit code ${code}; signal ${signal}; reason ${termination.reason}.`;
    }

    private async resolvePath(repoRoot: string, stage: string): Promise<string> {
        return this.files.logsPath(repoRoot, await this.fileNameFor(repoRoot, stage));
    }

    // Anything that is not a filename-safe character becomes '-', so `dean/feat` cannot create directories.
    private slug(value: string): string {
        return value.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
    }

    // One local git read. Fails SOFT to '' — a missing branch/sha degrades the FILENAME, and degrading a
    // filename may never be the reason a build gate does not run.
    private async gitOut(repoRoot: string, args: string[]): Promise<string> {
        const result = await this.git.run(['-C', repoRoot, ...args]);
        if (!result.ok) return '';
        return result.stdout.trim();
    }
}
