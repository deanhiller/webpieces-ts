import * as fs from 'fs';
import * as path from 'path';
import { injectable, bindingScopeValues } from 'inversify';

import { AtomicFile, DotWebpieces, gitCheckout, MachineApi, TaskDto, TimerApi } from '@webpieces/tooling-common';
import { toError } from '@webpieces/tooling-common/to-error';
import { BuildsLog, BuildTicket, QueuedPlacement, RunningBuild } from './builds-log';
import { BuildQueueFile, QueueEntry, QueueState } from './build-queue-file';
import { BuildQueueSnapshot, BuildQueueView } from './build-queue-view';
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

/** Where in the queue a build goes — `BuildGateOptions.queuePlace`. */
export const QUEUE_PLACE_FIFO = 'FIFO';
/** `wp-upsert-hotfix-pr`: ahead of every non-hotfix waiter, FIFO among hotfixes, never pre-empting a build. */
export const QUEUE_PLACE_HOTFIX_FIRST = 'HOTFIX_FIRST';
/** `wp-build --force`: does not queue at all (the ledger still sees it, so it still counts against slots). */
export const QUEUE_PLACE_SKIP = 'SKIP_QUEUE';
export type QueuePlace = typeof QUEUE_PLACE_FIFO | typeof QUEUE_PLACE_HOTFIX_FIRST | typeof QUEUE_PLACE_SKIP;

/** What a build brings to the queue. Data-only. */
export class QueueRequest {
    ticket: BuildTicket;
    startDir: string;
    hotfix: boolean;
    max: number;
    /** The build's own output file (`build.log` …), which its detail file points at. */
    buildLogPath: string;

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(ticket: BuildTicket, startDir: string, hotfix: boolean, max: number, buildLogPath: string) {
        this.ticket = ticket;
        this.startDir = startDir;
        this.hotfix = hotfix;
        this.max = max;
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
 *     uses (`MachineApi.isAlive`). Release on success and failure is the `finally`; a SIGKILLed or
 *     signalled process never reaches it, and its dead pid is exactly what frees its place.
 *   • Running count = the queue's running entries PLUS any ledger-live build the queue does not hold
 *     (`--force`, an older release), because those burn CPU too.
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
    ) {}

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
        const me = this.entryFor(request, this.timer.now(), home);
        this.startDetailFile(me, request, home);
        const placement = this.file.withLock(home, (): QueuedPlacement => this.join(me, request, home));
        this.buildsLog.queued(request.ticket, request.startDir, placement, home);
        if (placement.position === 0) {
            const summary = 'Build queue: slot acquired after 0m 00s — a slot was free, no wait.';
            this.appendDetail(me.detail, summary);
            say(`${summary}\n`);
            return new QueueSlot(0, summary);
        }
        const queuedLine = `Build queue: queued at position ${String(placement.position)} of ` +
            `${String(placement.length)} (${String(request.max)} slots, all busy). Detail: ${me.detail}`;
        this.appendDetail(me.detail, queuedLine);
        say(`\n${queuedLine}\n${this.view.waitingLine(this.snapshot(home, request.max), me, this.statusPath(home), home)}\n`);
        const waitedMs = await this.waitForSlot(me, request, say, home);
        const summary = `Build queue: queued at position ${String(placement.position)} of ` +
            `${String(placement.length)}; slot acquired after ${this.view.duration(waitedMs)}.`;
        this.appendDetail(me.detail, summary);
        say(`${summary}\n`);
        return new QueueSlot(waitedMs, summary);
    }

    /** Give the slot back (or leave the queue). Called from the same `finally` as the ledger's DONE row. */
    release(ticketId: string, max: number): void {
        const home = this.machine.homeDir();
        let detail = '';
        this.file.withLock(home, (): void => {
            const state = this.file.read(home, max);
            for (const e of [...state.running, ...state.waiting]) if (e.id === ticketId) detail = e.detail;
            state.running = state.running.filter((e: QueueEntry): boolean => e.id !== ticketId);
            state.waiting = state.waiting.filter((e: QueueEntry): boolean => e.id !== ticketId);
            this.prune(state);
            this.save(home, state);
        });
        if (detail !== '') this.appendDetail(detail, 'Build finished; slot released.');
    }

    /**
     * The queue as a reader sees it, WITHOUT writing anything — what `wp-build-queue` prints. Dead entries
     * are left out of the view but not removed from the file: only a writer holding the lock prunes.
     */
    snapshot(homeDir: string, max: number): BuildQueueSnapshot {
        const state = this.file.read(homeDir, max);
        this.prune(state);
        return new BuildQueueSnapshot(
            this.timer.now(), max, state.running, this.outsideBuilds(state, homeDir), state.waiting);
    }

    /** The rendered view for `snapshot` — the same text the status file holds. */
    render(homeDir: string, max: number): string {
        return this.view.render(this.snapshot(homeDir, max), homeDir);
    }

    // ─── INSIDE THE LOCK ──────────────────────────────────────────────────────────────────────────────

    // Join the queue: take a free slot at once when nobody should go first, else wait in start order.
    private join(me: QueueEntry, request: QueueRequest, home: string): QueuedPlacement {
        const state = this.file.read(home, request.max);
        this.prune(state);
        const busy = this.busyIds(state, home);
        if (this.waitersAhead(state, me.hotfix) === 0 && busy.length < request.max) {
            me.startedMs = me.enqueuedMs;
            state.running.push(me);
            this.save(home, state);
            return new QueuedPlacement(0, state.waiting.length, busy, me.detail);
        }
        const index = this.insert(state, me);
        this.save(home, state);
        const ahead = [...busy, ...state.waiting.slice(0, index).map((e: QueueEntry): string => e.id)];
        return new QueuedPlacement(index + 1, state.waiting.length, ahead, me.detail);
    }

    // One poll: true when `me` may start now (and has been moved into `running`).
    private poll(me: QueueEntry, request: QueueRequest, home: string): boolean {
        const state = this.file.read(home, request.max);
        this.prune(state);
        let index = state.waiting.findIndex((e: QueueEntry): boolean => e.id === me.id);
        // Not in the file any more — a hand-edit, or a torn file that was rebuilt. Rejoin at our place.
        if (index === -1) index = this.insert(state, me);
        const free = request.max - this.busyIds(state, home).length;
        if (index >= free) {
            this.save(home, state);
            return false;
        }
        state.waiting.splice(index, 1);
        me.startedMs = this.timer.now();
        state.running.push(me);
        this.save(home, state);
        return true;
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

    // Drop every entry whose process is gone — a killed build or waiter never wedges the queue.
    private prune(state: QueueState): void {
        const alive = (e: QueueEntry): boolean => this.machine.isAlive(e.pid);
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

    private waitForSlot(me: QueueEntry, request: QueueRequest, say: (text: string) => void, home: string): Promise<number> {
        return new Promise<number>((resolve: (waited: number) => void, reject: (err: Error) => void): void => {
            let lastStatusMs = me.enqueuedMs;
            const tick = (): void => {
                // webpieces-disable no-unmanaged-exceptions -- a timer callback: a throw here would vanish, so it rejects the wait instead
                // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
                try {
                    if (this.file.withLock(home, (): boolean => this.poll(me, request, home))) {
                        resolve(me.startedMs - me.enqueuedMs);
                        return;
                    }
                    const now = this.timer.now();
                    if (now - lastStatusMs >= QUEUE_STATUS_EVERY_MS) {
                        lastStatusMs = now;
                        const line = this.view.waitingLine(this.snapshot(home, request.max), me, this.statusPath(home), home);
                        this.appendDetail(me.detail, line);
                        say(`${line}\n`);
                    }
                    this.schedule(tick);
                } catch (err: unknown) {
                    const error = toError(err);
                    reject(error);
                }
            };
            this.schedule(tick);
        });
    }

    private schedule(tick: () => void): void {
        // HOLDING the process: while a build waits, this timer is the only thing keeping the command alive.
        this.timer.scheduleHoldingProcess(QUEUE_POLL_MS, new TaskDto('build-queue poll', tick));
    }

    // ─── THE PER-BUILD DETAIL FILE ────────────────────────────────────────────────────────────────────

    private entryFor(request: QueueRequest, nowMs: number, home: string): QueueEntry {
        // `20261202T130501Z` — sorts chronologically, which is what retention relies on.
        const stamp = new Date(nowMs).toISOString().replace(/\.\d+Z$/, 'Z').replace(/[-:]/g, '');
        return new QueueEntry(
            request.ticket.id, this.machine.pid(), request.ticket.by, request.ticket.repo,
            this.dotDir.worktreeName(request.startDir) || 'primary', gitCheckout.branch(request.startDir) ?? '',
            request.hotfix, nowMs, 0, path.join(this.detailDir(home), `${stamp}-${request.ticket.id}.log`));
    }

    // Retention first (newest BUILD_DETAIL_KEEP - 1 survive), then this build's header.
    private startDetailFile(me: QueueEntry, request: QueueRequest, home: string): void {
        const dir = this.detailDir(home);
        fs.mkdirSync(dir, { recursive: true });
        const names = fs.readdirSync(dir).filter((n: string): boolean => n.endsWith('.log')).sort();
        for (const old of names.slice(0, Math.max(0, names.length - (BUILD_DETAIL_KEEP - 1)))) {
            fs.rmSync(path.join(dir, old), { force: true });
        }
        this.appendDetail(me.detail,
            `id=${me.id} stage=${me.by} repo=${me.repo} tree=${me.tree} branch=${me.branch} ` +
            `hotfix=${String(me.hotfix)} pid=${String(me.pid)} max=${String(request.max)}\n` +
            `Build output: ${request.buildLogPath}`);
    }

    private appendDetail(file: string, text: string): void {
        fs.appendFileSync(file, `${new Date(this.timer.now()).toISOString()} ${text}\n`);
    }
}
