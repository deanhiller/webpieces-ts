import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { injectable, bindingScopeValues } from 'inversify';

import { DotWebpieces, gitCheckout, MachineApi, MemorySampleDto } from '@webpieces/tooling-common';
import { HOME_CONFIG_DIR } from './home-config';
import { toError } from '@webpieces/tooling-common/to-error';
import { BuildTicket, WorkSize } from './build-ticket';
import { BuildsLogLock, QuietFs } from './builds-log-lock';

/**
 * `~/.webpieces/builds.log` — the MACHINE-WIDE, append-only ledger of every build this box has started.
 *
 * ─── WHY THIS ONE FILE LIVES OUTSIDE THE REPO ─────────────────────────────────────────────────────────
 * `no-machine-global-state.spec.ts` records the standing rule: webpieces writes state under
 * `{repo}/.webpieces` and nowhere else. This is the ONE carve-out, and the argument is written out in
 * `decisions/0006-the-build-ledger-is-machine-global.md`. In short:
 *
 *   • The FACT is machine-scoped. "How many builds are burning this box's CPU right now" is not a
 *     property of any repo; it is a property of the machine. A per-repo ledger cannot answer it — every
 *     linked worktree has its OWN `.webpieces/`, so it would be blind to the sibling worktree it is
 *     actually contending with, never mind the four other repos on the disk.
 *   • It is NOT A CACHE. The retired `PrBodyStore` that the no-machine-global rule was written for was a
 *     local copy of a fact GitHub owned, so it could be stale, missing, or on the wrong computer. There
 *     is no remote copy of this. The file IS the fact.
 *   • Its key is an ABSOLUTE LOCAL PATH, which is stable precisely because it never leaves the machine —
 *     the instability that killed `PrBodyStore`'s `<host>/<owner>/<repo>` key cannot arise here.
 *
 * ─── WHY IT IS SAFE TO WRITE CONCURRENTLY ─────────────────────────────────────────────────────────────
 * Rows are deliberately kept under `MAX_ROW_BYTES` (512, macOS `PIPE_BUF`). A single `O_APPEND`
 * `write(2)` at or below that size is indivisible, so two builds appending at the same instant cannot
 * interleave halves of a line. The lock is therefore belt-and-braces for the APPEND and genuinely
 * load-bearing for ROTATION, where a rename-and-reopen really does race.
 *
 * ─── IT MAY NEVER FAIL A BUILD ────────────────────────────────────────────────────────────────────────
 * Every method here is best-effort and swallows its own errors. A build must never die because a log
 * file was busy, unwritable, or on a full disk. Lock acquisition retries and then gives up and appends
 * anyway — which the row-size invariant above makes safe.
 */
export const BUILDS_LOG_FILE = 'builds.log';
export const BUILDS_LOCK_FILE = 'builds.log.lock';

/** START, and the two terminal kinds. `DONE-` is the greppable prefix that pairs with a START. */
export const BUILD_START = 'START';
export const BUILD_DONE_SUCCESS = 'DONE-SUCCESS';
export const BUILD_DONE_FAIL = 'DONE-FAIL';

/**
 * The `reason=` of a DONE row (#1480) — WHY the build ended, which `exit=` alone cannot say. Measured: an
 * ordinary red `nx affected` exits 130 — the SIGINT convention — whenever a failed task leaves a dependent
 * task unrun (nx's `didCommandComplete` is false, so it returns `signalToCode('SIGINT')`), and pnpm and sh
 * pass that 130 through untouched. Six ledger rows read as "somebody Ctrl-C'd this" when every one was a
 * failed check. So the gate classifies the ending from evidence it actually has, and a reader never has to
 * infer it from a number:
 *   - `success`      — exit 0, no signal.
 *   - `tasks-failed` — non-zero exit, no signal, and the build log carries nx's `Failed tasks:` block.
 *                      A real check failed. `exit=` is always 1 (#1541); when the child returned something
 *                      else (nx's 130) the row also carries `rawExit=<n>`, which is NOT a signal.
 *   - `signal`       — the build process was ENDED by a signal; the row also carries `signal=<name>`. This
 *                      is the only reason that means "killed/interrupted".
 *   - `not-started`  — the build command never ran (spawn failure, or the gate failed before launching it).
 *   - `exit-code`    — non-zero exit with no signal and no `Failed tasks:` block: only the code is known.
 *   - `preempted`    — the build daemon (#1495) stopped it under memory pressure; the SAME build re-runs
 *                      when the daemon readmits it, under a new id, so a preempted attempt is never the
 *                      build's final word.
 *   - `released`     — not written by the build at all: `wp-build-queue --release` (#1483) closed a build that
 *                      died without its DONE row. The row has NO `exit=` (#1508): nobody saw how it ended, and a
 *                      made-up 137 read as "SIGKILL" — a false signal.
 *   - `client-gone`  — not written by the build either: the build daemon (#1506) saw the admitted client's
 *                      connection close while its build still ran and no DONE row existed (a SIGKILLed
 *                      process group), so it wrote the row itself. No `exit=` here either (#1508).
 *   - `rejected-while-waiting` — a NORMAL deploy that had already QUEUED was rejected by the build daemon
 *                      (#1539) because used memory was at or above the deploy admit mark on a later tick
 *                      (`deployAdmitMarkGb` lowered, or memory rose, while it waited). It never ran.
 */
export const REASON_SUCCESS = 'success';
export const REASON_TASKS_FAILED = 'tasks-failed';
export const REASON_SIGNAL = 'signal';
export const REASON_NOT_STARTED = 'not-started';
export const REASON_EXIT_CODE = 'exit-code';
export const REASON_PREEMPTED = 'preempted';
export const REASON_REJECTED_WHILE_WAITING = 'rejected-while-waiting';
/** Only on a row `BuildsLog.release` writes — never a `BuildTermination` reason, since no build reported it. */
export const REASON_RELEASED = 'released';
/** Only on a row `BuildsLog.clientGone` writes for the build daemon (#1506) — no build reported it either. */
export const REASON_CLIENT_GONE = 'client-gone';
export type TerminationReason =
    | typeof REASON_SUCCESS
    | typeof REASON_TASKS_FAILED
    | typeof REASON_SIGNAL
    | typeof REASON_NOT_STARTED
    | typeof REASON_EXIT_CODE
    | typeof REASON_PREEMPTED
    | typeof REASON_REJECTED_WHILE_WAITING;
/**
 * Written when a build had to WAIT for the build daemon (#1495): it joined the queue, BEFORE its START. One
 * `grep id=<x>` then shows QUEUED → START (`waited=`) → DONE (`took=` build only, `total=`).
 */
export const BUILD_QUEUED = 'QUEUED';

/**
 * Written by the build daemon (#1495), ONE per 10 s tick while anything runs or waits: used / total /
 * available memory, swap, pressure, the band it decided in, and each running build's process-tree MB. The
 * only writer is the one daemon, so there is never a duplicate row.
 */
export const BUILD_MEM = 'MEM';

/**
 * How far a process's start time may sit AFTER the ledger row it supposedly wrote before that row is proven
 * to belong to a different process (a recycled pid, #1483). The real writer always started BEFORE its row;
 * the slack only absorbs `ps`'s whole-second resolution and clock rounding.
 */
export const PID_START_TOLERANCE_MS = 5_000;

/** `BuildsLog.release` answers: the row was written; or why not. */
export const RELEASE_WRITTEN = 'WRITTEN';
export const RELEASE_UNKNOWN = 'UNKNOWN';
export const RELEASE_AMBIGUOUS = 'AMBIGUOUS';
export const RELEASE_ALREADY_DONE = 'ALREADY_DONE';
export const RELEASE_LIVE = 'LIVE';
/** The DONE-FAIL row was appended but is not in the ledger afterwards (unwritable file, full disk). */
export const RELEASE_NOT_WRITTEN = 'NOT_WRITTEN';
export type ReleaseKind =
    typeof RELEASE_WRITTEN | typeof RELEASE_UNKNOWN | typeof RELEASE_AMBIGUOUS |
    typeof RELEASE_ALREADY_DONE | typeof RELEASE_LIVE | typeof RELEASE_NOT_WRITTEN;

/** Rotate at 1 MB, keeping five generations (`.1` … `.5`); the old `.5` is dropped. */
export const MAX_BUILDS_LOG_BYTES = 1024 * 1024;
export const BUILDS_LOG_GENERATIONS = 5;

/**
 * macOS `PIPE_BUF`. A row at or under this size is written by ONE indivisible `write(2)`, which is what
 * makes a lost lock a non-event rather than a corrupted file. Long paths are clipped to hold the line
 * under it — see `clip`.
 */
export const MAX_ROW_BYTES = 512;


/** Where a build landed when the build daemon made it wait — what its QUEUED row records. Data-only. */
export class QueuedPlacement {
    /** 1-based place among the WAITING builds. */
    position: number;
    /** How many builds were waiting, itself included. */
    length: number;

    constructor(position: number, length: number) {
        this.position = position;
        this.length = length;
    }
}

/** One running build's process-tree memory at one tick — a `builds=` entry on a MEM row. Data-only. */
export class BuildMemoryDto {
    id: string;
    mb: number;

    constructor(id: string, mb: number) {
        this.id = id;
        this.mb = mb;
    }
}

/**
 * One build-daemon tick (#1495) — what a MEM row records. Data-only. `sample` is null when the OS gave no
 * usable answer; the row then says `probe=unavailable`. `band` is the decision zone (#1511): `OPEN`, `COOLING`,
 * `REFUSING`, `KILLING`, or `UNKNOWN` without a reading; `refuseMb` / `resumeMb` / `killMb` are the three marks.
 */
export class MemoryReading {
    nowMs: number;
    sample: MemorySampleDto | null;
    band: string;
    refuseMb: number;
    resumeMb: number;
    killMb: number;
    builds: readonly BuildMemoryDto[];
    queued: number;
    max: number;

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        nowMs: number, sample: MemorySampleDto | null, band: string, refuseMb: number, resumeMb: number,
        killMb: number, builds: readonly BuildMemoryDto[], queued: number, max: number,
    ) {
        this.nowMs = nowMs;
        this.sample = sample;
        this.band = band;
        this.refuseMb = refuseMb;
        this.resumeMb = resumeMb;
        this.killMb = killMb;
        this.builds = builds;
        this.queued = queued;
        this.max = max;
    }
}

/**
 * How the build process ended. Node reports a null code when a signal ended the process, so collapsing
 * this to a number would discard the only useful explanation for an otherwise silent build failure.
 * Data-only: the PR gate decides which CLI exit code to return, while the ledger records these facts.
 *
 * THE ONE NORMALISATION POINT (#1541). A task failure with no delivered signal has `code` 1, whatever the
 * child process returned. nx exits 130 — `signalToCode('SIGINT')` — whenever a failed task leaves a
 * dependent unrun, and 130 is the shell's "killed by Ctrl-C" number, so every surface that printed the raw
 * code (`exit=130` in the ledger, `exit code 130` in the `Build Failed:` banner, the CLI's own exit status)
 * read as an interruption beside `reason=tasks-failed` (#1043, #1480). Normalising HERE means everything
 * downstream reads 1. The child's own code survives only in `rawExit`.
 */
export class BuildTermination {
    code: number | null;
    signal: string | null;
    /** Why it ended — see REASON_TASKS_FAILED and its siblings. Decided by the gate, which can read the log. */
    reason: TerminationReason;
    /**
     * Diagnostic only: the child's own exit code when it differs from `code` — set solely for a
     * `tasks-failed` ending whose child did not return 1. nx reports 130 when a failed task leaves
     * dependents unrun; it is NOT a signal. null whenever `code` is already the child's code.
     */
    rawExit: number | null;

    constructor(code: number | null, signal: string | null, reason: TerminationReason) {
        const taskFailure = reason === REASON_TASKS_FAILED && signal === null && code !== null && code !== 1;
        this.code = taskFailure ? 1 : code;
        this.rawExit = taskFailure ? code : null;
        this.signal = signal;
        this.reason = reason;
    }
}

/**
 * One build that is STILL RUNNING — a START row with no matching `DONE-`, whose pid is still alive.
 * Data-only. This is what the refusal message renders, so it carries the three things a reader needs to
 * recognise the build in question: where it is, which tree, and how old it is.
 */
export class RunningBuild {
    id: string;
    by: string;
    repo: string;
    tree: string;
    cwd: string;
    branch: string;
    pid: number;
    startedMs: number;
    /** The START row's `ticket=` (#1491); '' on a row written by a release older than it. */
    ticket: string;

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        id: string, by: string, repo: string, tree: string,
        cwd: string, branch: string, pid: number, startedMs: number, ticket: string,
    ) {
        this.ticket = ticket;
        this.id = id;
        this.by = by;
        this.repo = repo;
        this.tree = tree;
        this.cwd = cwd;
        this.branch = branch;
        this.pid = pid;
        this.startedMs = startedMs;
    }
}

/**
 * What `BuildsLog.release` did for one id. Data-only. `build` is the START the id matched (null when none
 * or several did — `matches` then names them); `tookMs` is the build time the DONE-FAIL row recorded.
 */
export class ReleaseOutcome {
    kind: ReleaseKind;
    id: string;
    build: RunningBuild | null;
    tookMs: number;
    matches: readonly string[];

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(kind: ReleaseKind, id: string, build: RunningBuild | null, tookMs: number, matches: readonly string[]) {
        this.kind = kind;
        this.id = id;
        this.build = build;
        this.tookMs = tookMs;
        this.matches = matches;
    }
}

/**
 * An admitted build whose client's connection closed while the build daemon still counted it as running
 * (#1506) — what `BuildsLog.clientGone` needs to write its DONE row. Data-only. Times are the daemon's clock.
 */
export class AbandonedBuild {
    /** The daemon entry's id — the ledger id of the build's FIRST attempt. */
    id: string;
    /** The client process that announced it, which wrote its START rows. */
    pid: number;
    /** When it first joined the daemon's line: no START of this build is older. */
    enqueuedMs: number;
    /**
     * Pre-empted at least once (#1495): every later attempt has a NEW ledger id the daemon never saw, so its
     * START is found by `pid` written since `enqueuedMs` instead — never one of `liveIds`.
     */
    preempted: boolean;
    /** The ids of every OTHER entry the daemon still holds; a START of one of those is never closed here. */
    liveIds: readonly string[];
    nowMs: number;
    /** Build time, measured by the daemon from its last admission. */
    tookMs: number;
    /** The daemon sampler's process-tree peak, or null when no tick sampled it. */
    peakMb: number | null;

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        id: string, pid: number, enqueuedMs: number, preempted: boolean, liveIds: readonly string[],
        nowMs: number, tookMs: number, peakMb: number | null,
    ) {
        this.id = id;
        this.pid = pid;
        this.enqueuedMs = enqueuedMs;
        this.preempted = preempted;
        this.liveIds = liveIds;
        this.nowMs = nowMs;
        this.tookMs = tookMs;
        this.peakMb = peakMb;
    }
}

/**
 * The ledger. See the file docblock for why it is machine-global and why every operation swallows its
 * own errors.
 *
 * `homeDir` is a parameter on every public method, defaulted to the MACHINE edge's home (`MachineApi`,
 * #1474), for exactly the reason `HomeConfigService.configPath` takes one: a spec must be able to exercise
 * the real code against a temp directory and must never touch the developer's actual `~/.webpieces`. A
 * feature test binds `MockMachineApi` and gets that for free; the pid and the liveness check come from the
 * same edge, so a "killed build" is a pid the test marks dead.
 */
@injectable(bindingScopeValues.Singleton)
export class BuildsLog {
    /** The swallowing filesystem primitives, and the ledger lock that rotation needs. */
    private readonly quiet = new QuietFs();
    private readonly lock: BuildsLogLock;

    constructor(
        private readonly dotDir: DotWebpieces,
        private readonly machine: MachineApi,
    ) {
        this.lock = new BuildsLogLock(machine, this.quiet);
    }

    /** `~/.webpieces/builds.log`. */
    logPath(homeDir: string = this.machine.homeDir()): string {
        return path.join(homeDir, HOME_CONFIG_DIR, BUILDS_LOG_FILE);
    }

    /** `~/.webpieces/builds.log.lock` — `{"pid":N,"started":<epochMs>}`. */
    lockPath(homeDir: string = this.machine.homeDir()): string {
        return path.join(homeDir, HOME_CONFIG_DIR, BUILDS_LOCK_FILE);
    }

    /** `~/.webpieces/builds.log.<n>` — generation `n`, 1 being the most recent. */
    rotatedPath(generation: number, homeDir: string = this.machine.homeDir()): string {
        return `${this.logPath(homeDir)}.${String(generation)}`;
    }

    /**
     * Record that a build is starting, and hand back the ticket its DONE row will need.
     *
     * `by` is the CALLER — `BuildGateOptions.stage`, i.e. `build` | `review` | `finish`. There is no
     * second "caller" concept anywhere: the stage id already is one, and a second spelling of it would
     * be the shim `.claude/rules/no-backwards-compat.md` rejects.
     *
     * Returns a ticket even when the append failed. A build whose START row never landed still has to be
     * able to call `finish()`; the alternative is a nullable return that every call site must branch on
     * for a logging failure that is, by policy, not an error.
     */
    // eslint-disable-next-line @typescript-eslint/max-params
    start(by: string, startDir: string, workTicket: string, homeDir: string = this.machine.homeDir()): BuildTicket {
        const ticket = this.newTicket(by, startDir, workTicket, null);
        this.append(this.startRow(ticket, startDir), homeDir);
        return ticket;
    }

    /**
     * A ticket for a build that goes through the build daemon (#1495), with NO row written yet: the id has to
     * exist before a QUEUED row so that QUEUED, START and DONE all carry the same one. `startAfterWait` writes
     * its START once the daemon admits it. `work` — its kind and slot weight (#1504) — lands as `kind=` and
     * `weight=` on both of those rows.
     */
    // eslint-disable-next-line @typescript-eslint/max-params
    reserve(by: string, startDir: string, workTicket: string, work: WorkSize): BuildTicket {
        return this.newTicket(by, startDir, workTicket, work);
    }

    // eslint-disable-next-line @typescript-eslint/max-params
    private newTicket(by: string, startDir: string, workTicket: string, work: WorkSize | null): BuildTicket {
        return new BuildTicket(crypto.randomUUID(), by, this.dotDir.primaryRoot(startDir), Date.now(), workTicket, work);
    }

    /** The QUEUED row: the build daemon made this build wait, at this place. */
    queued(
        ticket: BuildTicket, startDir: string, placement: QueuedPlacement,
        homeDir: string = this.machine.homeDir(),
    ): void {
        this.append(this.queuedRow(ticket, startDir, placement), homeDir);
    }

    /**
     * The START row of a build that came through the queue: the ordinary START plus `waited=`, and the
     * ticket's clock restarted so DONE's `took=` is BUILD time only — wait time is never mistaken for it.
     */
    startAfterWait(
        ticket: BuildTicket, startDir: string, waitedMs: number, homeDir: string = this.machine.homeDir(),
    ): void {
        ticket.startedMs = Date.now();
        ticket.waitedMs = waitedMs;
        this.append(this.startRow(ticket, startDir), homeDir);
    }

    /**
     * Record that the build behind `ticket` has ended. Only code 0 with no signal writes `DONE-SUCCESS`;
     * anything else writes `DONE-FAIL` carrying the code and signal, so a killed build does not become
     * an unexplained generic exit 1 in the machine record — plus `reason=` (#1480). A failed CHECK writes
     * `exit=1` whatever nx returned, with nx's own code only as `rawExit=` (#1541).
     *
     * Writes NOTHING when the build already has a DONE row (#1506): the build daemon writes
     * `reason=client-gone` for a client whose connection closed mid-build, and a client that outlived that
     * close must not pair its START twice.
     */
    finish(ticket: BuildTicket, termination: BuildTermination, homeDir: string = this.machine.homeDir()): void {
        this.appendLocked(homeDir, (): string[] =>
            this.doneIds(this.quiet.readLines(this.logPath(homeDir))).has(ticket.id) ? [] : [this.doneRow(ticket, termination)]);
    }

    /**
     * The build daemon (#1506): `gone`'s client connection closed while its build was admitted and running —
     * a killed process group writes no DONE row, so the daemon writes it: `DONE-FAIL` with NO `exit=` (#1508),
     * `reason=client-gone`, `took=` from the daemon's admission, `total=` adding the START's `waited=`, and the
     * daemon sampler's `peakMb=`. Only for a START with no DONE yet, checked under the ledger lock, so a client
     * that wrote its own DONE before closing never gets a second row. Returns the ids whose row landed.
     */
    clientGone(gone: AbandonedBuild, homeDir: string = this.machine.homeDir()): string[] {
        const closed: string[] = [];
        this.appendLocked(homeDir, (): string[] => {
            const lines = this.quiet.readLines(this.logPath(homeDir));
            const done = this.doneIds(lines);
            const rows: string[] = [];
            for (const line of lines) {
                const id = this.field(line, 'id');
                if (!line.startsWith(`${BUILD_START}\t`) || id === '' || done.has(id) || closed.includes(id)) continue;
                if (!this.isAttemptOf(line, id, gone)) continue;
                closed.push(id);
                rows.push(this.clientGoneRow(line, id, gone));
            }
            return rows;
        });
        // `appendLocked` swallows a failed write, so name only the ids whose DONE row is really there now.
        const done = this.doneIds(this.quiet.readLines(this.logPath(homeDir)));
        return closed.filter((id: string): boolean => done.has(id));
    }

    /** A MEM row (#1495) — written only by the build daemon, once per tick. */
    memory(reading: MemoryReading, homeDir: string = this.machine.homeDir()): void {
        this.append(this.memoryRow(reading), homeDir);
    }

    /**
     * Every build that is still live: a `START` with no matching `DONE-` row, whose pid is still alive AND
     * still held by the process that wrote the row (`isLive`).
     *
     * The pid filter is not an optimisation, it is what keeps the ledger from wedging the machine. A
     * build killed with SIGKILL — an agent cancelled mid-run, a terminal closed — writes no DONE row, so
     * without the liveness test its START would count forever and the fourth build would be refused for
     * the rest of the machine's life. The uuid answers "which build"; the pid answers "is it still real".
     * And because the kernel RECYCLES pids under build churn, "the pid is alive" is not enough on its own:
     * a build dead for a week once held a slot because its pid now named an unrelated node process started
     * a minute earlier (#1483). So the process holding the pid must also have started before the row.
     *
     * Only the CURRENT generation is read. A rotated-away START is by definition at least 1 MB of rows
     * old and is not a build anyone is contending with.
     */
    running(homeDir: string = this.machine.homeDir()): RunningBuild[] {
        const lines = this.quiet.readLines(this.logPath(homeDir));
        const done = this.doneIds(lines);
        const live: RunningBuild[] = [];
        for (const line of lines) {
            if (!line.startsWith(`${BUILD_START}\t`)) continue;
            const build = this.toRunningBuild(line);
            if (build === null || done.has(build.id)) continue;
            if (!this.isLive(build.pid, build.startedMs)) continue;
            live.push(build);
        }
        return live;
    }

    /**
     * Is the process that wrote a row at `rowMs` with `pid` still running? Alive, AND the process holding the
     * pid now was started no later than the row (+ `PID_START_TOLERANCE_MS`) — a process started after the
     * row cannot have written it, so the pid was recycled. When the OS cannot say when it started, alive is
     * the whole answer, exactly as before (#1483). The build queue asks the same question of its entries.
     */
    isLive(pid: number, rowMs: number): boolean {
        if (!this.isAlive(pid)) return false;
        const startedMs = this.machine.processStartMs(pid);
        if (startedMs === null || rowMs <= 0) return true;
        return startedMs <= rowMs + PID_START_TOLERANCE_MS;
    }

    /**
     * `wp-build-queue --release <id>` (#1483): close a build that died without its DONE row by writing one —
     * `DONE-FAIL` with NO `exit=` (#1508), `took=`/`total=` from its START, and `reason=released` so the row says no
     * build reported it. `id` may be the whole uuid or a unique prefix of one. Writes NOTHING when no START
     * matches, several do, the build already has a DONE, or it is genuinely live (`isLive`) — releasing a
     * running build would let a fifth build start beside it.
     */
    release(id: string, homeDir: string = this.machine.homeDir()): ReleaseOutcome {
        const lines = this.quiet.readLines(this.logPath(homeDir));
        const starts = new Map<string, string>();
        for (const line of lines) {
            if (!line.startsWith(`${BUILD_START}\t`)) continue;
            const startId = this.field(line, 'id');
            if (startId !== '' && startId.startsWith(id)) starts.set(startId, line);
        }
        const exact = starts.get(id);
        const matched = exact === undefined ? [...starts.keys()] : [id];
        if (id === '' || matched.length === 0) return new ReleaseOutcome(RELEASE_UNKNOWN, id, null, 0, []);
        if (matched.length > 1) return new ReleaseOutcome(RELEASE_AMBIGUOUS, id, null, 0, matched);
        const line = starts.get(matched[0]) ?? '';
        const build = this.toRunningBuild(line);
        if (build === null) return new ReleaseOutcome(RELEASE_UNKNOWN, id, null, 0, []);
        const done = lines.some((l: string): boolean =>
            (l.startsWith(`${BUILD_DONE_SUCCESS}\t`) || l.startsWith(`${BUILD_DONE_FAIL}\t`))
            && this.field(l, 'id') === build.id);
        if (done) return new ReleaseOutcome(RELEASE_ALREADY_DONE, build.id, build, 0, [build.id]);
        if (this.isLive(build.pid, build.startedMs)) return new ReleaseOutcome(RELEASE_LIVE, build.id, build, 0, [build.id]);
        const now = Date.now();
        const tookMs = build.startedMs > 0 ? Math.max(0, now - build.startedMs) : 0;
        const waited = Number.parseInt(this.field(line, 'waited'), 10);
        this.append(this.releasedRow(build, now, tookMs, Number.isInteger(waited) ? waited : null), homeDir);
        // `append` swallows every error (a build must never die on a log write), so the release — whose ONLY
        // job is that row — reads the ledger back rather than claim a slot it did not free.
        const landed = this.quiet.readLines(this.logPath(homeDir)).some((l: string): boolean =>
            l.startsWith(`${BUILD_DONE_FAIL}\t`) && this.field(l, 'id') === build.id);
        return new ReleaseOutcome(landed ? RELEASE_WRITTEN : RELEASE_NOT_WRITTEN, build.id, build, tookMs, [build.id]);
    }

    /**
     * The `took=` of the most recent finished builds of one repo and stage, oldest first, at most `limit`
     * of them — what the queue's wait estimate takes the median of. Successful and failed builds both
     * count: a red build held its slot for exactly as long as it says.
     */
    recentTookMs(repo: string, by: string, limit: number, homeDir: string = this.machine.homeDir()): number[] {
        const took: number[] = [];
        for (const line of this.quiet.readLines(this.logPath(homeDir))) {
            if (!line.startsWith(`${BUILD_DONE_SUCCESS}\t`) && !line.startsWith(`${BUILD_DONE_FAIL}\t`)) continue;
            if (this.field(line, 'by') !== by || this.field(line, 'repo') !== this.clip(repo)) continue;
            const ms = Number.parseInt(this.field(line, 'took'), 10);
            if (Number.isInteger(ms) && ms >= 0) took.push(ms);
        }
        return took.slice(Math.max(0, took.length - limit));
    }

    /**
     * The `@webpieces` release ACTUALLY EXECUTING — found by walking UP from this module's own directory
     * to the nearest enclosing `node_modules/@webpieces/<pkg>/package.json`. `''` when this code is
     * running from source rather than from an installed package (which is the state in this repo's own
     * specs, and a perfectly ordinary answer).
     *
     * ─── WHY THIS IS NOT `WebpiecesVersions.readInstalled(root)` ──────────────────────────────────────
     * They answer DIFFERENT QUESTIONS and merging them would break the older one. `readInstalled` joins
     * `<root>/node_modules/@webpieces/...` at a FIXED tree root ON PURPOSE: its whole job is to detect
     * DRIFT between what a tree PINS and what some other tree pins, and a walk-up would silently resolve
     * a worktree with no install of its own to the primary clone's copy — hiding exactly the skew that
     * guard exists to catch. This question is the opposite one: "whichever copy is running, name it", and
     * for that the walk-up is the only correct answer. Do not fold them together.
     */
    executingVersion(): string {
        let dir = __dirname;
        for (let hops = 0; hops < 40; hops += 1) {
            const version = this.versionOfEnclosingPackage(dir);
            if (version !== '') return version;
            const parent = path.dirname(dir);
            if (parent === dir) return '';
            dir = parent;
        }
        return '';
    }

    // `<dir>` is `node_modules/@webpieces/<pkg>/...`? Then that package's version, else ''.
    private versionOfEnclosingPackage(dir: string): string {
        const parent = path.dirname(dir);
        const grandparent = path.dirname(parent);
        if (path.basename(parent) !== '@webpieces' || path.basename(grandparent) !== 'node_modules') return '';
        const text = this.quiet.readTextOrEmpty(path.join(dir, 'package.json'));
        const match = /"version"\s*:\s*"([^"]+)"/.exec(text);
        return match === null ? '' : match[1];
    }

    // ─── ROW RENDERING ────────────────────────────────────────────────────────────────────────────────

    private startRow(ticket: BuildTicket, startDir: string): string {
        return [
            BUILD_START,
            `id=${ticket.id}`,
            `t=${new Date(ticket.startedMs).toISOString()}`,
            `ms=${String(ticket.startedMs)}`,
            `by=${ticket.by}`,
            ...this.workFields(ticket),
            `repo=${this.clip(ticket.repo)}`,
            `tree=${this.dotDir.worktreeName(startDir) || 'primary'}`,
            `cwd=${this.clip(startDir)}`,
            `branch=${this.gitBranch(startDir)}`,
            `ticket=${ticket.workTicket}`,
            `pid=${String(this.machine.pid())}`,
            `wp=${this.executingVersion()}`,
            // Only a build that came through the queue carries it — a null leaves the row as it always was.
            ...(ticket.waitedMs === null ? [] : [`waited=${String(ticket.waitedMs)}`]),
        ].join('\t');
    }

    private queuedRow(ticket: BuildTicket, startDir: string, placement: QueuedPlacement): string {
        return [
            BUILD_QUEUED,
            `id=${ticket.id}`,
            `t=${new Date(ticket.startedMs).toISOString()}`,
            `ms=${String(ticket.startedMs)}`,
            `by=${ticket.by}`,
            ...this.workFields(ticket),
            `repo=${this.clip(ticket.repo)}`,
            `tree=${this.dotDir.worktreeName(startDir) || 'primary'}`,
            `branch=${this.gitBranch(startDir)}`,
            `ticket=${ticket.workTicket}`,
            `position=${String(placement.position)}`,
            `length=${String(placement.length)}`,
            `pid=${String(this.machine.pid())}`,
        ].join('\t');
    }

    // `kind=` and `weight=` (#1504) and `priority=` (#1508), right after `by=`, for work that went through the build
    // daemon only — then `attested=` (#1516) when somebody vouched for it (an EMERGENCY a human confirmed), or (#1584)
    // who asked for a HOTFIX (`agent` | `human`).
    private workFields(ticket: BuildTicket): string[] {
        const work = ticket.work;
        if (work === null) return [];
        const fields = [`kind=${this.clip(work.kind, 32)}`, `weight=${String(work.weight)}`,
            `priority=${this.clip(work.priority, 32)}`];
        return work.attested === '' ? fields : [...fields, `attested=${this.clip(work.attested, 32)}`];
    }

    private doneRow(ticket: BuildTicket, termination: BuildTermination): string {
        const now = Date.now();
        const success = termination.code === 0 && termination.signal === null;
        const fields = [
            success ? BUILD_DONE_SUCCESS : BUILD_DONE_FAIL,
            `id=${ticket.id}`,
            `t=${new Date(now).toISOString()}`,
            `ms=${String(now)}`,
            `by=${ticket.by}`,
            `repo=${this.clip(ticket.repo)}`,
            `took=${String(now - ticket.startedMs)}`,
        ];
        if (!success) fields.push(`exit=${termination.code === null ? 'null' : String(termination.code)}`);
        // A task failure's exit= is already 1 (#1541, normalised in BuildTermination); nx's own 130 is kept
        // here under a name no reader mistakes for the build's exit status.
        if (termination.rawExit !== null) fields.push(`rawExit=${String(termination.rawExit)}`);
        if (termination.signal !== null) fields.push(`signal=${this.clip(termination.signal)}`);
        if (!success) fields.push(`reason=${termination.reason}`);
        fields.push(`pid=${String(this.machine.pid())}`);
        // A queued build's wall time from joining the queue to its end; `took=` above stays build-only.
        if (ticket.waitedMs !== null) fields.push(`total=${String(ticket.waitedMs + now - ticket.startedMs)}`);
        // The build daemon's observed process-tree peak (#1495) — informational; the samples are not kept.
        if (ticket.peakMb !== null) fields.push(`peakMb=${String(ticket.peakMb)}`);
        return fields.join('\t');
    }

    // The DONE-FAIL a release writes for a build that died without one — the same fields `doneRow` writes
    // for a SIGKILLed build, with `reason=released` saying no build reported it.
    // eslint-disable-next-line @typescript-eslint/max-params
    private releasedRow(build: RunningBuild, now: number, tookMs: number, waitedMs: number | null): string {
        return [
            BUILD_DONE_FAIL,
            `id=${build.id}`,
            `t=${new Date(now).toISOString()}`,
            `ms=${String(now)}`,
            `by=${build.by}`,
            `repo=${this.clip(build.repo)}`,
            `took=${String(tookMs)}`,
            `reason=${REASON_RELEASED}`,
            `pid=${String(this.machine.pid())}`,
            ...(waitedMs === null ? [] : [`total=${String(waitedMs + tookMs)}`]),
        ].join('\t');
    }

    // Is this START an attempt of `gone`? Its first attempt by id; a later one (after a pre-emption, under a new
    // id) by the client's pid since it joined the line — never another live entry's.
    private isAttemptOf(line: string, id: string, gone: AbandonedBuild): boolean {
        if (id === gone.id) return true;
        if (!gone.preempted || gone.liveIds.includes(id)) return false;
        const pid = Number.parseInt(this.field(line, 'pid'), 10);
        const ms = Number.parseInt(this.field(line, 'ms'), 10);
        return pid === gone.pid && Number.isInteger(ms) && ms >= gone.enqueuedMs;
    }

    // The DONE-FAIL the build daemon writes for a client that went away mid-build (#1506).
    private clientGoneRow(start: string, id: string, gone: AbandonedBuild): string {
        const waited = Number.parseInt(this.field(start, 'waited'), 10);
        return [
            BUILD_DONE_FAIL,
            `id=${id}`,
            `t=${new Date(gone.nowMs).toISOString()}`,
            `ms=${String(gone.nowMs)}`,
            `by=${this.field(start, 'by')}`,
            `repo=${this.field(start, 'repo')}`,
            `took=${String(gone.tookMs)}`,
            `reason=${REASON_CLIENT_GONE}`,
            `pid=${String(this.machine.pid())}`,
            ...(Number.isInteger(waited) ? [`total=${String(waited + gone.tookMs)}`] : []),
            ...(gone.peakMb === null ? [] : [`peakMb=${String(gone.peakMb)}`]),
        ].join('\t');
    }

    // One MEM row: when, the queue's counts, the reading and band, and — last, so the PIPE_BUF backstop
    // truncates them first — each running build's id prefix and MB.
    private memoryRow(reading: MemoryReading): string {
        const sample = reading.sample;
        const builds = reading.builds.map((b: BuildMemoryDto): string => `${b.id.slice(0, 8)}:${String(b.mb)}`);
        return [
            BUILD_MEM,
            `t=${new Date(reading.nowMs).toISOString()}`,
            `ms=${String(reading.nowMs)}`,
            `running=${String(reading.builds.length)}`,
            `queued=${String(reading.queued)}`,
            `max=${String(reading.max)}`,
            `band=${reading.band}`,
            `refuseMb=${String(reading.refuseMb)}`,
            `resumeMb=${String(reading.resumeMb)}`,
            `killMb=${String(reading.killMb)}`,
            ...(sample === null ? ['probe=unavailable'] : [
                `totalMb=${String(sample.totalMb)}`,
                `usedMb=${String(sample.totalMb - sample.availableMb)}`,
                `availMb=${String(sample.availableMb)}`,
                `swapUsedMb=${String(sample.swapUsedMb)}`,
                `swapOutMbps=${this.orUnknown(sample.swapOutMbps)}`,
                `swapInMbps=${this.orUnknown(sample.swapInMbps)}`,
                `compressorMb=${this.orUnknown(sample.compressorMb)}`,
                `pressure=${sample.pressure}`,
            ]),
            `pid=${String(this.machine.pid())}`,
            `builds=${builds.join(',')}`,
        ].join('\t');
    }

    // (#1527) A measurement the probe could not take is written `unknown`, never 0.
    private orUnknown(value: number | null): string {
        return value === null ? 'unknown' : String(value);
    }

    /**
     * Hold a long path down to `max` characters by keeping its TAIL, which is the half that identifies
     * the tree; a clipped value is marked with a leading `…` so nobody mistakes it for a real path.
     *
     * This is what keeps a row under `MAX_ROW_BYTES` — see the file docblock. `append` re-checks the
     * assembled line as a backstop, because three clipped fields plus a long branch name can still add up.
     */
    private clip(value: string, max = 120): string {
        const oneLine = value.replace(/[\t\n\r]/g, ' ');
        return oneLine.length <= max ? oneLine : `…${oneLine.slice(oneLine.length - max)}`;
    }

    // ─── ROW PARSING ──────────────────────────────────────────────────────────────────────────────────

    /** The value of `<name>=` on a TSV row, or '' when the row does not carry it. */
    private field(line: string, name: string): string {
        for (const part of line.split('\t')) {
            if (part.startsWith(`${name}=`)) return part.slice(name.length + 1);
        }
        return '';
    }

    // The ids every DONE row in `lines` pairs.
    private doneIds(lines: readonly string[]): Set<string> {
        const done = new Set<string>();
        for (const line of lines) {
            if (line.startsWith(`${BUILD_DONE_SUCCESS}\t`) || line.startsWith(`${BUILD_DONE_FAIL}\t`)) {
                done.add(this.field(line, 'id'));
            }
        }
        return done;
    }

    // A START row as a RunningBuild, or null when it is missing the two fields that make it usable.
    private toRunningBuild(line: string): RunningBuild | null {
        const id = this.field(line, 'id');
        const pid = Number.parseInt(this.field(line, 'pid'), 10);
        if (id === '' || !Number.isInteger(pid) || pid <= 0) return null;
        const startedMs = Number.parseInt(this.field(line, 'ms'), 10);
        return new RunningBuild(
            id, this.field(line, 'by'), this.field(line, 'repo'), this.field(line, 'tree'),
            this.field(line, 'cwd'), this.field(line, 'branch'), pid,
            Number.isInteger(startedMs) ? startedMs : 0, this.field(line, 'ticket'),
        );
    }

    /**
     * Is `pid` still addressable? Asked of the MACHINE edge (`MachineApi.isAlive`, `process.kill(pid, 0)`
     * in production), which the build queue (#1474) asks too — one liveness answer for both.
     *
     * WHY A PID IS MEANINGFUL HERE AND WAS NOT FOR AGENT WORKTREE LOCKS. Every row in this ledger is
     * written BY the process it names — one real OS process per build — so its pid identifies it.
     * A Claude Code subagent is not a process at all: every agent in a session records the SAME pid,
     * the session's, which is why that check was deleted rather than shared (see
     * harness-agent-activity.ts). Do not generalise this one back out to anything but a real process.
     */
    private isAlive(pid: number): boolean {
        return this.machine.isAlive(pid);
    }

    // ─── APPEND, LOCK, ROTATE ─────────────────────────────────────────────────────────────────────────

    /**
     * Append one row, best-effort. Takes the lock so rotation cannot race, and appends ANYWAY when the
     * lock cannot be had within `LOCK_TIMEOUT_MS` — the row is under `PIPE_BUF`, so an unlocked
     * `O_APPEND` write is still indivisible, and a build must never die because a log file was busy.
     */
    private append(row: string, homeDir: string): void {
        this.appendLocked(homeDir, (): string[] => [row]);
    }

    /**
     * `append`, with the rows decided INSIDE the lock (#1506): `rowsFor` reads the ledger before rotation, so
     * a "no DONE row yet" check and the DONE row it allows cannot interleave with another writer's DONE. Each
     * row is its own indivisible `write(2)`.
     */
    private appendLocked(homeDir: string, rowsFor: () => string[]): void {
        const held = this.lock.tryAcquire(this.lockPath(homeDir));
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            this.quiet.ensureDir(this.logPath(homeDir));
            const rows = rowsFor();
            if (held && rows.length > 0) this.rotateIfLarge(homeDir);
            for (const row of rows) fs.appendFileSync(this.logPath(homeDir), `${this.truncateToRowLimit(row)}\n`);
        } catch (err: unknown) {
            const error = toError(err);
            void error;  // logging may never fail a build — see the file docblock
        } finally {
            if (held) this.lock.release(this.lockPath(homeDir));
        }
    }

    // The backstop for the PIPE_BUF invariant, measured in BYTES rather than characters because a path
    // may hold multi-byte characters. Truncating a row loses fields off the end, which is strictly better
    // than a torn line that breaks every row after it.
    private truncateToRowLimit(row: string): string {
        const bytes = Buffer.from(row, 'utf8');
        // -1 for the newline `append` adds.
        if (bytes.length <= MAX_ROW_BYTES - 1) return row;
        return bytes.subarray(0, MAX_ROW_BYTES - 1).toString('utf8');
    }

    /**
     * `.4→.5, .3→.4, … .log→.1`, dropping the old `.5`. Runs INSIDE the lock, which is the one place the
     * lock is genuinely load-bearing: a rename-and-reopen really does race, and a writer that opened the
     * old inode mid-shift would append into a file nobody reads again.
     */
    private rotateIfLarge(homeDir: string): void {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            if (!fs.existsSync(this.logPath(homeDir))) return;
            if (fs.statSync(this.logPath(homeDir)).size < MAX_BUILDS_LOG_BYTES) return;
            this.quiet.unlinkQuietly(this.rotatedPath(BUILDS_LOG_GENERATIONS, homeDir));
            for (let gen = BUILDS_LOG_GENERATIONS - 1; gen >= 1; gen -= 1) {
                this.quiet.renameQuietly(this.rotatedPath(gen, homeDir), this.rotatedPath(gen + 1, homeDir));
            }
            this.quiet.renameQuietly(this.logPath(homeDir), this.rotatedPath(1, homeDir));
        } catch (err: unknown) {
            const error = toError(err);
            void error;
        }
    }

    // The checked-out branch in `startDir`, or '' when git cannot say.
    private gitBranch(startDir: string): string {
        return gitCheckout.branch(startDir) ?? '';
    }
}
