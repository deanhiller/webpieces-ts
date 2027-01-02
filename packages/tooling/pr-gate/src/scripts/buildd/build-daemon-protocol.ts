/**
 * ═══ THE BUILD DAEMON CONTRACT (#1495) — the ONE place the wire shape of `wp-buildd` is defined ══════════
 *
 * Every `wp-*` build talks to the one machine-wide build daemon over `~/.webpieces/buildd.sock`, one JSON
 * object per line, through ONE client class (`BuildDaemonClient`). Many releases run on one machine at
 * once, so a client and a daemon of DIFFERENT versions must always understand each other. That is only
 * possible if this file barely changes, so it is frozen by these rules (Dean, #1495):
 *
 *   1. ADDITIVE ONLY. A new field is OPTIONAL and every reader tolerates its absence (`ProtocolReader`
 *      gives each field a stated value when missing). An unknown field is IGNORED. An unknown message type
 *      is IGNORED. An existing field never changes meaning.
 *   2. `BUILDD_PROTOCOL` is bumped ONLY for a change rule 1 cannot express — and the daemon then keeps
 *      serving the old protocol beside the new one.
 *   3. Every message below has a feature test that fixes its shape (`build-daemon.spec.ts`).
 *
 * The messages — `→` client to daemon, `←` daemon to client:
 *
 *   → hello    {protocol, version}               first line on every connection
 *   ← hello    {protocol, version, upgrade}      `upgrade.latest` when the client is OLDER than the daemon
 *   → acquire  {id, repo, ticket, pid, stage, tree, branch, hotfix, enqueuedMs, running, startedMs,
 *               preemptions, kind, weight, rejectable, priority, attested}
 *              running=true RE-ANNOUNCES a build that is already running (after a daemon restart)
 *              kind/weight/rejectable (#1504): what the work is (`build` | `deploy` | `terraform`; absent →
 *              build), how many slots it occupies (absent or < 1 → the kind's price: deploy 2, else 1), and
 *              whether this client understands `reject` on a FIRST join (absent → false: never refused)
 *              priority (#1508): `NORMAL` | `HIGH` | `EMERGENCY` | (#1584) `HOTFIX` — absent or unknown → NORMAL
 *              attested (#1584): who asked for the level — `human` | `agent`; '' for NORMAL/HIGH or an older client
 *   ← wait     {id, position, length, reason}    sent again whenever the position or the reason changes
 *   ← admit    {id}                              start the build now
 *   ← preempt  {id, reason}                      stop the build now; it is requeued at the FRONT and
 *                                                readmitted later with another `admit`. Only ever sent to
 *                                                kind `build` — a deploy or terraform run is never stopped.
 *                                                Sent at the kill mark, and (#1584) to make room for a HOTFIX
 *   ← reject   {id, reason}                      (#1508) refused at admission: a NORMAL deploy while used memory
 *                                                is at or above the deploy admit mark. Sent only when `rejectable`;
 *                                                a build or terraform run is never rejected
 *   → release  {id}                              the build ended
 *   ← release  {id, peakMb}                      its observed process-tree peak, for the ledger
 *   → status   {}                                ← status {text}: the rendered build-queue view
 *   → prioritize {id, level, attested}           (#1508) re-level ONE waiting entry by hand: `id` (or a unique
 *                                                prefix) gets `level` NORMAL | HIGH | EMERGENCY | (#1584) HOTFIX,
 *                                                HOTFIX only for an entry on a `/hotfix/` branch. Never touches
 *                                                running work itself (an admitted HOTFIX then pre-empts builds for
 *                                                its slots). `attested` (#1584) is who asked. A #1504 client's
 *                                                {priority, first} carries no level and is answered with an `error`
 *   ← prioritize {id, level, error, attested}    the full id and the level it now has; `error` says why
 *                                                nothing changed ('' when it did)
 *   → takeover {version}                         daemon → daemon: a NEWER daemon asks the running one to
 *   ← takeover {version, accepted}               hand over the lock and socket; an older one is refused
 *
 * Prose for humans lives beside this file in `build-daemon-protocol.md`.
 */
import * as path from 'path';
import { toError } from '@webpieces/tooling-common/to-error';

/** Bumped only for a change the additive rule cannot express — see rule 2 above. */
export const BUILDD_PROTOCOL = 1;
/** `~/.webpieces/buildd.sock` — the daemon's unix socket. */
export const BUILDD_SOCKET_FILE = 'buildd.sock';
/** `~/.webpieces/buildd.lock` — `{pid, version, startedMs}` of the ONE daemon allowed to run. */
export const BUILDD_LOCK_FILE = 'buildd.lock';
/** `~/.webpieces/logs/buildd.log` — what the daemon did, one line per event. */
export const BUILDD_LOG_FILE = path.join('logs', 'buildd.log');
/** `~/.webpieces/build-queue.status.md` — rewritten by the daemon on every change and every tick. */
export const BUILD_QUEUE_STATUS_FILE = 'build-queue.status.md';

export const MSG_HELLO = 'hello';
export const MSG_ACQUIRE = 'acquire';
export const MSG_WAIT = 'wait';
export const MSG_ADMIT = 'admit';
export const MSG_PREEMPT = 'preempt';
export const MSG_RELEASE = 'release';
export const MSG_STATUS = 'status';
export const MSG_TAKEOVER = 'takeover';
export const MSG_REJECT = 'reject';
export const MSG_PRIORITIZE = 'prioritize';

/**
 * The KINDS of work in the daemon's line (#1504). A `build` is pre-emptible and NEVER refused (#1508); a `deploy`
 * or a `terraform` run is NEVER pre-empted (stopping one half way can leave a stack half shipped). A NORMAL
 * deploy is REJECTED while used memory is at or above the deploy admit mark (#1508); terraform only queues. A
 * kind this release does not know is never pre-empted or rejected, so a newer client's new kind is safe on an
 * older daemon's rules.
 */
export const WORK_KIND_BUILD = 'build';
export const WORK_KIND_DEPLOY = 'deploy';
export const WORK_KIND_TERRAFORM = 'terraform';
export type WorkKind = typeof WORK_KIND_BUILD | typeof WORK_KIND_DEPLOY | typeof WORK_KIND_TERRAFORM;
/** What a deploy costs in slots, in admission and in accounting (#1504) — Docker images plus an app build. */
export const DEPLOY_WEIGHT = 2;

/**
 * (#1508) How urgently one build or deploy should run — the same four words on `wp-build`, the gate
 * commands, `wp-build-queue --priority <id> <LEVEL>` and the public `QueuedWorkRequest`.
 *
 *   NORMAL     the default: the waiting line's ordinary rules.
 *   HIGH       the front of the waiting line (behind only EMERGENCY and HOTFIX). A HIGH deploy is never rejected
 *              for memory. It still waits for memory and slots, and never pre-empts anything.
 *   HOTFIX     (#1584) admitted NOW, whatever the memory band; when its slots are not free the daemon pre-empts
 *              running builds, the newest first, until they are (each is requeued at the FRONT and re-runs by
 *              itself). Never rejected and never pre-empted itself. It raises a desktop alert naming what it stopped.
 *   EMERGENCY  admitted NOW, whatever the memory band or the slot count; never rejected and never pre-empted
 *              itself. Past the kill mark the daemon pre-empts the newest OTHER build. It raises a desktop alert.
 *
 * HIGH is open to every caller, an AI agent included (#1516). HOTFIX is open to every caller too, but only for work
 * from a branch carrying the exact `/hotfix/` segment (#1584). EMERGENCY is a HUMAN's word, ASKED for on the terminal.
 */
export enum QueuePriority {
    NORMAL = 'NORMAL',
    /** Open to any caller, an AI agent included (#1516): no prompt, no check. */
    HIGH = 'HIGH',
    /**
     * (#1584) Open to any caller, an AI agent included, with no prompt — but ONLY for work from a branch carrying the
     * exact, case-sensitive `/hotfix/` segment (the `wp-upsert-hotfix-pr` convention). `wp-build`, the gate commands
     * and the public `QueuedWorkRequest` refuse it from any other branch before anything runs, and the daemon refuses
     * `wp-build-queue --priority <id> HOTFIX` for an entry on any other branch. Its ledger rows record who asked:
     * `attested=agent` when an AI harness ran the command, `attested=human` otherwise.
     */
    HOTFIX = 'HOTFIX',
    /**
     * A HUMAN's word (#1516). `wp-build`, the gate commands and `wp-build-queue --priority <id> EMERGENCY` ask "are you
     * a human?" on the terminal and refuse without the exact answer `human` (or without a terminal at all).
     *
     * The public `QueuedWorkRequest` NEVER prompts and never reads stdin — a library cannot know whose terminal it
     * has. A consumer's CLI (e.g. a deploy script) that offers EMERGENCY must ask its own human first and pass
     * EMERGENCY only after they attested; the ledger rows and the desktop alert record `attested=human`.
     */
    EMERGENCY = 'EMERGENCY',
}

/** A wire or argv spelling → its level, or null for anything else (the wire's '' included). */
export class QueuePriorityReader {
    parse(value: string): QueuePriority | null {
        const upper = value.trim().toUpperCase();
        if (upper === QueuePriority.NORMAL) return QueuePriority.NORMAL;
        if (upper === QueuePriority.HIGH) return QueuePriority.HIGH;
        if (upper === QueuePriority.HOTFIX) return QueuePriority.HOTFIX;
        if (upper === QueuePriority.EMERGENCY) return QueuePriority.EMERGENCY;
        return null;
    }

    /** An acquire's `priority`: absent or unknown (an older or a newer client) is NORMAL. */
    ofWire(value: string): QueuePriority {
        return this.parse(value) ?? QueuePriority.NORMAL;
    }
}

/** The slots a kind costs when its `acquire` names no weight of its own. */
export class WorkPricing {
    weightOf(kind: string): number {
        return kind === WORK_KIND_DEPLOY ? DEPLOY_WEIGHT : 1;
    }

    /** The kind an `acquire` carries, read: absent (an older client) is a build. */
    kindOf(kind: string): string {
        return kind === '' ? WORK_KIND_BUILD : kind;
    }

    /** The slots an `acquire` occupies: its own whole `weight` when it names one of 1 or more, else its kind's price. */
    slotsOf(kind: string, weight: number): number {
        return weight >= 1 ? Math.floor(weight) : this.weightOf(this.kindOf(kind));
    }
}

/** "There is a newer webpieces on this machine." Data-only; carried on a `hello` reply. */
export class UpgradeAdvice {
    constructor(readonly latest: string) {}
}

export class HelloMessage {
    readonly type = MSG_HELLO;
    constructor(readonly protocol: number, readonly version: string, readonly upgrade: UpgradeAdvice | null) {}
}

/** One build asking for a slot, or re-announcing itself. Data-only. */
export class AcquireMessage {
    readonly type = MSG_ACQUIRE;
    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        readonly id: string,
        readonly repo: string,
        /** The tracker ticket the build is for (`gh 1495`), or '' when none is known. */
        readonly ticket: string,
        readonly pid: number,
        readonly stage: string,
        readonly tree: string,
        readonly branch: string,
        readonly hotfix: boolean,
        readonly enqueuedMs: number,
        /** True only when RE-announcing a build that is already running (after a daemon restart or upgrade). */
        readonly running: boolean,
        /** When it was (last) admitted, for a re-announced running build; 0 otherwise. */
        readonly startedMs: number,
        readonly preemptions: number,
        /** (#1504) `build` | `deploy` | `terraform`; '' from an older client, which the daemon reads as `build`. */
        readonly kind: string,
        /** (#1504) Slots it occupies; 0 from an older client, which the daemon reads as its kind's price. */
        readonly weight: number,
        /**
         * (#1504) True only on a FIRST join from a client that understands `reject`. False on a re-announce (that
         * work was already accepted into the line) and from every older client — neither is ever refused.
         */
        readonly rejectable: boolean,
        /** (#1508) `NORMAL` | `HIGH` | `EMERGENCY` | `HOTFIX`; '' from an older client, which the daemon reads as NORMAL. */
        readonly priority: string,
        /** (#1584) Who asked for `priority`: `human` | `agent`; '' for NORMAL and HIGH, and from an older client. */
        readonly attested: string,
    ) {}
}

export class WaitMessage {
    readonly type = MSG_WAIT;
    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(readonly id: string, readonly position: number, readonly length: number, readonly reason: string) {}
}

export class AdmitMessage {
    readonly type = MSG_ADMIT;
    constructor(readonly id: string) {}
}

export class PreemptMessage {
    readonly type = MSG_PREEMPT;
    constructor(readonly id: string, readonly reason: string) {}
}

/** Client → daemon with `peakMb` 0; the daemon's reply carries the observed peak. */
export class ReleaseMessage {
    readonly type = MSG_RELEASE;
    constructor(readonly id: string, readonly peakMb: number) {}
}

/** Client → daemon with `text` ''; the reply carries the rendered view. */
export class StatusMessage {
    readonly type = MSG_STATUS;
    constructor(readonly text: string) {}
}

/** (#1508) The daemon refused this work at admission; the reason names used memory, the mark and how to retry. */
export class RejectMessage {
    readonly type = MSG_REJECT;
    constructor(readonly id: string, readonly reason: string) {}
}

/**
 * (#1508) Re-level one WAITING entry by hand (`pnpm wp-build-queue --priority <id> <LEVEL>`). The client sends
 * `error` ''; the daemon's reply carries the full id, the level now in effect, and `error` '' — or why nothing
 * changed (no such waiting entry, an ambiguous prefix, already running, no level, (#1584) HOTFIX for an entry that
 * is not on a `/hotfix/` branch). `attested` (#1584) is who asked for the level (`human` | `agent` | '').
 */
export class PrioritizeMessage {
    readonly type = MSG_PRIORITIZE;
    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(readonly id: string, readonly level: string, readonly error: string, readonly attested: string) {}
}

export class TakeoverMessage {
    readonly type = MSG_TAKEOVER;
    constructor(readonly version: string, readonly accepted: boolean) {}
}

export type DaemonMessage =
    | HelloMessage | AcquireMessage | WaitMessage | AdmitMessage | PreemptMessage | ReleaseMessage
    | StatusMessage | TakeoverMessage | RejectMessage | PrioritizeMessage;

/**
 * Reads one field of a parsed line with the value it takes when ABSENT or of the wrong type — rule 1's
 * tolerance, in one place, so no handler ever sees `undefined`.
 */
class ProtocolReader {
    // webpieces-disable no-any-unknown -- one parsed line from another release; every field is narrowed here
    constructor(private readonly raw: Record<string, unknown>) {}

    str(key: string): string {
        const value = this.raw[key];
        return typeof value === 'string' ? value : '';
    }

    num(key: string): number {
        const value = this.raw[key];
        return typeof value === 'number' && Number.isFinite(value) ? value : 0;
    }

    bool(key: string): boolean {
        return this.raw[key] === true;
    }

    upgrade(): UpgradeAdvice | null {
        const value = this.raw['upgrade'];
        if (typeof value !== 'object' || value === null) return null;
        // webpieces-disable no-any-unknown -- narrowed to a non-null object one line above
        const latest = (value as Record<string, unknown>)['latest'];
        return typeof latest === 'string' && latest !== '' ? new UpgradeAdvice(latest) : null;
    }
}

/** The one encoder and decoder of the wire format. */
export class DaemonCodec {
    encode(message: DaemonMessage): string {
        return `${JSON.stringify(message)}\n`;
    }

    /** One line → a message, or null for anything this release does not understand (rule 1: ignored). */
    decode(line: string): DaemonMessage | null {
        // webpieces-disable no-any-unknown -- one line another release wrote, narrowed just below
        let parsed: unknown = null;
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            parsed = JSON.parse(line);
            // webpieces-disable catch-must-propagate -- a line that does not parse is ignored, never fatal (rule 1)
        } catch (err: unknown) {
            const error = toError(err);
            void error;
            return null;
        }
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
        // webpieces-disable no-any-unknown -- narrowed to a non-null, non-array object one line above
        const r = new ProtocolReader(parsed as Record<string, unknown>);
        return this.build(r.str('type'), r);
    }

    private build(type: string, r: ProtocolReader): DaemonMessage | null {
        if (type === MSG_HELLO) return new HelloMessage(r.num('protocol'), r.str('version'), r.upgrade());
        if (type === MSG_ACQUIRE) {
            return new AcquireMessage(
                r.str('id'), r.str('repo'), r.str('ticket'), r.num('pid'), r.str('stage'), r.str('tree'),
                r.str('branch'), r.bool('hotfix'), r.num('enqueuedMs'), r.bool('running'), r.num('startedMs'),
                r.num('preemptions'), r.str('kind'), r.num('weight'), r.bool('rejectable'), r.str('priority'),
                r.str('attested'));
        }
        if (type === MSG_WAIT) return new WaitMessage(r.str('id'), r.num('position'), r.num('length'), r.str('reason'));
        if (type === MSG_ADMIT) return new AdmitMessage(r.str('id'));
        if (type === MSG_PREEMPT) return new PreemptMessage(r.str('id'), r.str('reason'));
        if (type === MSG_RELEASE) return new ReleaseMessage(r.str('id'), r.num('peakMb'));
        if (type === MSG_STATUS) return new StatusMessage(r.str('text'));
        if (type === MSG_TAKEOVER) return new TakeoverMessage(r.str('version'), r.bool('accepted'));
        if (type === MSG_REJECT) return new RejectMessage(r.str('id'), r.str('reason'));
        if (type === MSG_PRIORITIZE) {
            return new PrioritizeMessage(r.str('id'), r.str('level'), r.str('error'), r.str('attested'));
        }
        return null;
    }
}

/**
 * `0.4.1023` → comparable numbers. Version decisions (take over, advise an upgrade) are made ONLY between
 * two versions that both parse: a client run from source ('' or `0.0.0-dev`) never takes a daemon over and
 * is never advised.
 */
export class ReleaseVersion {
    /** True only when both parse and `a` is strictly newer than `b`. */
    isNewer(a: string, b: string): boolean {
        const left = this.parse(a);
        const right = this.parse(b);
        if (left === null || right === null) return false;
        for (let i = 0; i < 3; i += 1) {
            if (left[i] !== right[i]) return left[i] > right[i];
        }
        return false;
    }

    private parse(version: string): number[] | null {
        const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
        if (match === null) return null;
        const parts = [match[1], match[2], match[3]].map((p: string): number => Number.parseInt(p, 10));
        return parts.every((n: number): boolean => n === 0) ? null : parts;
    }
}
