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
 *   3. Every message below has a feature test that fixes its shape (`build-daemon-contract.spec.ts`).
 *
 * The messages — `→` client to daemon, `←` daemon to client:
 *
 *   → hello    {protocol, version}               first line on every connection
 *   ← hello    {protocol, version, upgrade}      `upgrade.latest` when the client is OLDER than the daemon
 *   → acquire  {id, repo, ticket, pid, stage, tree, branch, hotfix, enqueuedMs, running, startedMs,
 *               preemptions}
 *              running=true RE-ANNOUNCES a build that is already running (after a daemon restart)
 *   ← wait     {id, position, length, reason}    sent again whenever the position or the reason changes
 *   ← admit    {id}                              start the build now
 *   ← preempt  {id, reason}                      stop the build now; it is requeued at the FRONT and
 *                                                readmitted later with another `admit`
 *   → release  {id}                              the build ended
 *   ← release  {id, peakMb}                      its observed process-tree peak, for the ledger
 *   → status   {}                                ← status {text}: the rendered build-queue view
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

export class TakeoverMessage {
    readonly type = MSG_TAKEOVER;
    constructor(readonly version: string, readonly accepted: boolean) {}
}

export type DaemonMessage =
    | HelloMessage | AcquireMessage | WaitMessage | AdmitMessage | PreemptMessage | ReleaseMessage
    | StatusMessage | TakeoverMessage;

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
                r.num('preemptions'));
        }
        if (type === MSG_WAIT) return new WaitMessage(r.str('id'), r.num('position'), r.num('length'), r.str('reason'));
        if (type === MSG_ADMIT) return new AdmitMessage(r.str('id'));
        if (type === MSG_PREEMPT) return new PreemptMessage(r.str('id'), r.str('reason'));
        if (type === MSG_RELEASE) return new ReleaseMessage(r.str('id'), r.num('peakMb'));
        if (type === MSG_STATUS) return new StatusMessage(r.str('text'));
        if (type === MSG_TAKEOVER) return new TakeoverMessage(r.str('version'), r.bool('accepted'));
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
