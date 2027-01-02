import { Container, injectable, bindingScopeValues } from 'inversify';
import {
    BuildsLog, BuildTermination, BuildTicket, QueuedPlacement, REASON_EXIT_CODE, REASON_NOT_STARTED, REASON_REJECTED_WHILE_WAITING,
    REASON_SUCCESS,
    WorkSize,
} from '@webpieces/rules-config';

import { BuildDaemonClient, DaemonBuildRequest, DaemonLease } from './build-daemon-client';
import { BuildDaemonHostApi } from './build-daemon-host-api';
import { BuildDaemonHostClient } from './build-daemon-host-client';
import { QueuePriority, WORK_KIND_DEPLOY, WORK_KIND_TERRAFORM, WorkPricing } from './build-daemon-protocol';
import { PriorityEscalation } from './priority-escalation';

/**
 * The kinds of work a consumer joins the build daemon's line with (#1504). A `build` is not one of them: builds
 * go through `pnpm wp-build` (and the PR gate), which can be pre-empted but are never refused. A deploy or a
 * terraform run is NEVER pre-empted, and a deploy occupies 2 slots. A NORMAL deploy is REJECTED while used memory
 * is at or above the deploy admit mark (#1508); a terraform run always queues.
 */
export type QueuedWorkKind = typeof WORK_KIND_DEPLOY | typeof WORK_KIND_TERRAFORM;

/** What one piece of non-build work tells the daemon about itself. Data-only. */
export class QueuedWorkRequest {
    constructor(
        readonly kind: QueuedWorkKind,
        /** The checkout the work runs in — a primary clone or a linked worktree. Its MAIN repo is what `priorityRepos` matches. */
        readonly checkout: string,
        /** The tracker ticket the work is for (`gh 1504`, `none`), recorded as `ticket=` on its ledger rows. */
        readonly ticket: string,
        /**
         * (#1508) `QueuePriority.NORMAL`, `HIGH` or `EMERGENCY`. HIGH is open to any caller (#1516): it waits at the
         * front of the line and a HIGH deploy is never rejected for memory. EMERGENCY is admitted at once, past every
         * memory guard — and this client NEVER prompts for it: the CONSUMER's CLI asks its human first and passes
         * EMERGENCY only after they attested (see `QueuePriority.EMERGENCY`). Its ledger rows record `attested=human`.
         * (#1584) HOTFIX is admitted at once too, pre-empting the newest running builds when its slots are not free —
         * and only when `checkout` is on a branch with the exact `/hotfix/` segment; from any other branch `acquire`
         * throws before the work joins the line. Its rows record `attested=agent` (an AI harness ran it) or `human`.
         */
        readonly priority: QueuePriority,
    ) {}
}

/**
 * One admitted piece of work: hold it for as long as the work runs, then hand it to `BuildDaemonQueue.release`.
 * Its process stays connected to the daemon meanwhile; if the process dies, the daemon frees its slots itself.
 */
export class QueuedWork {
    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        /** The id on its QUEUED / START / DONE rows in `~/.webpieces/builds.log` and in `pnpm wp-build-queue`. */
        readonly id: string,
        readonly kind: QueuedWorkKind,
        /** The daemon slots it occupies: 2 for a deploy, 1 for a terraform run. */
        readonly weight: number,
        /** How long it waited in line before it was admitted. */
        readonly waitedMs: number,
        readonly lease: DaemonLease,
        readonly ticket: BuildTicket,
    ) {}
}

/**
 * THE PUBLIC CLIENT of the machine-wide build daemon `wp-buildd` (#1504), for work that is not a `wp-*` build —
 * a deploy pipeline, a terraform apply — so the daemon counts it when it admits builds:
 *
 *     const work = await queue.acquire(new QueuedWorkRequest(WORK_KIND_DEPLOY, checkout, 'none', QueuePriority.NORMAL), say);
 *     // … run the deploy …
 *     await queue.release(work, exitCode);
 *
 * `acquire` resolves once the daemon ADMITS the work (it waits in line until then, starting a daemon if none
 * runs). It throws CliExitError when no daemon can be started or reached — webpieces never runs queued work the
 * daemon has not admitted — and when the daemon REJECTS a NORMAL deploy because used memory is at or above the
 * deploy admit mark (#1508: retry later; the next deploy carries the same changes). It never reads stdin and never
 * prompts: a consumer that offers EMERGENCY asks its own human first (#1516). A HOTFIX from a checkout that is not on
 * a `/hotfix/` branch throws RuleFailError `build-priority-hotfix-branch` before anything joins the line (#1584). It writes the work's QUEUED and START
 * rows (`by=deploy kind=deploy weight=2 priority=NORMAL`) and `release` its DONE row, so the ledger shows it beside
 * every build. `status()` is `pnpm wp-build-queue`'s text.
 *
 * Wire it with `new BuildDaemonBindings().bind(container)` beside `new ProcessBindings().bind(container)`; every
 * other class it needs auto-binds.
 */
@injectable(bindingScopeValues.Singleton)
export class BuildDaemonQueue {
    private readonly pricing = new WorkPricing();

    constructor(
        private readonly daemon: BuildDaemonClient,
        private readonly buildsLog: BuildsLog,
        private readonly escalation: PriorityEscalation,
    ) {}

    /** Wait in the daemon's line until admitted. Throws CliExitError when no daemon can be started or reached. */
    async acquire(request: QueuedWorkRequest, say: (text: string) => void): Promise<QueuedWork> {
        const weight = this.pricing.weightOf(request.kind);
        this.escalation.requireHotfixBranch(request.priority, request.checkout,
            `this ${request.kind} (QueuedWorkRequest priority ${QueuePriority.HOTFIX})`,
            `Pass \`QueuePriority.${QueuePriority.HIGH}\` in the QueuedWorkRequest`);
        const attested = this.escalation.attestedFor(request.priority);
        const ticket = this.buildsLog.reserve(request.kind, request.checkout, request.ticket,
            new WorkSize(request.kind, weight, request.priority, attested));
        const lease = await this.daemon.acquire(new DaemonBuildRequest(
            ticket.id, request.checkout, ticket.repo, request.kind, false, request.ticket, request.kind, request.priority,
            attested), say);
        lease.onQueued((placement: QueuedPlacement): void => this.buildsLog.queued(ticket, request.checkout, placement));
        let waitedMs: number | null = null;
        // webpieces-disable no-unmanaged-exceptions -- chokepoint: work that never got admitted gives its place back
        // and closes its ledger rows; the throw is re-raised untouched
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            waitedMs = await lease.admitted();
        } finally {
            if (waitedMs === null) {
                await this.daemon.release(lease);
                this.buildsLog.finish(ticket, new BuildTermination(1, null,
                    lease.rejectedWhileWaiting ? REASON_REJECTED_WHILE_WAITING : REASON_NOT_STARTED));
            }
        }
        this.buildsLog.startAfterWait(ticket, request.checkout, waitedMs);
        return new QueuedWork(ticket.id, request.kind, weight, waitedMs, lease, ticket);
    }

    /** The work ended with `exitCode`: give its slots back and write its DONE row (with the daemon's observed peak). */
    async release(work: QueuedWork, exitCode: number): Promise<void> {
        work.ticket.peakMb = await this.daemon.release(work.lease);
        const reason = exitCode === 0 ? REASON_SUCCESS : REASON_EXIT_CODE;
        this.buildsLog.finish(work.ticket, new BuildTermination(exitCode, null, reason));
    }

    /** The daemon's rendered view — what `pnpm wp-build-queue` prints — or null when no daemon runs. Never starts one. */
    status(): Promise<string | null> {
        return this.daemon.status();
    }
}

/** Binds the build daemon's one OS edge (the unix socket, the detached daemon spawn, the desktop alert). */
export class BuildDaemonBindings {
    bind(container: Container): void {
        container.bind(BuildDaemonHostApi).to(BuildDaemonHostClient).inSingletonScope();
    }
}
