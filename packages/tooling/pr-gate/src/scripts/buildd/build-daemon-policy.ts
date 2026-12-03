import { DaemonConnection } from './build-daemon-host-api';
import { AcquireMessage, WORK_KIND_BUILD, WorkPricing } from './build-daemon-protocol';

const PRICING = new WorkPricing();

/** After this many pre-emptions a build is never chosen as the victim again (anti-starvation, #1495). */
export const MAX_PREEMPTIONS = 3;

/** The decision zone a reading falls in. */
export const BAND_LOW = 'LOW';
export const BAND_HOLD = 'HOLD';
export const BAND_HIGH = 'HIGH';
export const BAND_UNKNOWN = 'UNKNOWN';

/** One build the daemon knows: what it announced, plus what the daemon has observed. Mutable daemon state. */
export class DaemonEntry {
    /** Admitted and building now (false while waiting, and again once pre-empted). */
    admitted: boolean;
    /** When it was (last) admitted. */
    startedMs: number;
    preemptions: number;
    /** Its process tree's MB at the last tick, and the max of every tick. */
    lastMb = 0;
    peakMb = 0;
    /** What it is known to need — its peak when it was pre-empted; 0 for a build never pre-empted. */
    observedMb = 0;
    /** In a `priorityRepos` repo (#1495) — decided by the daemon from `~/.webpieces/config.json` on every decision. */
    priority = false;
    /** (#1504) A priority set by hand (`wp-build-queue --first` / `--priority`), or null. Lower starts sooner. */
    manualPriority: number | null = null;
    /** (#1504) Where it stands in the waiting line — the hand-set priority, else its lane's; lower starts sooner. */
    effectivePriority = 0;
    /** The `wait` last sent, so an unchanged one is not sent again. */
    lastWaitSent = '';

    constructor(readonly announced: AcquireMessage, readonly connection: DaemonConnection) {
        this.admitted = announced.running;
        this.startedMs = announced.startedMs;
        this.preemptions = announced.preemptions;
    }

    get id(): string {
        return this.announced.id;
    }

    /** `build`, `deploy` or `terraform` (#1504) — an older client's acquire, which names none, is a build. */
    get kind(): string {
        return PRICING.kindOf(this.announced.kind);
    }

    /** How many of the `max` slots it occupies (#1504): a deploy 2, everything else 1, unless it named its own. */
    get weight(): number {
        return PRICING.slotsOf(this.announced.kind, this.announced.weight);
    }

    /** Only a build is ever pre-empted (#1504). A deploy stopped half way can leave a stack half shipped. */
    preemptible(): boolean {
        return this.kind === WORK_KIND_BUILD;
    }

    running(): boolean {
        return this.admitted;
    }
}

/** The limits one decision is made with. Data-only. MB throughout. */
export class DaemonLimits {
    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        /** Slots (#1504): a deploy occupies 2 of them, anything else 1. */
        readonly max: number,
        readonly highMb: number,
        readonly lowMb: number,
        /** `maxWaitingBuilds` (#1504): with this many waiting, a new rejectable build is refused. */
        readonly maxWaiting: number,
    ) {}
}

/** Who to admit now, and why the next waiter (if any) was not. Data-only. */
export class AdmitDecision {
    constructor(readonly admit: DaemonEntry[], readonly holdReason: string) {}
}

/** Who to pre-empt now (null: nobody), and why memory is still high when nobody is. Data-only. */
export class PreemptDecision {
    constructor(readonly victim: DaemonEntry | null, readonly blockedReason: string) {}
}

/**
 * THE POLICY (#1495, Dean's design): a band of USED memory with hysteresis.
 *
 * SLOTS (#1504): `max` counts slots, not entries — a deploy occupies 2, anything else 1. The head of the line
 * waits until its whole weight fits (it is never skipped for a lighter waiter behind it, which would starve
 * deploys), except that with NOTHING running it is admitted whatever its weight.
 *
 *   used > high   pre-empt the most recently started BUILD — never a deploy or terraform run (#1504), never the
 *                 last one running, never one already
 *                 pre-empted MAX_PREEMPTIONS times, and never when killing it would not get used memory
 *                 back under the high mark (the memory is a browser or a VM, not a build): hold and notify.
 *   low..high     hold: admit nothing, kill nothing.
 *   used < low    admit waiting builds, no pacing, up to `max`; a pre-empted build only once used memory
 *                 plus the size it was observed at stays under the low mark.
 *
 * Unknown memory (no probe on this OS) decides nothing: builds are admitted by `max` alone. With NOTHING
 * running, one build is admitted below the high mark whatever the band — a box that is simply busy with
 * other programs must still make progress.
 */
export class BuildDaemonPolicy {
    band(usedMb: number | null, limits: DaemonLimits): string {
        if (usedMb === null) return BAND_UNKNOWN;
        if (usedMb > limits.highMb) return BAND_HIGH;
        if (usedMb >= limits.lowMb) return BAND_HOLD;
        return BAND_LOW;
    }

    /** `runningSlots` is the summed weight of everything running — not how many entries run. */
    admit(usedMb: number | null, limits: DaemonLimits, runningSlots: number, waiting: readonly DaemonEntry[]): AdmitDecision {
        const admitted: DaemonEntry[] = [];
        let projected = usedMb;
        let busy = runningSlots;
        for (const entry of waiting) {
            const full = this.slotReason(busy, limits, entry);
            if (full !== '') return new AdmitDecision(admitted, full);
            const idle = busy === 0;
            busy += entry.weight;
            if (projected === null) {
                admitted.push(entry);
                continue;
            }
            if (idle && projected <= limits.highMb) {
                admitted.push(entry);
                projected += entry.observedMb;
                continue;
            }
            const reason = this.memoryReason(projected, limits, entry);
            if (reason !== '') return new AdmitDecision(admitted, reason);
            admitted.push(entry);
            projected += entry.observedMb;
        }
        return new AdmitDecision(admitted, '');
    }

    preempt(usedMb: number | null, limits: DaemonLimits, running: readonly DaemonEntry[]): PreemptDecision {
        if (usedMb === null || usedMb <= limits.highMb) return new PreemptDecision(null, '');
        if (running.length <= 1) {
            return new PreemptDecision(null, `used memory ${this.gb(usedMb)} is above the ${this.gb(limits.highMb)} ` +
                'high mark, but the only build running is never pre-empted');
        }
        const builds = running.filter((e: DaemonEntry): boolean => e.preemptible());
        if (builds.length === 0) {
            return new PreemptDecision(null, `used memory ${this.gb(usedMb)} is above the ${this.gb(limits.highMb)} ` +
                'high mark, but only deploy / terraform work is running, and that is never pre-empted');
        }
        const newestFirst = [...builds].sort((a: DaemonEntry, b: DaemonEntry): number => b.startedMs - a.startedMs);
        const victim = newestFirst.find((e: DaemonEntry): boolean => e.preemptions < MAX_PREEMPTIONS);
        if (victim === undefined) {
            return new PreemptDecision(null, `used memory ${this.gb(usedMb)} is above the high mark, but every ` +
                `running build has already been pre-empted ${String(MAX_PREEMPTIONS)} times`);
        }
        if (usedMb - victim.lastMb > limits.highMb) {
            return new PreemptDecision(null, `used memory ${this.gb(usedMb)} is above the ${this.gb(limits.highMb)} ` +
                `high mark, and stopping the newest build (${this.gb(victim.lastMb)}) would not bring it under — ` +
                'the memory is held by something other than builds');
        }
        return new PreemptDecision(victim, '');
    }

    gb(mb: number): string {
        return `${(mb / 1024).toFixed(1)} GB`;
    }

    // '' when `entry` fits in the free slots — or nothing runs at all, so even an oversize deploy makes progress.
    private slotReason(busy: number, limits: DaemonLimits, entry: DaemonEntry): string {
        if (busy === 0 || busy + entry.weight <= limits.max) return '';
        if (busy >= limits.max) return `all ${String(limits.max)} build slots are busy`;
        return `the next in line is a ${entry.kind} that needs ${String(entry.weight)} slots, and only ` +
            `${String(limits.max - busy)} of ${String(limits.max)} are free`;
    }

    private memoryReason(usedMb: number, limits: DaemonLimits, entry: DaemonEntry): string {
        if (usedMb > limits.highMb) {
            return `used memory ${this.gb(usedMb)} is above the ${this.gb(limits.highMb)} high mark`;
        }
        if (usedMb >= limits.lowMb) {
            return `used memory ${this.gb(usedMb)} is between the ${this.gb(limits.lowMb)} low mark and the ` +
                `${this.gb(limits.highMb)} high mark — holding`;
        }
        if (entry.preemptions > 0 && usedMb + entry.observedMb >= limits.lowMb) {
            return `this build was pre-empted at ${this.gb(entry.observedMb)}; it is readmitted once used memory ` +
                `(${this.gb(usedMb)}) plus that stays under the ${this.gb(limits.lowMb)} low mark`;
        }
        return '';
    }
}
