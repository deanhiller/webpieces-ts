import * as fs from 'fs';
import * as path from 'path';
import { injectable, bindingScopeValues } from 'inversify';

import {
    AtomicFile, DotWebpieces, gitCheckout, MachineApi, MemorySampleDto, ScheduledTaskDto, TaskDto, TimerApi,
} from '@webpieces/tooling-common';
import { toError } from '@webpieces/tooling-common/to-error';
import {
    BuildsLog, MEM_EVENT_DONE, MEM_EVENT_START, MEM_EVENT_TICK, MemoryReading, QueuedPlacement,
    RunningBuild,
} from './builds-log';
import { BuildTicket } from './build-ticket';
import { BuildQueueFile, QueueEntry, QueueState } from './build-queue-file';
import { BuildQueueLimits, QueueLimits } from './build-queue-limits';
import { BuildQueueMemory } from './build-queue-memory';
import { BuildQueueSnapshot, BuildQueueView } from './build-queue-view';
import { BuildMemoryProfiles, ExpectedPeak } from './build-memory-profiles';
import { HOME_CONFIG_DIR } from './home-config';

/** Rewritten on every change to the queue — the file an agent or a Monitor-style tool can watch. */
export const BUILD_QUEUE_STATUS_FILE = 'build-queue.status.md';
/** `~/.webpieces/logs/builds/<startedAt>-<id>.log` — one per queued build, written only by that build. */
export const BUILD_DETAIL_DIR = path.join('logs', 'builds');
/** Retention: the newest this-many detail files are kept, the rest deleted as each new build queues. */
export const BUILD_DETAIL_KEEP = 200;
/** How often a waiting build re-checks the queue. Cheap: one lock, one small JSON file. */
export const QUEUE_POLL_MS = 2_000;
/** How often a waiting build prints where it is (the issue's "every ~30s"). */
export const QUEUE_STATUS_EVERY_MS = 30_000;

/**
 * The periodic MEM row's cadence (#1477): at most one row this often, MACHINE-wide, while every slot is busy
 * or a build waits. One stamp in the queue file (`QueueState.lastMemSampleMs`) is what makes it one row and
 * not one per waiter.
 */
export const MEM_SAMPLE_EVERY_MS = 60_000;
/** A build held for memory writes its first HOLD row at once, then at most one this often while it stays held. */
export const HOLD_ROW_EVERY_MS = 60_000;

/**
 * How often a running build samples its OWN process tree's memory (#1482). One `ps` pass, a few ms — and
 * short enough to catch a worker pool's spike that a 20–30s cadence would miss. Only the running max is
 * kept (in this process's memory), and only that max is ever written: `peakMb=` on DONE and the profile.
 */
export const RSS_SAMPLE_EVERY_MS = 10_000;

/**
 * `poll`'s answers: keep waiting; started; eligible for a free slot once memory has been read; or eligible
 * but held by the memory guard.
 */
const POLL_WAIT = 'WAIT';
const POLL_STARTED = 'STARTED';
const POLL_NEEDS_MEMORY = 'NEEDS_MEMORY';
const POLL_HELD = 'HELD';
type PollKind = typeof POLL_WAIT | typeof POLL_STARTED | typeof POLL_NEEDS_MEMORY | typeof POLL_HELD;

/** Where in the queue a build goes — `BuildGateOptions.queuePlace`. */
export const QUEUE_PLACE_FIFO = 'FIFO';
/** `wp-upsert-hotfix-pr`: ahead of every non-hotfix waiter, FIFO among hotfixes, never pre-empting a build. */
export const QUEUE_PLACE_HOTFIX_FIRST = 'HOTFIX_FIRST';
/** `wp-build --force`: does not queue at all (the ledger still sees it, so it still counts against slots). */
export const QUEUE_PLACE_SKIP = 'SKIP_QUEUE';
export type QueuePlace = typeof QUEUE_PLACE_FIFO | typeof QUEUE_PLACE_HOTFIX_FIRST | typeof QUEUE_PLACE_SKIP;

/**
 * What a build brings to the queue. Data-only. It carries NO limits (#1482): `maxConcurrentBuilds` and
 * `buildQueueMemoryGuard` are read by the queue itself, under its lock, on every decision — see
 * `BuildQueueLimits` — so a build that waited through an edit of `~/.webpieces/config.json` sees the edit.
 */
export class QueueRequest {
    ticket: BuildTicket;
    startDir: string;
    hotfix: boolean;
    /** The build's own output file (`build.log` …), which its detail file points at. */
    buildLogPath: string;

    constructor(ticket: BuildTicket, startDir: string, hotfix: boolean, buildLogPath: string) {
        this.ticket = ticket;
        this.startDir = startDir;
        this.hotfix = hotfix;
        this.buildLogPath = buildLogPath;
    }
}

/** A held slot. Data-only. `summary` is the line the build writes at the top of its `build.log`. */
export class QueueSlot {
    waitedMs: number;
    summary: string;

    constructor(waitedMs: number, summary: string) {
        this.waitedMs = waitedMs;
        this.summary = summary;
    }
}

/** What joining the queue produced: the placement, why a free slot was left untaken ('' if none), the limits. */
class JoinResult {
    constructor(readonly placement: QueuedPlacement, readonly holdReason: string, readonly limits: QueueLimits) {}
}

/** One poll's answer, why it is HELD ('' otherwise), and the limits it decided with. Data-only. */
class PollOutcome {
    constructor(readonly kind: PollKind, readonly holdReason: string, readonly limits: QueueLimits) {}
}

/** A memory reading taken OUTSIDE the lock, for a decision made inside it. Data-only. */
class MemoryCheck {
    constructor(readonly sample: MemorySampleDto | null) {}
}

/** The queue's shape at one moment, for a MEM or HOLD row. Data-only. */
class QueueCounts {
    constructor(readonly runningIds: readonly string[], readonly queued: number) {}
}

/** One waiting build's memory-guard bookkeeping across its polls. Mutable, process-local data. */
class WaitProgress {
    holdReason: string;
    lastHoldRowMs: number;
    lastStatusMs: number;
    /** The limits this waiter last decided with — a change is announced once, when it is first seen. */
    limits: QueueLimits;

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(holdReason: string, lastHoldRowMs: number, lastStatusMs: number, limits: QueueLimits) {
        this.holdReason = holdReason;
        this.lastHoldRowMs = lastHoldRowMs;
        this.lastStatusMs = lastStatusMs;
        this.limits = limits;
    }
}

/**
 * THE machine-wide build queue (#1474). `BuildAffected` — the one function every build on the machine goes
 * through — calls `acquire` before the build and `release` after it, in the same `finally` as the ledger's
 * DONE row, and only while `HomeConfig.buildQueue` is on.
 *
 *   • A LIGHT QUEUE COSTS NOTHING. Fewer than `max` builds running and nobody waiting ahead → the slot is
 *     taken under one lock and the build starts on the same tick, with no poll.
 *   • Otherwise the build joins `waiting` (FIFO; a hotfix goes after the last hotfix and ahead of
 *     everything else) and re-checks every `QUEUE_POLL_MS`. The first `max - running` waiters may start.
 *   • NOTHING REFUSES, and nothing is pre-empted: a hotfix only takes the NEXT free slot.
 *   • DEAD ENTRIES ARE DROPPED by whoever next holds the lock — the same pid check `BuildsLog.running()`
 *     uses (`BuildsLog.isLive`: alive, and not a recycled pid). Release on success and failure is the
 *     `finally`; a SIGKILLed or signalled process never reaches it, and its dead pid is exactly what frees
 *     its place.
 *   • Running count = the queue's running entries PLUS any ledger-live build the queue does not hold
 *     (`--force`, an older release), because those burn CPU too.
 *
 * MEMORY (#1477), only while the queue is on:
 *   • A MEM row at every queued build's START and DONE, and at most one per `MEM_SAMPLE_EVERY_MS`
 *     machine-wide while the pool is full or anything waits. Waiters (every poll) and running builds (a
 *     timer that never holds the process open) all OFFER to sample; the one that finds
 *     `lastMemSampleMs` stale under the lock stamps it and is the only one that does.
 *   • The memory guard (`experimental.buildQueueMemoryGuard`, opt-in): a build eligible for a free slot
 *     first reads memory, OUTSIDE the lock, then decides UNDER it, and leaves the slot untaken while
 *     `BuildQueueMemory.holdReason` says so — staying at its place, writing a HOLD row, and naming the reason
 *     in its status line. NEVER STARVES: with zero builds running it is admitted whatever the memory. A
 *     hotfix keeps its place at the head and obeys the same hold.
 *
 * LIVE LIMITS (#1482): `maxConcurrentBuilds` and the memory guard are read from `~/.webpieces/config.json`
 * by `BuildQueueLimits` under the queue lock on every join, poll and release — one source of truth, so a
 * raised or lowered limit, or a guard turned on or off, applies to builds already waiting on their next
 * poll, and no two waiters can decide with different numbers. A waiter that sees a change says so.
 *
 * MEMORY PROFILES (#1482): every running build samples its own process tree's RSS every
 * `RSS_SAMPLE_EVERY_MS`, publishing only the LATEST value in its queue entry and keeping only the running
 * MAX in this process. At its end that max becomes `peakMb=` on the DONE row and one entry in its
 * repo+stage profile (`BuildMemoryProfiles`). Admission under the guard then projects memory forward:
 * available now, less what running builds are still expected to grow by, less the new build's expected peak.
 */
@injectable(bindingScopeValues.Singleton)
export class BuildQueue {
    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        private readonly file: BuildQueueFile,
        private readonly buildsLog: BuildsLog,
        private readonly view: BuildQueueView,
        private readonly machine: MachineApi,
        private readonly timer: TimerApi,
        private readonly atomic: AtomicFile,
        private readonly dotDir: DotWebpieces,
        private readonly memory: BuildQueueMemory,
        private readonly limits: BuildQueueLimits,
        private readonly profiles: BuildMemoryProfiles,
    ) {}

    /** The periodic MEM sampler each running build of THIS process keeps, by ticket id; cancelled on release. */
    private readonly samplers = new Map<string, ScheduledTaskDto>();
    /** The ~10s process-tree RSS sampler each running build of THIS process keeps, by ticket id. */
    private readonly rssSamplers = new Map<string, ScheduledTaskDto>();
    /** Each running build's RSS running MAX (MB), by ticket id — the only thing its samples leave behind. */
    private readonly peaks = new Map<string, number>();

    statusPath(homeDir: string): string {
        return path.join(homeDir, HOME_CONFIG_DIR, BUILD_QUEUE_STATUS_FILE);
    }

    detailDir(homeDir: string): string {
        return path.join(homeDir, HOME_CONFIG_DIR, BUILD_DETAIL_DIR);
    }

    /**
     * Take a slot for `request.ticket`, waiting in the queue when there is none. `say` is the caller's
     * console (the gate's `StageOutputLog.say`): it receives the "queued at position N" line, the ~30s
     * status lines, and "slot acquired after Xm Ys".
     */
    async acquire(request: QueueRequest, say: (text: string) => void): Promise<QueueSlot> {
        const home = this.machine.homeDir();
        const expected = this.profiles.expectedPeak(home, request.ticket.repo, request.ticket.by);
        const me = this.entryFor(request, this.timer.now(), home, expected);
        const initial = this.limits.current(home);
        this.startDetailFile(me, request, home, initial, expected);
        // Guard ON: one reading BEFORE the join, so even a light queue never takes a slot into swap.
        const check = initial.memoryGuardMb === null ? null : new MemoryCheck(await this.memory.sample());
        const joined = this.file.withLock(home, (): JoinResult => this.join(me, home, check));
        const placement = joined.placement;
        this.buildsLog.queued(request.ticket, request.startDir, placement, home);
        if (placement.position === 0) {
            const summary = 'Build queue: slot acquired after 0m 00s — a slot was free, no wait.';
            this.appendDetail(me.detail, summary);
            say(`${summary}\n`);
            await this.started(me, home);
            return new QueueSlot(0, summary);
        }
        if (joined.holdReason !== '') {
            this.recordHold(me, joined.limits.max, home, check === null ? null : check.sample, joined.holdReason);
        }
        const queuedLine = `Build queue: queued at position ${String(placement.position)} of ` +
            `${String(placement.length)} (${String(joined.limits.max)} slots, ` +
            `${joined.holdReason === '' ? 'all busy' : 'one free but held for memory'}). Detail: ${me.detail}`;
        this.appendDetail(me.detail, queuedLine);
        say(`\n${queuedLine}\n${this.view.waitingLine(
            this.snapshot(home), me, this.statusPath(home), home, joined.holdReason)}\n`);
        const progress = new WaitProgress(
            joined.holdReason, joined.holdReason === '' ? Number.NEGATIVE_INFINITY : me.enqueuedMs, me.enqueuedMs,
            joined.limits);
        const waitedMs = await this.waitForSlot(me, say, home, progress);
        const summary = `Build queue: queued at position ${String(placement.position)} of ` +
            `${String(placement.length)}; slot acquired after ${this.view.duration(waitedMs)}.`;
        this.appendDetail(me.detail, summary);
        say(`${summary}\n`);
        await this.started(me, home);
        return new QueueSlot(waitedMs, summary);
    }

    /**
     * The build behind `ticket` has ended (#1482): stop sampling its memory, and summarise the samples into
     * the ONE number they leave behind — `ticket.peakMb`, which the ledger's DONE row then carries — and
     * append it to the repo+stage profile. Called before the DONE row; nothing happens when no sample was
     * ever taken (a build shorter than `RSS_SAMPLE_EVERY_MS`, or a probe that could not see it).
     */
    endSampling(ticket: BuildTicket): void {
        this.rssSamplers.get(ticket.id)?.cancel();
        this.rssSamplers.delete(ticket.id);
        const peak = this.peaks.get(ticket.id);
        this.peaks.delete(ticket.id);
        if (peak === undefined) return;
        ticket.peakMb = peak;
        const home = this.machine.homeDir();
        this.file.withLock(home, (): void => this.profiles.record(home, ticket.repo, ticket.by, peak));
    }

    /**
     * Give the slot back (or leave the queue), then write the DONE MEM row. Called from the same `finally`
     * as the ledger's DONE row. Never throws on a memory failure — `BuildQueueMemory.sample` cannot.
     */
    async release(ticketId: string): Promise<void> {
        const home = this.machine.homeDir();
        this.samplers.get(ticketId)?.cancel();
        this.samplers.delete(ticketId);
        this.rssSamplers.get(ticketId)?.cancel();
        this.rssSamplers.delete(ticketId);
        this.peaks.delete(ticketId);
        let detail = '';
        this.file.withLock(home, (): void => {
            const state = this.file.read(home, this.limits.current(home).max);
            for (const e of [...state.running, ...state.waiting]) if (e.id === ticketId) detail = e.detail;
            state.running = state.running.filter((e: QueueEntry): boolean => e.id !== ticketId);
            state.waiting = state.waiting.filter((e: QueueEntry): boolean => e.id !== ticketId);
            this.prune(state);
            this.save(home, state);
        });
        if (detail !== '') this.appendDetail(detail, 'Build finished; slot released.');
        await this.writeMemory(MEM_EVENT_DONE, ticketId, this.counts(home), home);
    }

    /**
     * The queue as a reader sees it, WITHOUT writing anything — what `wp-build-queue` prints. Dead entries
     * are left out of the view but not removed from the file: only a writer holding the lock prunes.
     */
    snapshot(homeDir: string): BuildQueueSnapshot {
        const max = this.limits.current(homeDir).max;
        const state = this.file.read(homeDir, max);
        this.prune(state);
        return new BuildQueueSnapshot(
            this.timer.now(), max, state.running, this.outsideBuilds(state, homeDir), state.waiting);
    }

    /**
     * Prune dead entries and REWRITE the status file whether or not the queue changed — what
     * `wp-build-queue --release` (#1483) calls after closing a dead build in the ledger, since that build
     * leaves the status file's "outside the queue" list without the queue file itself changing.
     */
    refreshStatus(homeDir: string, max: number): void {
        this.file.withLock(homeDir, (): void => {
            const state = this.file.read(homeDir, max);
            this.prune(state);
            this.file.write(homeDir, state);
            this.atomic.writeAtomic(this.statusPath(homeDir), this.view.render(
                new BuildQueueSnapshot(this.timer.now(), state.max, state.running, this.outsideBuilds(state, homeDir),
                    state.waiting), homeDir));
        });
    }

    /** The rendered view for `snapshot` — the same text the status file holds. */
    render(homeDir: string): string {
        return this.view.render(this.snapshot(homeDir), homeDir);
    }

    // ─── INSIDE THE LOCK ──────────────────────────────────────────────────────────────────────────────

    // Join the queue: take a free slot at once when nobody should go first and memory allows (or nothing
    // runs — never starve), else wait in start order.
    private join(me: QueueEntry, home: string, check: MemoryCheck | null): JoinResult {
        const limits = this.limits.current(home);
        const state = this.file.read(home, limits.max);
        this.prune(state);
        const busy = this.busyIds(state, home);
        let holdReason = '';
        if (this.waitersAhead(state, me.hotfix) === 0 && busy.length < limits.max) {
            holdReason = limits.memoryGuardMb === null || busy.length === 0
                ? '' : this.memoryHold(me, state, limits.memoryGuardMb, check);
            if (holdReason === '') {
                me.startedMs = me.enqueuedMs;
                state.running.push(me);
                this.save(home, state);
                return new JoinResult(new QueuedPlacement(0, state.waiting.length, busy, me.detail), '', limits);
            }
        }
        const index = this.insert(state, me);
        this.save(home, state);
        const ahead = [...busy, ...state.waiting.slice(0, index).map((e: QueueEntry): string => e.id)];
        return new JoinResult(
            new QueuedPlacement(index + 1, state.waiting.length, ahead, me.detail), holdReason, limits);
    }

    // One poll, with the limits as the config file says them NOW: STARTED when `me` may start now (and has
    // been moved into `running`); NEEDS_MEMORY when it could but the guard needs a reading (`check` null);
    // HELD when the guard read the memory and said no; else WAIT.
    private poll(me: QueueEntry, home: string, check: MemoryCheck | null): PollOutcome {
        const limits = this.limits.current(home);
        const state = this.file.read(home, limits.max);
        this.prune(state);
        let index = state.waiting.findIndex((e: QueueEntry): boolean => e.id === me.id);
        // Not in the file any more — a hand-edit, or a torn file that was rebuilt. Rejoin at our place.
        if (index === -1) index = this.insert(state, me);
        const busy = this.busyIds(state, home).length;
        if (index >= limits.max - busy) {
            this.save(home, state);
            return new PollOutcome(POLL_WAIT, '', limits);
        }
        // Never starve: with nothing running, memory decides nothing.
        if (limits.memoryGuardMb !== null && busy > 0) {
            if (check === null) {
                this.save(home, state);
                return new PollOutcome(POLL_NEEDS_MEMORY, '', limits);
            }
            const reason = this.memoryHold(me, state, limits.memoryGuardMb, check);
            if (reason !== '') {
                this.save(home, state);
                return new PollOutcome(POLL_HELD, reason, limits);
            }
        }
        state.waiting.splice(index, 1);
        me.startedMs = this.timer.now();
        state.running.push(me);
        this.save(home, state);
        return new PollOutcome(POLL_STARTED, '', limits);
    }

    // The guard's verdict, decided against the queue AS IT IS UNDER THE LOCK — so a build admitted a moment
    // ago already counts at its full expected size, whatever memory read when it was admitted.
    private memoryHold(me: QueueEntry, state: QueueState, guardMb: number, check: MemoryCheck | null): string {
        if (check === null) return 'the memory guard was just turned on; memory is read on the next poll';
        const growth = state.running
            .filter((e: QueueEntry): boolean => e.id !== me.id)
            .reduce((sum: number, e: QueueEntry): number => sum + Math.max(0, e.expectedPeakMb - e.rssMb), 0);
        return this.memory.holdReason(check.sample, state.lastMemSwapUsedMb, guardMb, growth, me.expectedPeakMb);
    }

    // Hotfixes wait ahead of everything else, FIFO among themselves; everything else is plain FIFO.
    private insert(state: QueueState, me: QueueEntry): number {
        if (!me.hotfix) {
            state.waiting.push(me);
            return state.waiting.length - 1;
        }
        const index = state.waiting.filter((e: QueueEntry): boolean => e.hotfix).length;
        state.waiting.splice(index, 0, me);
        return index;
    }

    private waitersAhead(state: QueueState, hotfix: boolean): number {
        return hotfix ? state.waiting.filter((e: QueueEntry): boolean => e.hotfix).length : state.waiting.length;
    }

    // Drop every entry whose process is gone — a killed build or waiter never wedges the queue. "Gone"
    // includes a RECYCLED pid: a process started after the entry joined cannot be the one that joined (#1483).
    private prune(state: QueueState): void {
        const alive = (e: QueueEntry): boolean => this.buildsLog.isLive(e.pid, e.enqueuedMs);
        state.running = state.running.filter(alive);
        state.waiting = state.waiting.filter(alive);
    }

    // The ids holding a slot: the queue's running entries plus ledger-live builds the queue does not hold.
    private busyIds(state: QueueState, home: string): string[] {
        return [
            ...state.running.map((e: QueueEntry): string => e.id),
            ...this.outsideBuilds(state, home).map((b: RunningBuild): string => b.id),
        ];
    }

    private outsideBuilds(state: QueueState, home: string): RunningBuild[] {
        const known = new Set([...state.running, ...state.waiting].map((e: QueueEntry): string => e.id));
        return this.buildsLog.running(home).filter((b: RunningBuild): boolean => !known.has(b.id));
    }

    // Write the queue, and the status file beside it, only when the queue actually changed.
    private save(home: string, state: QueueState): void {
        const before = this.file.exists(home) ? JSON.stringify(this.file.read(home, state.max)) : '';
        if (before === JSON.stringify(state)) return;
        this.file.write(home, state);
        this.atomic.writeAtomic(this.statusPath(home), this.view.render(
            new BuildQueueSnapshot(this.timer.now(), state.max, state.running, this.outsideBuilds(state, home),
                state.waiting), home));
    }

    // ─── WAITING ──────────────────────────────────────────────────────────────────────────────────────

    private waitForSlot(
        me: QueueEntry, say: (text: string) => void, home: string, progress: WaitProgress,
    ): Promise<number> {
        return new Promise<number>((resolve: (waited: number) => void, reject: (err: Error) => void): void => {
            const tick = (): void => {
                // A timer callback: a throw or rejection here would vanish, so it rejects the wait instead.
                void this.step(me, say, home, progress).then(
                    (started: boolean): void => {
                        if (started) resolve(me.startedMs - me.enqueuedMs);
                        else this.schedule(tick);
                    },
                    (err: Error): void => reject(toError(err)),
                );
            };
            this.schedule(tick);
        });
    }

    // One poll of a waiting build: try for a slot (reading memory first when the guard must clear it), say
    // so when the limits changed, offer to take the periodic MEM sample, and print the ~30s status line.
    // True once the build has its slot.
    private async step(me: QueueEntry, say: (text: string) => void, home: string, progress: WaitProgress): Promise<boolean> {
        let outcome = this.file.withLock(home, (): PollOutcome => this.poll(me, home, null));
        let sample: MemorySampleDto | null = null;
        if (outcome.kind === POLL_NEEDS_MEMORY) {
            sample = await this.memory.sample();
            const check = new MemoryCheck(sample);
            outcome = this.file.withLock(home, (): PollOutcome => this.poll(me, home, check));
        }
        this.noticeLimits(me, outcome.limits, progress, say);
        progress.holdReason = outcome.kind === POLL_HELD ? outcome.holdReason : '';
        if (outcome.kind === POLL_HELD && this.timer.now() - progress.lastHoldRowMs >= HOLD_ROW_EVERY_MS) {
            progress.lastHoldRowMs = this.timer.now();
            this.recordHold(me, outcome.limits.max, home, sample, outcome.holdReason);
        }
        if (outcome.kind === POLL_STARTED) return true;
        await this.offerMemorySample(home);
        const now = this.timer.now();
        if (now - progress.lastStatusMs >= QUEUE_STATUS_EVERY_MS) {
            progress.lastStatusMs = now;
            const line = this.view.waitingLine(
                this.snapshot(home), me, this.statusPath(home), home, progress.holdReason);
            this.appendDetail(me.detail, line);
            say(`${line}\n`);
        }
        return false;
    }

    // A waiter whose limits changed under it (#1482) says so once, in its detail file and on its console.
    // eslint-disable-next-line @typescript-eslint/max-params
    private noticeLimits(me: QueueEntry, limits: QueueLimits, progress: WaitProgress, say: (text: string) => void): void {
        const before = progress.limits;
        if (before.max === limits.max && before.memoryGuardMb === limits.memoryGuardMb) return;
        progress.limits = limits;
        const changes: string[] = [];
        if (before.max !== limits.max) {
            changes.push(`experimental.maxConcurrentBuilds ${String(before.max)} → ${String(limits.max)}`);
        }
        if (before.memoryGuardMb !== limits.memoryGuardMb) {
            changes.push(`experimental.buildQueueMemoryGuard ${this.guardText(before.memoryGuardMb)} → ` +
                this.guardText(limits.memoryGuardMb));
        }
        const line = `Build queue: ~/.webpieces/config.json changed while this build waited — ` +
            `${changes.join(', ')}. Applied from this poll on.`;
        this.appendDetail(me.detail, line);
        say(`${line}\n`);
    }

    private guardText(mb: number | null): string {
        return mb === null ? 'OFF' : `${String(mb)} MB`;
    }

    private schedule(tick: () => void): void {
        // HOLDING the process: while a build waits, this timer is the only thing keeping the command alive.
        this.timer.scheduleHoldingProcess(QUEUE_POLL_MS, new TaskDto('build-queue poll', tick));
    }

    // ─── MEMORY (#1477, #1482) ────────────────────────────────────────────────────────────────────────

    // A build just took its slot: the START MEM row, then this process's periodic samplers for as long as
    // the build runs — the machine-wide MEM row (so a full pool with nobody waiting is still sampled once a
    // minute), and the build's own process-tree RSS every RSS_SAMPLE_EVERY_MS.
    private async started(me: QueueEntry, home: string): Promise<void> {
        await this.writeMemory(MEM_EVENT_START, me.id, this.counts(home), home);
        this.scheduleSampler(me.id, home);
        this.scheduleRssSampler(me, home);
    }

    private scheduleSampler(ticketId: string, home: string): void {
        const tick = (): void => {
            void this.offerMemorySample(home).then(
                (): void => {
                    if (this.samplers.has(ticketId)) this.scheduleSampler(ticketId, home);
                },
                // webpieces-disable catch-must-propagate -- a sampler that cannot write stops sampling; the build it rides on must never fail for it
                (err: Error): void => {
                    const error = toError(err);
                    void error;
                    this.samplers.delete(ticketId);
                },
            );
        };
        // NOT holding the process: this rides on a running build and must never keep a finished command alive.
        this.samplers.set(ticketId, this.timer.schedule(MEM_SAMPLE_EVERY_MS, new TaskDto('build-queue memory sample', tick)));
    }

    private scheduleRssSampler(me: QueueEntry, home: string): void {
        const tick = (): void => {
            void this.sampleRss(me, home).then(
                (): void => {
                    if (this.rssSamplers.has(me.id)) this.scheduleRssSampler(me, home);
                },
                // webpieces-disable catch-must-propagate -- a sampler that cannot write stops sampling; the build it rides on must never fail for it
                (err: Error): void => {
                    const error = toError(err);
                    void error;
                    this.rssSamplers.delete(me.id);
                },
            );
        };
        // NOT holding the process, for the same reason as the MEM sampler.
        this.rssSamplers.set(me.id, this.timer.schedule(RSS_SAMPLE_EVERY_MS, new TaskDto('build-queue rss sample', tick)));
    }

    // One sample of this build's own process tree: the running max stays in THIS process; only the latest
    // value goes into its queue entry, where another build's admission can see how much it has yet to grow.
    private async sampleRss(me: QueueEntry, home: string): Promise<void> {
        const rss = await this.memory.processTreeRssMb(me.pid);
        if (rss === null || !this.rssSamplers.has(me.id)) return;
        this.peaks.set(me.id, Math.max(this.peaks.get(me.id) ?? 0, rss));
        this.file.withLock(home, (): void => {
            const state = this.file.read(home, this.limits.current(home).max);
            const entry = state.running.find((e: QueueEntry): boolean => e.id === me.id);
            if (entry === undefined) return;
            entry.rssMb = rss;
            this.save(home, state);
        });
    }

    // Offer to take the periodic MEM sample: only when the pool is full or a build waits, and only when
    // nobody on the machine has claimed one within MEM_SAMPLE_EVERY_MS — the claim is the stamp, under the lock.
    private async offerMemorySample(home: string): Promise<void> {
        const claim = this.file.withLock(home, (): QueueCounts | null => {
            const max = this.limits.current(home).max;
            const state = this.file.read(home, max);
            this.prune(state);
            const busy = this.busyIds(state, home);
            const now = this.timer.now();
            if (now - state.lastMemSampleMs < MEM_SAMPLE_EVERY_MS) return null;
            if (busy.length < max && state.waiting.length === 0) return null;
            state.lastMemSampleMs = now;
            this.save(home, state);
            return new QueueCounts(busy, state.waiting.length);
        });
        if (claim !== null) await this.writeMemory(MEM_EVENT_TICK, '', claim, home);
    }

    // One MEM row, and — when the reading is usable — the new swap baseline the guard measures "rising" from.
    // eslint-disable-next-line @typescript-eslint/max-params
    private async writeMemory(event: string, buildId: string, counts: QueueCounts, home: string): Promise<void> {
        const sample = await this.memory.sample();
        const max = this.limits.current(home).max;
        this.buildsLog.memory(
            new MemoryReading(this.timer.now(), event, buildId, sample, counts.runningIds, counts.queued, max), home);
        if (sample === null) return;
        this.file.withLock(home, (): void => {
            const state = this.file.read(home, this.limits.current(home).max);
            state.lastMemSwapUsedMb = sample.swapUsedMb;
            this.save(home, state);
        });
    }

    // A HOLD row and a detail-file line: this build left a free slot untaken, and why.
    // eslint-disable-next-line @typescript-eslint/max-params
    private recordHold(me: QueueEntry, max: number, home: string, sample: MemorySampleDto | null, reason: string): void {
        const counts = this.counts(home);
        this.buildsLog.hold(
            new MemoryReading(this.timer.now(), '', me.id, sample, counts.runningIds, counts.queued, max), reason, home);
        this.appendDetail(me.detail, `Slot free but holding for memory: ${reason}`);
    }

    // The queue's shape as a reader sees it — for a row that records it, never for a decision.
    private counts(home: string): QueueCounts {
        const snapshot = this.snapshot(home);
        return new QueueCounts([
            ...snapshot.running.map((e: QueueEntry): string => e.id),
            ...snapshot.outside.map((b: RunningBuild): string => b.id),
        ], snapshot.waiting.length);
    }

    // ─── THE PER-BUILD DETAIL FILE ────────────────────────────────────────────────────────────────────

    // eslint-disable-next-line @typescript-eslint/max-params
    private entryFor(request: QueueRequest, nowMs: number, home: string, expected: ExpectedPeak): QueueEntry {
        // `20261202T130501Z` — sorts chronologically, which is what retention relies on.
        const stamp = new Date(nowMs).toISOString().replace(/\.\d+Z$/, 'Z').replace(/[-:]/g, '');
        return new QueueEntry(
            request.ticket.id, this.machine.pid(), request.ticket.by, request.ticket.repo,
            this.dotDir.worktreeName(request.startDir) || 'primary', gitCheckout.branch(request.startDir) ?? '',
            request.ticket.workTicket, request.hotfix, nowMs, 0, path.join(this.detailDir(home), `${stamp}-${request.ticket.id}.log`),
            expected.mb, 0);
    }

    // Retention first (newest BUILD_DETAIL_KEEP - 1 survive), then this build's header.
    // eslint-disable-next-line @typescript-eslint/max-params
    private startDetailFile(
        me: QueueEntry, request: QueueRequest, home: string, limits: QueueLimits, expected: ExpectedPeak,
    ): void {
        const dir = this.detailDir(home);
        fs.mkdirSync(dir, { recursive: true });
        const names = fs.readdirSync(dir).filter((n: string): boolean => n.endsWith('.log')).sort();
        for (const old of names.slice(0, Math.max(0, names.length - (BUILD_DETAIL_KEEP - 1)))) {
            fs.rmSync(path.join(dir, old), { force: true });
        }
        this.appendDetail(me.detail,
            `id=${me.id} stage=${me.by} repo=${me.repo} tree=${me.tree} branch=${me.branch} ` +
            `hotfix=${String(me.hotfix)} pid=${String(me.pid)} max=${String(limits.max)} ` +
            `memoryGuard=${this.guardText(limits.memoryGuardMb)}\n` +
            `Build output: ${request.buildLogPath}\n` +
            `Expected peak memory: ${String(expected.mb)} MB (${this.expectedSource(expected)}).`);
    }

    private expectedSource(expected: ExpectedPeak): string {
        if (expected.known) return 'the max of this repo and stage\'s recent peaks';
        if (expected.mb === 0) return 'no memory profile exists yet';
        return 'no history for this repo and stage, so the largest known profile';
    }

    private appendDetail(file: string, text: string): void {
        fs.appendFileSync(file, `${new Date(this.timer.now()).toISOString()} ${text}\n`);
    }
}
