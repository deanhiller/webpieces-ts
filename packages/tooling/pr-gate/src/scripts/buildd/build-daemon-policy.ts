import { DaemonConnection } from './build-daemon-host-api';
import { AcquireMessage, QueuePriority, QueuePriorityReader, WORK_KIND_BUILD, WorkPricing } from './build-daemon-protocol';

const PRICING = new WorkPricing();

/** After this many pre-emptions a build is never chosen as the victim again (anti-starvation, #1495). */
export const MAX_PREEMPTIONS = 3;

/** The decision zone a reading falls in (#1511) — the `band=` of a MEM row. */
export const BAND_OPEN = 'OPEN';
export const BAND_COOLING = 'COOLING';
export const BAND_REFUSING = 'REFUSING';
export const BAND_KILLING = 'KILLING';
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
    /**
     * (#1508) NORMAL | HIGH | HOTFIX | EMERGENCY — what it joined with, or what was set by hand with
     * `wp-build-queue --priority`.
     */
    level: QueuePriority;
    /** (#1584) Who asked for `level` — `human` | `agent` | '' — from its acquire, or from the hand re-level. */
    attested: string;
    /** (#1508) True once `wp-build-queue --priority <id> <LEVEL>` re-levelled it. */
    levelSetByHand = false;
    /** (#1504) Where it stands in the waiting line — its level's, else its lane's; lower starts sooner. */
    effectivePriority = 0;
    /** The `wait` last sent, so an unchanged one is not sent again. */
    lastWaitSent = '';

    constructor(readonly announced: AcquireMessage, readonly connection: DaemonConnection) {
        this.admitted = announced.running;
        this.startedMs = announced.startedMs;
        this.preemptions = announced.preemptions;
        this.level = new QueuePriorityReader().ofWire(announced.priority);
        this.attested = announced.attested;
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

    /**
     * Only a build is ever pre-empted (#1504) — a deploy stopped half way can leave a stack half shipped — and never
     * an EMERGENCY one (#1508: a human said it runs) or a HOTFIX one (#1584: production is waiting on it).
     */
    preemptible(): boolean {
        return this.kind === WORK_KIND_BUILD && !this.admittedAtOnce();
    }

    /** (#1508, #1584) EMERGENCY and HOTFIX are admitted on the next decision, past the memory marks. */
    admittedAtOnce(): boolean {
        return this.level === QueuePriority.EMERGENCY || this.level === QueuePriority.HOTFIX;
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
        /** (#1511) Used memory reaching it stops admission: builds wait. */
        readonly refuseMb: number,
        /** (#1511) After a refusal, admission opens again once used memory cools to it. */
        readonly resumeMb: number,
        /** (#1511) Used memory reaching it pre-empts the newest build and raises the alert. */
        readonly killMb: number,
        /** (#1508) A NORMAL deploy joining while used memory is at or above it is rejected. */
        readonly deployAdmitMb: number,
        /** (#1511) Why the configured marks were not used ('' when they were) — shown in the status view. */
        readonly marksProblem: string,
    ) {}
}

/** (#1508) One EMERGENCY entry admitted past the guard rails, and what it bypassed. Data-only. */
export class EmergencyAdmission {
    constructor(readonly entry: DaemonEntry, readonly bypassed: string) {}
}

/**
 * (#1584) One HOTFIX entry admitted at once, the running builds it pre-empts to make room for its slots (newest
 * first; empty when its slots were free), and what else it went past. Data-only.
 */
export class HotfixAdmission {
    constructor(readonly entry: DaemonEntry, readonly displaced: DaemonEntry[], readonly bypassed: string) {}
}

/** Who to admit now, and why the next waiter (if any) was not. Data-only. */
export class AdmitDecision {
    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        readonly admit: DaemonEntry[],
        readonly holdReason: string,
        readonly emergencies: EmergencyAdmission[],
        readonly hotfixes: HotfixAdmission[],
    ) {}
}

/** Who to pre-empt now (null: nobody), and why memory is still high when nobody is. Data-only. */
export class PreemptDecision {
    constructor(readonly victim: DaemonEntry | null, readonly blockedReason: string) {}
}

/**
 * THE POLICY (#1511, Dean's design): three marks of USED memory, with hysteresis on admission.
 *
 * SLOTS (#1504): `max` counts slots, not entries — a deploy occupies 2, anything else 1. The head of the line
 * waits until its whole weight fits (it is never skipped for a lighter waiter behind it, which would starve
 * deploys), except that with NOTHING running it is admitted whatever its weight.
 *
 *   used ≥ kill     pre-empt the most recently started BUILD — never a deploy or terraform run (#1504), never the
 *                   last one running, never one already pre-empted MAX_PREEMPTIONS times, and never when killing
 *                   it would not get used memory back under the kill mark (the memory is a browser or a VM, not a
 *                   build). The daemon raises the desktop alert here, and only here.
 *   used ≥ refuse   stop admitting: builds wait. The daemon is now COOLING.
 *   cooling         after a refusal, admit nothing until used memory cools to the resume mark.
 *   otherwise       admit waiting builds, no pacing, up to `max`; a pre-empted build only once used memory plus
 *                   the size it was observed at stays under the refuse mark.
 *
 * From cold (never refused) admission is open anywhere below the refuse mark. Unknown memory (no probe on this
 * OS) decides nothing: builds are admitted by `max` alone. With NOTHING running, one build is admitted below the
 * kill mark whatever the band — a box that is simply busy with other programs must still make progress.
 *
 * EMERGENCY (#1508, a human's escalation) is admitted FIRST and at once, whatever the band or the slots. HOTFIX
 * (#1584) is admitted next and at once, whatever the band; when its weight does not fit the free slots, the running
 * pre-emptible builds are pre-empted, the newest first, until it does (or none is left — it is admitted anyway). Every
 * other entry then decides against the slots and memory they left. A NORMAL deploy joining at or above the deploy
 * admit mark is rejected (`deployRejection`) — nothing else is ever turned away.
 */
export class BuildDaemonPolicy {
    /** (#1511) The hysteresis: cooling starts when used memory reaches the refuse mark, ends at the resume mark. */
    nextCooling(usedMb: number | null, limits: DaemonLimits, cooling: boolean): boolean {
        if (usedMb === null) return false;
        if (usedMb >= limits.refuseMb) return true;
        if (usedMb <= limits.resumeMb) return false;
        return cooling;
    }

    band(usedMb: number | null, limits: DaemonLimits, cooling: boolean): string {
        if (usedMb === null) return BAND_UNKNOWN;
        if (usedMb >= limits.killMb) return BAND_KILLING;
        if (usedMb >= limits.refuseMb) return BAND_REFUSING;
        if (cooling && usedMb > limits.resumeMb) return BAND_COOLING;
        return BAND_OPEN;
    }

    /** The band in plain words (#1511) — the status view and "why not admitted" use the same sentences. */
    bandSentence(usedMb: number | null, limits: DaemonLimits, cooling: boolean): string {
        const band = this.band(usedMb, limits, cooling);
        const used = usedMb ?? 0;
        if (band === BAND_KILLING) {
            return `used ${this.gb(used)} ≥ ${this.mark(limits.killMb)} kill mark — stopping the newest build to ` +
                `avoid swapping, and not admitting until it cools to ${this.mark(limits.resumeMb)}`;
        }
        if (band === BAND_REFUSING) {
            return `used ${this.gb(used)} ≥ ${this.mark(limits.refuseMb)} refuse mark — not admitting until it cools ` +
                `to ${this.mark(limits.resumeMb)}`;
        }
        if (band === BAND_COOLING) return `cooling: ${this.gb(used)}, admitting again at ${this.mark(limits.resumeMb)}`;
        if (band === BAND_OPEN) return `used ${this.gb(used)} — admitting below the ${this.mark(limits.refuseMb)} refuse mark`;
        return 'memory unknown — only the build count decides';
    }

    /**
     * `runningSlots` is the summed weight of everything running — not how many entries run. `running` is the entries
     * running now, the ones a HOTFIX may pre-empt for its slots (#1584).
     */
    // eslint-disable-next-line @typescript-eslint/max-params
    admit(
        usedMb: number | null, limits: DaemonLimits, cooling: boolean, runningSlots: number, waiting: readonly DaemonEntry[],
        running: readonly DaemonEntry[],
    ): AdmitDecision {
        const admitted: DaemonEntry[] = [];
        const emergencies: EmergencyAdmission[] = [];
        const hotfixes: HotfixAdmission[] = [];
        let projected = usedMb;
        let busy = runningSlots;
        for (const entry of waiting.filter((e: DaemonEntry): boolean => e.level === QueuePriority.EMERGENCY)) {
            emergencies.push(new EmergencyAdmission(entry, this.bypassed(projected, limits, cooling, busy, entry)));
            admitted.push(entry);
            busy += entry.weight;
            if (projected !== null) projected += entry.observedMb;
        }
        const candidates = running.filter((e: DaemonEntry): boolean => e.preemptible())
            .sort((a: DaemonEntry, b: DaemonEntry): number => b.startedMs - a.startedMs);
        for (const entry of waiting.filter((e: DaemonEntry): boolean => e.level === QueuePriority.HOTFIX)) {
            const displaced: DaemonEntry[] = [];
            while (busy > 0 && busy + entry.weight > limits.max) {
                const victim = candidates.shift();
                if (victim === undefined) break;
                displaced.push(victim);
                busy -= victim.weight;
                if (projected !== null) projected = Math.max(0, projected - victim.lastMb);
            }
            hotfixes.push(new HotfixAdmission(entry, displaced, this.bypassed(projected, limits, cooling, busy, entry)));
            admitted.push(entry);
            busy += entry.weight;
            if (projected !== null) projected += entry.observedMb;
        }
        for (const entry of waiting) {
            if (entry.admittedAtOnce()) continue;
            const full = this.slotReason(busy, limits, entry);
            if (full !== '') return new AdmitDecision(admitted, full, emergencies, hotfixes);
            const idle = busy === 0;
            busy += entry.weight;
            if (projected === null) {
                admitted.push(entry);
                continue;
            }
            if (idle && projected < limits.killMb) {
                admitted.push(entry);
                projected += entry.observedMb;
                continue;
            }
            const reason = this.memoryReason(projected, limits, cooling, entry);
            if (reason !== '') return new AdmitDecision(admitted, reason, emergencies, hotfixes);
            admitted.push(entry);
            projected += entry.observedMb;
        }
        return new AdmitDecision(admitted, '', emergencies, hotfixes);
    }

    /**
     * (#1508) Why a NORMAL deploy joining now is turned away, or ''. Only a deploy, only at or above the deploy
     * admit mark, and never on unknown memory: one deploy carries every change merged before it, so the next one
     * ships these too.
     */
    deployRejection(usedMb: number | null, limits: DaemonLimits): string {
        if (usedMb === null || usedMb < limits.deployAdmitMb) return '';
        return `used memory ${this.gb(usedMb)} is at or above the ${this.mark(limits.deployAdmitMb)} deploy admit mark ` +
            '(`deployAdmitMarkGb` in ~/.webpieces/config.json, default the resume mark), so this deploy was rejected ' +
            'rather than queued behind builds. Retry later — the next deploy will carry these changes too';
    }

    preempt(usedMb: number | null, limits: DaemonLimits, running: readonly DaemonEntry[]): PreemptDecision {
        if (usedMb === null || usedMb < limits.killMb) return new PreemptDecision(null, '');
        const over = `used memory ${this.gb(usedMb)} reached the ${this.mark(limits.killMb)} kill mark`;
        if (running.length <= 1) {
            return new PreemptDecision(null, `${over}, but the only build running is never pre-empted`);
        }
        const builds = running.filter((e: DaemonEntry): boolean => e.preemptible());
        if (builds.length === 0 && running.some((e: DaemonEntry): boolean => e.admittedAtOnce())) {
            return new PreemptDecision(null, `${over}, but only EMERGENCY, HOTFIX, deploy or terraform work is running, ` +
                'and that is never pre-empted');
        }
        if (builds.length === 0) {
            return new PreemptDecision(null, `${over}, but only deploy / terraform work is running, and that is never pre-empted`);
        }
        const newestFirst = [...builds].sort((a: DaemonEntry, b: DaemonEntry): number => b.startedMs - a.startedMs);
        const victim = newestFirst.find((e: DaemonEntry): boolean => e.preemptions < MAX_PREEMPTIONS);
        if (victim === undefined) {
            return new PreemptDecision(null, `${over}, but every running build has already been pre-empted ` +
                `${String(MAX_PREEMPTIONS)} times`);
        }
        if (usedMb - victim.lastMb >= limits.killMb) {
            return new PreemptDecision(null, `${over}, and stopping the newest build (${this.gb(victim.lastMb)}) would ` +
                'not bring it under — the memory is held by something other than builds');
        }
        return new PreemptDecision(victim, '');
    }

    gb(mb: number): string {
        return `${(mb / 1024).toFixed(1)} GB`;
    }

    /** A configured mark as a person reads it (#1511): `56 GB`, `44.5 GB` — no trailing `.0`. */
    mark(mb: number): string {
        return `${String(Math.round(mb / 102.4) / 10)} GB`;
    }

    // (#1508) What an EMERGENCY (or, #1584, a HOTFIX) admission went past: what would have held it as a NORMAL head
    // of the line.
    // eslint-disable-next-line @typescript-eslint/max-params
    private bypassed(
        projected: number | null, limits: DaemonLimits, cooling: boolean, busy: number, entry: DaemonEntry,
    ): string {
        const reasons: string[] = [];
        const slots = this.slotReason(busy, limits, entry);
        if (slots !== '') reasons.push(slots);
        const idle = busy === 0 && projected !== null && projected < limits.killMb;
        const memory = projected === null || idle ? '' : this.memoryReason(projected, limits, cooling, entry);
        if (memory !== '') reasons.push(memory);
        return reasons.length === 0 ? 'nothing — memory and slots were open' : reasons.join('; ');
    }

    // '' when `entry` fits in the free slots — or nothing runs at all, so even an oversize deploy makes progress.
    private slotReason(busy: number, limits: DaemonLimits, entry: DaemonEntry): string {
        if (busy === 0 || busy + entry.weight <= limits.max) return '';
        if (busy >= limits.max) return `all ${String(limits.max)} build slots are busy`;
        return `the next in line is a ${entry.kind} that needs ${String(entry.weight)} slots, and only ` +
            `${String(limits.max - busy)} of ${String(limits.max)} are free`;
    }

    private memoryReason(usedMb: number, limits: DaemonLimits, cooling: boolean, entry: DaemonEntry): string {
        if (usedMb >= limits.refuseMb || cooling) return this.bandSentence(usedMb, limits, cooling);
        if (entry.preemptions > 0 && usedMb + entry.observedMb >= limits.refuseMb) {
            return `this build was stopped at ${this.gb(entry.observedMb)}; it starts again once used memory ` +
                `(${this.gb(usedMb)}) plus that stays under the ${this.mark(limits.refuseMb)} refuse mark`;
        }
        return '';
    }
}
