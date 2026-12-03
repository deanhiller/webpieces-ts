import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { injectable, bindingScopeValues } from 'inversify';

import { DotWebpieces, gitCheckout, MachineApi, MemorySampleDto } from '@webpieces/tooling-common';
import { HOME_CONFIG_DIR } from './home-config';
import { toError } from '@webpieces/tooling-common/to-error';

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
 *                      A real check failed; the exit code (often 1, sometimes 130) is nx's, not an interrupt.
 *   - `signal`       — the build process was ENDED by a signal; the row also carries `signal=<name>`. This
 *                      is the only reason that means "killed/interrupted".
 *   - `not-started`  — the build command never ran (spawn failure, or the gate failed before launching it).
 *   - `exit-code`    — non-zero exit with no signal and no `Failed tasks:` block: only the code is known.
 *   - `released`     — not written by the build at all: `wp-build-queue --release` (#1483) closed a build that
 *                      died without its DONE row. Its `exit=137` is nominal; nobody saw how it ended.
 */
export const REASON_SUCCESS = 'success';
export const REASON_TASKS_FAILED = 'tasks-failed';
export const REASON_SIGNAL = 'signal';
export const REASON_NOT_STARTED = 'not-started';
export const REASON_EXIT_CODE = 'exit-code';
/** Only on a row `BuildsLog.release` writes — never a `BuildTermination` reason, since no build reported it. */
export const REASON_RELEASED = 'released';
export type TerminationReason =
    | typeof REASON_SUCCESS
    | typeof REASON_TASKS_FAILED
    | typeof REASON_SIGNAL
    | typeof REASON_NOT_STARTED
    | typeof REASON_EXIT_CODE;
/**
 * Written only while the machine-wide build queue is ON (#1474): the build has joined the queue, BEFORE its
 * START. One `grep id=<x>` then shows QUEUED → START (`waited=`) → DONE (`took=` build only, `total=`).
 */
export const BUILD_QUEUED = 'QUEUED';

/**
 * Written only while the machine-wide build queue is ON (#1477): whole-machine memory at one moment — at
 * every queued build's START and DONE (`event=`), and at most once per `MEM_SAMPLE_EVERY_MS` machine-wide
 * while the pool is full or anything waits (`event=TICK`). `grep MEM` and group by `running=` is the table
 * `maxConcurrentBuilds` is tuned with; `pnpm wp-build-queue` prints it.
 */
export const BUILD_MEM = 'MEM';
/** Written only while the queue's memory guard is ON (#1477): a build left a free slot untaken, and why. */
export const BUILD_HOLD = 'HOLD';
/** The `event=` of a MEM row: a queued build took its slot, gave it back, or the periodic sampler ran. */
export const MEM_EVENT_START = 'START';
export const MEM_EVENT_DONE = 'DONE';
export const MEM_EVENT_TICK = 'TICK';

/**
 * How far a process's start time may sit AFTER the ledger row it supposedly wrote before that row is proven
 * to belong to a different process (a recycled pid, #1483). The real writer always started BEFORE its row;
 * the slack only absorbs `ps`'s whole-second resolution and clock rounding.
 */
export const PID_START_TOLERANCE_MS = 5_000;

/** The exit a `wp-build-queue --release` DONE-FAIL row records: 128 + SIGKILL, what a killed build would show. */
export const RELEASED_EXIT_CODE = 137;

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

/** How many `ahead=` ids a QUEUED row spells out before it summarises the rest as `+N` (PIPE_BUF). */
const MAX_AHEAD_IDS = 3;

/** Rotate at 1 MB, keeping five generations (`.1` … `.5`); the old `.5` is dropped. */
export const MAX_BUILDS_LOG_BYTES = 1024 * 1024;
export const BUILDS_LOG_GENERATIONS = 5;

/**
 * macOS `PIPE_BUF`. A row at or under this size is written by ONE indivisible `write(2)`, which is what
 * makes a lost lock a non-event rather than a corrupted file. Long paths are clipped to hold the line
 * under it — see `clip`.
 */
export const MAX_ROW_BYTES = 512;

/** How long a build may hold the lock before another writer stops waiting and appends anyway. */
const LOCK_RETRY_MS = 50;
const LOCK_TIMEOUT_MS = 2000;

/**
 * The handle a START row hands back, and the ONLY thing `finish()` accepts. Data-only (a class, per
 * CLAUDE.md), carrying exactly the fields the DONE row needs to pair itself with its START: the uuid,
 * the caller, the repo, and when it began (so `took=` is computed from one clock, not two).
 */
export class BuildTicket {
    id: string;
    by: string;
    repo: string;
    startedMs: number;

    /**
     * How long this build waited in the machine-wide queue before its START, or null when it never queued
     * (the queue is OFF, or `wp-build --force` skipped it). Non-null adds `waited=` to START and `total=`
     * to DONE; null leaves both rows byte-for-byte what they were before the queue existed.
     */
    waitedMs: number | null = null;

    /**
     * The build's process-tree RSS peak in MB (#1482) — the running max of the queue's ~10s samples, set when
     * the build ends — or null when it never queued or no sample was taken. Non-null adds `peakMb=` to DONE.
     */
    peakMb: number | null = null;

    constructor(id: string, by: string, repo: string, startedMs: number) {
        this.id = id;
        this.by = by;
        this.repo = repo;
        this.startedMs = startedMs;
    }
}

/** Where a build landed when it joined the queue — what its QUEUED row records. Data-only. */
export class QueuedPlacement {
    /** 1-based place among the WAITING builds; 0 when a slot was free and it starts at once. */
    position: number;
    /** How many builds were waiting, itself included. */
    length: number;
    /** The ids of every build it is behind: the running ones, then the waiters ahead of it. */
    ahead: readonly string[];
    /** This build's own detail file, `~/.webpieces/logs/builds/<startedAt>-<id>.log`. */
    detailPath: string;

    constructor(position: number, length: number, ahead: readonly string[], detailPath: string) {
        this.position = position;
        this.length = length;
        this.ahead = ahead;
        this.detailPath = detailPath;
    }
}

/**
 * One whole-machine memory reading with the queue's shape at that moment — what a MEM or HOLD row records.
 * Data-only. `sample` is null when the OS gave no usable answer; the row then says `probe=unavailable`.
 */
export class MemoryReading {
    nowMs: number;
    /** `MEM_EVENT_START` | `MEM_EVENT_DONE` | `MEM_EVENT_TICK`; a HOLD row ignores it. */
    event: string;
    /** The build the row is about, or '' for a periodic TICK. */
    buildId: string;
    sample: MemorySampleDto | null;
    /** The ids holding a slot — queue entries plus ledger-live builds outside the queue. */
    runningIds: readonly string[];
    queued: number;
    max: number;

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        nowMs: number, event: string, buildId: string, sample: MemorySampleDto | null,
        runningIds: readonly string[], queued: number, max: number,
    ) {
        this.nowMs = nowMs;
        this.event = event;
        this.buildId = buildId;
        this.sample = sample;
        this.runningIds = runningIds;
        this.queued = queued;
        this.max = max;
    }
}

/** One parsed MEM row with a usable reading — what the memory-by-concurrency summary groups. Data-only. */
export class MemoryRowDto {
    running: number;
    availableMb: number;
    swapUsedMb: number;
    pressure: string;

    constructor(running: number, availableMb: number, swapUsedMb: number, pressure: string) {
        this.running = running;
        this.availableMb = availableMb;
        this.swapUsedMb = swapUsedMb;
        this.pressure = pressure;
    }
}

/**
 * How the build process ended. Node reports a null code when a signal ended the process, so collapsing
 * this to a number would discard the only useful explanation for an otherwise silent build failure.
 * Data-only: the PR gate decides which CLI exit code to return, while the ledger records these raw facts.
 */
export class BuildTermination {
    code: number | null;
    signal: string | null;
    /** Why it ended — see REASON_TASKS_FAILED and its siblings. Decided by the gate, which can read the log. */
    reason: TerminationReason;

    constructor(code: number | null, signal: string | null, reason: TerminationReason) {
        this.code = code;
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

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        id: string, by: string, repo: string, tree: string,
        cwd: string, branch: string, pid: number, startedMs: number,
    ) {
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
    constructor(
        private readonly dotDir: DotWebpieces,
        private readonly machine: MachineApi,
    ) {}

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
    start(by: string, startDir: string, homeDir: string = this.machine.homeDir()): BuildTicket {
        const ticket = this.reserve(by, startDir);
        this.append(this.startRow(ticket, startDir), homeDir);
        return ticket;
    }

    /**
     * A ticket for a build that will QUEUE first (#1474), with NO row written yet: the id has to exist
     * before the QUEUED row so that QUEUED, START and DONE all carry the same one. `startAfterWait` writes
     * its START once the queue hands it a slot.
     */
    reserve(by: string, startDir: string): BuildTicket {
        return new BuildTicket(crypto.randomUUID(), by, this.dotDir.primaryRoot(startDir), Date.now());
    }

    /** The QUEUED row: where the build joined the queue, who it is behind, and its detail file. */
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
     * anything else writes `DONE-FAIL` carrying the raw code and signal, so a killed build does not become
     * an unexplained generic exit 1 in the machine record — plus `reason=`, so a failed CHECK whose code
     * happens to be 130 is never read as an interrupt (#1480).
     */
    finish(ticket: BuildTicket, termination: BuildTermination, homeDir: string = this.machine.homeDir()): void {
        this.append(this.doneRow(ticket, termination), homeDir);
    }

    /** A MEM row (#1477) — written only by the build queue, so only while the queue is ON. */
    memory(reading: MemoryReading, homeDir: string = this.machine.homeDir()): void {
        this.append(this.memoryRow(BUILD_MEM, reading, ''), homeDir);
    }

    /** A HOLD row (#1477): `reading.buildId` left a free slot untaken for `reason`. Memory guard ON only. */
    hold(reading: MemoryReading, reason: string, homeDir: string = this.machine.homeDir()): void {
        this.append(this.memoryRow(BUILD_HOLD, reading, reason), homeDir);
    }

    /**
     * Every MEM row with a usable reading, oldest first, from the previous generation (`builds.log.1`) and
     * the current one — enough history for the memory-by-concurrency summary without reading all five.
     */
    memoryRows(homeDir: string = this.machine.homeDir()): MemoryRowDto[] {
        const lines = [...this.readLines(this.rotatedPath(1, homeDir)), ...this.readLines(this.logPath(homeDir))];
        const rows: MemoryRowDto[] = [];
        for (const line of lines) {
            if (!line.startsWith(`${BUILD_MEM}\t`)) continue;
            const running = Number.parseInt(this.field(line, 'running'), 10);
            const available = Number.parseInt(this.field(line, 'availMb'), 10);
            const swap = Number.parseInt(this.field(line, 'swapUsedMb'), 10);
            if (!Number.isInteger(running) || !Number.isInteger(available) || !Number.isInteger(swap)) continue;
            rows.push(new MemoryRowDto(running, available, swap, this.field(line, 'pressure')));
        }
        return rows;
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
        const lines = this.readLines(this.logPath(homeDir));
        const done = new Set<string>();
        for (const line of lines) {
            if (line.startsWith(`${BUILD_DONE_SUCCESS}\t`) || line.startsWith(`${BUILD_DONE_FAIL}\t`)) {
                done.add(this.field(line, 'id'));
            }
        }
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
     * `DONE-FAIL`, `exit=137`, `took=`/`total=` from its START, and `reason=released` so the row says no
     * build reported it. `id` may be the whole uuid or a unique prefix of one. Writes NOTHING when no START
     * matches, several do, the build already has a DONE, or it is genuinely live (`isLive`) — releasing a
     * running build would let a fifth build start beside it.
     */
    release(id: string, homeDir: string = this.machine.homeDir()): ReleaseOutcome {
        const lines = this.readLines(this.logPath(homeDir));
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
        const landed = this.readLines(this.logPath(homeDir)).some((l: string): boolean =>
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
        for (const line of this.readLines(this.logPath(homeDir))) {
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
        const text = this.readTextOrEmpty(path.join(dir, 'package.json'));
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
            `repo=${this.clip(ticket.repo)}`,
            `tree=${this.dotDir.worktreeName(startDir) || 'primary'}`,
            `cwd=${this.clip(startDir)}`,
            `branch=${this.gitBranch(startDir)}`,
            `pid=${String(this.machine.pid())}`,
            `wp=${this.executingVersion()}`,
            // Only a build that came through the queue carries it — a null leaves the row as it always was.
            ...(ticket.waitedMs === null ? [] : [`waited=${String(ticket.waitedMs)}`]),
        ].join('\t');
    }

    private queuedRow(ticket: BuildTicket, startDir: string, placement: QueuedPlacement): string {
        const shown = placement.ahead.slice(0, MAX_AHEAD_IDS);
        const rest = placement.ahead.length - shown.length;
        return [
            BUILD_QUEUED,
            `id=${ticket.id}`,
            `t=${new Date(ticket.startedMs).toISOString()}`,
            `ms=${String(ticket.startedMs)}`,
            `by=${ticket.by}`,
            `repo=${this.clip(ticket.repo)}`,
            `tree=${this.dotDir.worktreeName(startDir) || 'primary'}`,
            `branch=${this.gitBranch(startDir)}`,
            `position=${String(placement.position)}`,
            `length=${String(placement.length)}`,
            `pid=${String(this.machine.pid())}`,
            `detail=${this.clip(placement.detailPath, 200)}`,
            // Last, so that a row the PIPE_BUF backstop has to truncate loses ids, never the fields above.
            `ahead=${shown.join(',')}${rest > 0 ? `,+${String(rest)}` : ''}`,
        ].join('\t');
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
        if (termination.signal !== null) fields.push(`signal=${this.clip(termination.signal)}`);
        // Right after exit=, so `exit=130 reason=tasks-failed` reads as one fact: a check failed, nobody
        // pressed Ctrl-C (#1480).
        if (!success) fields.push(`reason=${termination.reason}`);
        fields.push(`pid=${String(this.machine.pid())}`);
        // A queued build's wall time from joining the queue to its end; `took=` above stays build-only.
        if (ticket.waitedMs !== null) fields.push(`total=${String(ticket.waitedMs + now - ticket.startedMs)}`);
        // The one number its ~10s memory samples are summarised into (#1482); the samples themselves are not kept.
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
            `exit=${String(RELEASED_EXIT_CODE)}`,
            `reason=${REASON_RELEASED}`,
            `pid=${String(this.machine.pid())}`,
            ...(waitedMs === null ? [] : [`total=${String(waitedMs + tookMs)}`]),
        ].join('\t');
    }

    // MEM and HOLD share one shape: when, the queue's counts, the reading, and — last, so the PIPE_BUF
    // backstop truncates them first — the reason and the running ids.
    private memoryRow(kind: string, reading: MemoryReading, reason: string): string {
        const sample = reading.sample;
        const shown = reading.runningIds.slice(0, MAX_AHEAD_IDS);
        const rest = reading.runningIds.length - shown.length;
        return [
            kind,
            `t=${new Date(reading.nowMs).toISOString()}`,
            `ms=${String(reading.nowMs)}`,
            ...(kind === BUILD_MEM ? [`event=${reading.event}`] : []),
            `id=${reading.buildId === '' ? '-' : reading.buildId}`,
            `running=${String(reading.runningIds.length)}`,
            `queued=${String(reading.queued)}`,
            `max=${String(reading.max)}`,
            ...(sample === null ? ['probe=unavailable'] : [
                `totalMb=${String(sample.totalMb)}`,
                `availMb=${String(sample.availableMb)}`,
                `swapUsedMb=${String(sample.swapUsedMb)}`,
                `swapTotalMb=${String(sample.swapTotalMb)}`,
                `pressure=${sample.pressure}`,
            ]),
            `pid=${String(this.machine.pid())}`,
            ...(reason === '' ? [] : [`reason=${this.clip(reason, 160)}`]),
            `ids=${shown.join(',')}${rest > 0 ? `,+${String(rest)}` : ''}`,
        ].join('\t');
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

    // A START row as a RunningBuild, or null when it is missing the two fields that make it usable.
    private toRunningBuild(line: string): RunningBuild | null {
        const id = this.field(line, 'id');
        const pid = Number.parseInt(this.field(line, 'pid'), 10);
        if (id === '' || !Number.isInteger(pid) || pid <= 0) return null;
        const startedMs = Number.parseInt(this.field(line, 'ms'), 10);
        return new RunningBuild(
            id, this.field(line, 'by'), this.field(line, 'repo'), this.field(line, 'tree'),
            this.field(line, 'cwd'), this.field(line, 'branch'), pid,
            Number.isInteger(startedMs) ? startedMs : 0,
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
        const line = `${this.truncateToRowLimit(row)}\n`;
        const held = this.tryAcquireLock(homeDir);
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            this.ensureDir(this.logPath(homeDir));
            if (held) this.rotateIfLarge(homeDir);
            fs.appendFileSync(this.logPath(homeDir), line);
        } catch (err: unknown) {
            const error = toError(err);
            void error;  // logging may never fail a build — see the file docblock
        } finally {
            if (held) this.releaseLock(homeDir);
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
     * Take the ledger lock, retrying every `LOCK_RETRY_MS` until `LOCK_TIMEOUT_MS`. False means "carry on
     * without it" — never an error, and never a reason to skip the append.
     *
     * The mechanism is `MainSyncLockService.tryAcquireMainSyncLock`'s, proven and deliberately copied
     * rather than re-invented: an `wx` (O_CREAT|O_EXCL) create so exactly one of N racers wins, a payload
     * carrying pid + started so a dead holder is identifiable, stale reclaim gated on pid liveness, and a
     * re-read afterwards to confirm the entry on disk is OURS (a simultaneous reclaimer could have
     * unlinked ours and written its own between the two calls).
     */
    private tryAcquireLock(homeDir: string): boolean {
        const deadline = Date.now() + LOCK_TIMEOUT_MS;
        this.ensureDir(this.lockPath(homeDir));
        // Rendered rather than JSON.stringify'd off an anonymous object — two fields, both numbers, and
        // the file's whole contract is `{"pid":N,"started":M}`.
        const payload = `{"pid":${String(this.machine.pid())},"started":${String(Date.now())}}\n`;
        for (;;) {
            if (this.createExclusive(this.lockPath(homeDir), payload)) return true;
            if (!this.isHolderAlive(homeDir)) {
                this.unlinkQuietly(this.lockPath(homeDir));
                if (this.createExclusive(this.lockPath(homeDir), payload) && this.holderIsUs(homeDir)) return true;
            }
            if (Date.now() >= deadline) return false;
            this.sleep(LOCK_RETRY_MS);
        }
    }

    private releaseLock(homeDir: string): void {
        if (!this.holderIsUs(homeDir)) return;
        this.unlinkQuietly(this.lockPath(homeDir));
    }

    // O_CREAT|O_EXCL write: true when THIS call created the file, false when it already existed.
    private createExclusive(file: string, payload: string): boolean {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            fs.writeFileSync(file, payload, { flag: 'wx' });
            return true;
        } catch (err: unknown) {
            const error = toError(err);
            void error;
            return false;
        }
    }

    // The pid recorded in the lock file, or 0 when there is no readable lock.
    private lockHolderPid(homeDir: string): number {
        const text = this.readTextOrEmpty(this.lockPath(homeDir));
        if (text === '') return 0;
        const match = /"pid"\s*:\s*(\d+)/.exec(text);
        return match === null ? 0 : Number.parseInt(match[1], 10);
    }

    // An unreadable or pid-less lock file counts as DEAD: it is a corpse from a crashed writer, and
    // leaving it forever would mean every future append silently skips rotation.
    private isHolderAlive(homeDir: string): boolean {
        const pid = this.lockHolderPid(homeDir);
        return pid > 0 && this.isAlive(pid);
    }

    private holderIsUs(homeDir: string): boolean {
        return this.lockHolderPid(homeDir) === this.machine.pid();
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
            this.unlinkQuietly(this.rotatedPath(BUILDS_LOG_GENERATIONS, homeDir));
            for (let gen = BUILDS_LOG_GENERATIONS - 1; gen >= 1; gen -= 1) {
                this.renameQuietly(this.rotatedPath(gen, homeDir), this.rotatedPath(gen + 1, homeDir));
            }
            this.renameQuietly(this.logPath(homeDir), this.rotatedPath(1, homeDir));
        } catch (err: unknown) {
            const error = toError(err);
            void error;
        }
    }

    // ─── FILESYSTEM PRIMITIVES, ALL SWALLOWING ────────────────────────────────────────────────────────

    private ensureDir(file: string): void {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            fs.mkdirSync(path.dirname(file), { recursive: true });
        } catch (err: unknown) {
            const error = toError(err);
            void error;
        }
    }

    private unlinkQuietly(file: string): void {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            if (fs.existsSync(file)) fs.unlinkSync(file);
        } catch (err: unknown) {
            const error = toError(err);
            void error;
        }
    }

    private renameQuietly(from: string, to: string): void {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            if (fs.existsSync(from)) fs.renameSync(from, to);
        } catch (err: unknown) {
            const error = toError(err);
            void error;
        }
    }

    private readTextOrEmpty(file: string): string {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
        } catch (err: unknown) {
            const error = toError(err);
            void error;
            return '';
        }
    }

    private readLines(file: string): string[] {
        const text = this.readTextOrEmpty(file);
        if (text === '') return [];
        return text.split('\n').filter((line: string): boolean => line.trim() !== '');
    }

    // A blocking sleep, because the lock retry sits on a synchronous append path that must not become
    // async — `finish()` is called from a `finally` and an async logger there could outlive the process.
    private sleep(ms: number): void {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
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
