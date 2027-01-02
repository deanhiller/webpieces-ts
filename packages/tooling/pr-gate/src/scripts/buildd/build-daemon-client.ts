import * as path from 'path';
import { injectable, bindingScopeValues } from 'inversify';
import { BuildsLog, CliExitError, HOME_CONFIG_DIR, QueuedPlacement } from '@webpieces/rules-config';
import { DotWebpieces, gitCheckout, MachineApi, TaskDto, TimerApi } from '@webpieces/tooling-common';
import { toError } from '@webpieces/tooling-common/to-error';

import { BuildDaemonHostApi, DaemonConnection } from './build-daemon-host-api';
import {
    AcquireMessage, AdmitMessage, BUILDD_LOG_FILE, BUILDD_PROTOCOL, BUILDD_SOCKET_FILE, DaemonMessage, HelloMessage,
    PreemptMessage, PrioritizeMessage, QueuePriority, RejectMessage, ReleaseMessage, ReleaseVersion, StatusMessage, WaitMessage,
    WORK_KIND_BUILD, WorkKind, WorkPricing,
} from './build-daemon-protocol';

/** How long between attempts to reach a daemon that is starting, restarting or being upgraded. */
export const CONNECT_RETRY_MS = 250;
/** How many attempts (≈ 10 s) before a build that cannot reach any daemon FAILS. */
export const CONNECT_ATTEMPTS = 40;
/** How long one reply may take before the daemon is treated as unreachable. */
export const REPLY_TIMEOUT_MS = 10_000;

/** What one build tells the daemon about itself. Data-only. */
export class DaemonBuildRequest {
    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        readonly id: string,
        /** The checkout the build runs in — a linked worktree or the primary clone. */
        readonly treeRoot: string,
        /** The MAIN repo root (`DotWebpieces.primaryRoot`) — what priority lanes match on. */
        readonly repo: string,
        readonly stage: string,
        readonly hotfix: boolean,
        /** The tracker ticket (`gh 1495`), or '' while no caller passes one. */
        readonly ticket: string,
        /** (#1504) `build` for every `wp-*` build; `deploy` / `terraform` from the public `BuildDaemonQueue`. */
        readonly kind: WorkKind,
        /**
         * (#1508) NORMAL, HIGH, an EMERGENCY a human already confirmed at the CLI's prompt (#1516), or (#1584) a HOTFIX
         * whose `/hotfix/` branch the caller already checked.
         */
        readonly priority: QueuePriority,
        /** (#1584) Who asked for `priority` — `PriorityEscalation.attestedFor`: `human` | `agent` | ''. */
        readonly attested: string,
    ) {}
}

/** The release THIS client runs — what it says in `hello`, and what it compares the daemon against. */
@injectable(bindingScopeValues.Singleton)
export class BuildDaemonVersion {
    constructor(private readonly buildsLog: BuildsLog) {}

    current(): string {
        return this.buildsLog.executingVersion();
    }
}

/**
 * One build's place with the daemon, for as long as the build lives — across pre-emptions and across a
 * daemon restart. Created and driven only by `BuildDaemonClient`.
 */
export class DaemonLease {
    /** Admitted and building now. */
    running = false;
    startedMs = 0;
    preemptions = 0;
    /** Where it first waited — its QUEUED row — or null when it was admitted at once. */
    firstPlacement: QueuedPlacement | null = null;
    released = false;
    /** (#1539) The daemon rejected it AFTER it had waited — a lowered deploy admit mark — not at its first join. */
    rejectedWhileWaiting = false;
    /** The daemon could not be reached again; the build runs on unqueued, never killed for it. */
    detached = false;
    connection: DaemonConnection | null = null;
    /** Its first `acquire` has been sent; every later one is a RE-announce, which is never refused. */
    private joined = false;
    private waitingSince: number;
    private preemptedFlag = false;
    private lastWaitLine = '';
    private admitWaiter: ((waitedMs: number) => void) | null = null;
    private failWaiter: ((err: Error) => void) | null = null;
    /** An admit (or a loss) that arrived before anybody awaited `admitted()`. */
    private pendingWaitedMs: number | null = null;
    private pendingFailure: Error | null = null;
    private preemptHandler: () => void = (): void => undefined;
    private queuedHandler: (placement: QueuedPlacement) => void = (): void => undefined;

    constructor(readonly request: DaemonBuildRequest, readonly enqueuedMs: number, readonly say: (text: string) => void) {
        this.waitingSince = enqueuedMs;
    }

    /** Resolves with how long it waited, once the daemon admits it (again, after a pre-emption). */
    admitted(): Promise<number> {
        return new Promise<number>((resolve: (ms: number) => void, reject: (err: Error) => void): void => {
            if (this.pendingFailure !== null) {
                reject(this.pendingFailure);
                return;
            }
            if (this.pendingWaitedMs !== null) {
                const waited = this.pendingWaitedMs;
                this.pendingWaitedMs = null;
                resolve(waited);
                return;
            }
            this.admitWaiter = resolve;
            this.failWaiter = reject;
        });
    }

    /** `handler` runs when the daemon pre-empts the running build. */
    onPreempt(handler: () => void): void {
        this.preemptHandler = handler;
    }

    /** `handler` runs once, the first time this build is made to wait — the ledger's QUEUED row. */
    onQueued(handler: (placement: QueuedPlacement) => void): void {
        this.queuedHandler = handler;
        if (this.firstPlacement !== null) handler(this.firstPlacement);
    }

    /** True when the attempt that just ended was stopped by a pre-emption. Reading it clears it. */
    takePreempted(): boolean {
        const was = this.preemptedFlag;
        this.preemptedFlag = false;
        return was;
    }

    acquireMessage(pid: number, tree: string, branch: string): AcquireMessage {
        const r = this.request;
        const firstJoin = !this.joined;
        this.joined = true;
        return new AcquireMessage(r.id, r.repo, r.ticket, pid, r.stage, tree, branch, r.hotfix, this.enqueuedMs,
            this.running, this.startedMs, this.preemptions, r.kind, new WorkPricing().weightOf(r.kind), firstJoin, r.priority,
            r.attested);
    }

    /**
     * (#1508) The daemon rejected this work — a NORMAL deploy at or above the deploy admit mark — at its first join,
     * or (#1539) on a later tick while it waited.
     */
    onReject(m: RejectMessage): void {
        if (this.running) return;
        this.rejectedWhileWaiting = this.firstPlacement !== null;
        this.fail(new CliExitError(1, `\n❌ Build daemon: this ${this.request.kind} was REJECTED — ${m.reason}. ` +
            'It did NOT run.\n'));
    }

    onWait(m: WaitMessage): void {
        if (this.firstPlacement === null) {
            this.firstPlacement = new QueuedPlacement(m.position, m.length);
            this.queuedHandler(this.firstPlacement);
        }
        const line = `Build daemon: waiting — position ${String(m.position)} of ${String(m.length)}` +
            `${m.reason === '' ? '' : `; ${m.reason}`}.`;
        if (line === this.lastWaitLine) return;
        const first = this.lastWaitLine === '';
        this.lastWaitLine = line;
        this.say(`${line}\n`);
        if (first) {
            this.say('The build starts by itself the moment it is admitted, in this same command. Re-running the ' +
                'command or starting another build only joins the line again, and checking `pnpm wp-build-queue` ' +
                'every few seconds wastes tokens — waiting on this one call is the efficient option. Its id in ' +
                `\`pnpm wp-build-queue\` is ${this.request.id}.\n`);
        }
    }

    onAdmit(nowMs: number): void {
        // Already running: this is the daemon acknowledging a re-announce after a reconnect.
        if (this.running) return;
        this.running = true;
        this.startedMs = nowMs;
        this.lastWaitLine = '';
        const waiter = this.admitWaiter;
        this.admitWaiter = null;
        this.failWaiter = null;
        if (waiter === null) this.pendingWaitedMs = nowMs - this.waitingSince;
        else waiter(nowMs - this.waitingSince);
    }

    onPreemptMessage(m: PreemptMessage, nowMs: number): void {
        if (!this.running) return;
        // Only an OLDER daemon, which predates kinds, can ask (#1504): a deploy is never stopped half way.
        if (this.request.kind !== WORK_KIND_BUILD) {
            this.say(`Build daemon: an older wp-buildd asked to pre-empt this ${this.request.kind} (${m.reason}); ` +
                `a ${this.request.kind} is never stopped half way, so it continues.\n`);
            return;
        }
        this.preemptions += 1;
        this.running = false;
        this.waitingSince = nowMs;
        this.preemptedFlag = true;
        this.say(`\nBuild daemon: this build was PRE-EMPTED — ${m.reason}. It is stopped now and re-runs ` +
            'automatically, first in line, once memory allows; nx\'s cache makes the re-run cheap.\n');
        this.preemptHandler();
    }

    /** The daemon is gone for good: a waiting build fails; a running one carries on unqueued. */
    lose(why: string): void {
        this.detached = true;
        if (!this.running) {
            this.fail(new CliExitError(1, `\n❌ Build daemon: ${why}. This build did NOT run — webpieces never ` +
                'runs a build the daemon has not admitted.\n'));
            return;
        }
        this.say(`Build daemon: ${why}. This build is already running and continues unqueued.\n`);
    }

    // A waiting build that will never be admitted: reject whoever awaits `admitted()`, or the next to await it.
    private fail(failure: Error): void {
        const fail = this.failWaiter;
        this.admitWaiter = null;
        this.failWaiter = null;
        if (fail === null) this.pendingFailure = failure;
        else fail(failure);
    }
}

/** One connection plus the replies it is waiting for, by message type. */
class DaemonLink {
    /** Replies awaited, by message type; a close answers every one of them with null at once. */
    readonly waiters = new Map<string, (m: DaemonMessage | null) => void>();
    hello: HelloMessage | null = null;
    closed = false;
    /** What else must happen when this connection closes — a lease reconnecting. */
    onClosed: () => void = (): void => undefined;

    constructor(readonly connection: DaemonConnection) {}

    close(): void {
        if (this.closed) return;
        this.closed = true;
        const pending = [...this.waiters.values()];
        this.waiters.clear();
        for (const waiter of pending) waiter(null);
        this.onClosed();
    }
}

/**
 * THE ONE CLIENT of the build daemon (#1495). Nothing else in the codebase talks to `wp-buildd`: every build
 * path reaches it through `BuildAffected`, and `wp-build-queue` asks it for `status` here.
 *
 *   • NO DAEMON → start one (lazy; no launchd install). If none can be reached the build FAILS — Dean:
 *     fail rather than risk the machine.
 *   • DAEMON OLDER than this client → start this release's daemon, which takes the old one over.
 *   • DAEMON NEWER → it still serves this client, and its `hello` carries `upgrade.latest`, printed once per
 *     build as advice that never fails anything.
 *   • CONNECTION LOST → reconnect and re-announce "running since T" / "waiting since T".
 */
@injectable(bindingScopeValues.Singleton)
export class BuildDaemonClient {
    private readonly versions = new ReleaseVersion();

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        private readonly host: BuildDaemonHostApi,
        private readonly machine: MachineApi,
        private readonly timer: TimerApi,
        private readonly dotDir: DotWebpieces,
        private readonly version: BuildDaemonVersion,
    ) {}

    /** Join the daemon's line. Throws CliExitError when no daemon can be started or reached. */
    async acquire(request: DaemonBuildRequest, say: (text: string) => void): Promise<DaemonLease> {
        const lease = new DaemonLease(request, this.timer.now(), say);
        const link = await this.open(true, say);
        if (link === null) {
            throw new CliExitError(1, `\n❌ Build daemon: could not start or reach wp-buildd at ` +
                `${this.socketPath()}. This build did NOT run — webpieces never runs a build the daemon has not ` +
                `admitted. The daemon's own log: ${this.daemonLog()}\n`);
        }
        this.adviseUpgrade(link, request, say);
        this.attach(lease, link);
        return lease;
    }

    /** The build ended: give the slot back. Resolves with the daemon's observed peak (MB), or null. */
    async release(lease: DaemonLease): Promise<number | null> {
        lease.released = true;
        const connection = lease.connection;
        if (connection === null || lease.detached) return null;
        const link = this.linkOf(connection);
        const reply = await this.request(link, new ReleaseMessage(lease.request.id, 0));
        connection.close();
        return reply instanceof ReleaseMessage && reply.peakMb > 0 ? reply.peakMb : null;
    }

    /** The daemon's rendered view, or null when no daemon is running. Never starts one. */
    async status(): Promise<string | null> {
        const link = await this.connect();
        if (link === null) return null;
        const reply = await this.request(link, new StatusMessage(''));
        link.connection.close();
        return reply instanceof StatusMessage ? reply.text : null;
    }

    /**
     * (#1508) Re-level one waiting entry by hand to `level`; (#1584) `attested` is who asked. The daemon's answer, or
     * null when no daemon is running. Never starts one.
     */
    async prioritize(id: string, level: QueuePriority, attested: string): Promise<PrioritizeMessage | null> {
        const link = await this.connect();
        if (link === null) return null;
        const reply = await this.request(link, new PrioritizeMessage(id, level, '', attested));
        link.connection.close();
        return reply instanceof PrioritizeMessage ? reply : null;
    }

    socketPath(): string {
        return path.join(this.machine.homeDir(), HOME_CONFIG_DIR, BUILDD_SOCKET_FILE);
    }

    private daemonLog(): string {
        return path.join(this.machine.homeDir(), HOME_CONFIG_DIR, BUILDD_LOG_FILE);
    }

    // ─── CONNECTING ───────────────────────────────────────────────────────────────────────────────────

    // A link to a daemon at least as new as this client when one can be had; null when none answers.
    private async open(start: boolean, say: (text: string) => void): Promise<DaemonLink | null> {
        let link = await this.connect();
        if (link === null && start) {
            if (!this.startDaemon(say)) return null;
            link = await this.connectPolling();
        }
        const theirs = link?.hello?.version ?? '';
        if (link === null || !this.versions.isNewer(this.version.current(), theirs)) return link;
        say(`Build daemon: the running wp-buildd ${theirs} is older than this webpieces ` +
            `${this.version.current()}; starting ${this.version.current()}, which takes it over. Running builds ` +
            'are not affected.\n');
        // The older daemon keeps serving when this release's cannot be launched — never a reason to fail.
        if (!this.startDaemon(say)) return link;
        link.connection.close();
        return this.connectPolling();
    }

    // True once launched; false (having said why) when the launch itself failed.
    private startDaemon(say: (text: string) => void): boolean {
        const why = this.host.startDaemon(this.daemonLog());
        if (why !== '') say(`Build daemon: could not launch wp-buildd: ${why}\n`);
        return why === '';
    }

    private async connectPolling(): Promise<DaemonLink | null> {
        for (let attempt = 0; attempt < CONNECT_ATTEMPTS; attempt += 1) {
            const link = await this.connect();
            if (link !== null && !this.versions.isNewer(this.version.current(), link.hello?.version ?? '')) return link;
            if (link !== null && attempt === CONNECT_ATTEMPTS - 1) return link;
            link?.connection.close();
            await this.delay(CONNECT_RETRY_MS);
        }
        return null;
    }

    // One connection with its hello exchanged, or null.
    private async connect(): Promise<DaemonLink | null> {
        const connection = await this.host.connect(this.socketPath());
        if (connection === null) return null;
        const link = new DaemonLink(connection);
        this.links.set(connection, link);
        connection.onMessage((m: DaemonMessage): void => this.route(link, m));
        connection.onClose((): void => {
            this.links.delete(connection);
            link.close();
        });
        const reply = await this.request(link, new HelloMessage(BUILDD_PROTOCOL, this.version.current(), null));
        if (!(reply instanceof HelloMessage)) {
            connection.close();
            return null;
        }
        link.hello = reply;
        return link;
    }

    private readonly links = new Map<DaemonConnection, DaemonLink>();
    private readonly leases = new Map<DaemonConnection, DaemonLease>();

    private linkOf(connection: DaemonConnection): DaemonLink {
        return this.links.get(connection) ?? new DaemonLink(connection);
    }

    private attach(lease: DaemonLease, link: DaemonLink): void {
        lease.connection = link.connection;
        this.leases.set(link.connection, lease);
        link.onClosed = (): void => {
            this.leases.delete(link.connection);
            if (!lease.released) void this.reconnect(lease);
        };
        const tree = this.dotDir.worktreeName(lease.request.treeRoot) || 'primary';
        link.connection.send(lease.acquireMessage(this.machine.pid(), tree, this.branchOf(lease.request.treeRoot)));
    }

    private branchOf(treeRoot: string): string {
        return gitCheckout.branch(treeRoot) ?? '';
    }

    // The daemon went away (an upgrade, a crash): find one again and re-announce, keeping our place.
    private async reconnect(lease: DaemonLease): Promise<void> {
        lease.say('Build daemon: lost the connection to wp-buildd; reconnecting — this build keeps its place.\n');
        let lastError = 'the daemon never answered';
        for (let attempt = 0; attempt < CONNECT_ATTEMPTS; attempt += 1) {
            await this.delay(CONNECT_RETRY_MS);
            if (lease.released) return;
            // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
            try {
                const link = await this.open(attempt >= 2, lease.say);
                if (link !== null) {
                    this.attach(lease, link);
                    return;
                }
                // webpieces-disable catch-must-propagate -- one failed attempt is retried; giving up is reported through lease.lose below
            } catch (err: unknown) {
                const error = toError(err);
                lastError = error.message;
            }
        }
        lease.lose(`could not reach wp-buildd again after ${String(CONNECT_ATTEMPTS)} attempts (last: ${lastError})`);
    }

    // ─── MESSAGES ─────────────────────────────────────────────────────────────────────────────────────

    private route(link: DaemonLink, m: DaemonMessage): void {
        const waiter = link.waiters.get(m.type);
        if (waiter !== undefined) {
            link.waiters.delete(m.type);
            waiter(m);
            return;
        }
        const lease = this.leases.get(link.connection);
        if (lease === undefined) return;
        if (m instanceof WaitMessage) lease.onWait(m);
        else if (m instanceof AdmitMessage) lease.onAdmit(this.timer.now());
        else if (m instanceof PreemptMessage) lease.onPreemptMessage(m, this.timer.now());
        else if (m instanceof RejectMessage) lease.onReject(m);
    }

    // Send `m` and wait for the reply of the same type; null on timeout or a closed connection.
    private request(link: DaemonLink, m: DaemonMessage): Promise<DaemonMessage | null> {
        return new Promise<DaemonMessage | null>((resolve: (reply: DaemonMessage | null) => void): void => {
            if (link.closed) {
                resolve(null);
                return;
            }
            const deadline = this.timer.schedule(REPLY_TIMEOUT_MS, new TaskDto('buildd reply deadline', (): void => {
                link.waiters.delete(m.type);
                resolve(null);
            }));
            link.waiters.set(m.type, (reply: DaemonMessage | null): void => {
                deadline.cancel();
                resolve(reply);
            });
            link.connection.send(m);
        });
    }

    private delay(ms: number): Promise<void> {
        return new Promise<void>((resolve: () => void): void => {
            this.timer.scheduleHoldingProcess(ms, new TaskDto('buildd connect retry', resolve));
        });
    }

    // ─── UPGRADE ADVICE ───────────────────────────────────────────────────────────────────────────────

    // Once per build, never fatal: a NEWER daemon told this client there is a newer webpieces.
    private adviseUpgrade(link: DaemonLink, request: DaemonBuildRequest, say: (text: string) => void): void {
        const latest = link.hello?.upgrade?.latest ?? '';
        if (latest === '') return;
        const mine = this.version.current();
        const primary = this.dotDir.primaryRoot(request.treeRoot);
        if (this.dotDir.worktreeName(request.treeRoot) !== '') {
            say(`Build daemon: webpieces ${latest} is available (this tree runs ${mine}). Tell the MAIN agent: ` +
                `webpieces ${latest} is available; upgrade it in ${primary}. Do not upgrade from this worktree — ` +
                'that skews this tree against the primary clone. This build continues.\n');
            return;
        }
        say(`Build daemon: webpieces ${latest} is available (this repo runs ${mine}). To upgrade, in this primary ` +
            `clone (${primary}) set the @webpieces/webpieces-tooling catalog pin in pnpm-workspace.yaml to ${latest}, ` +
            'then run pnpm install. This build continues.\n');
    }
}
