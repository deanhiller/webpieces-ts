import { ProcessEdgeCopies } from './process-edge-copies';

/** The OS reports no memory pressure (macOS level 1; Linux PSI below the WARN line). */
export const MEMORY_PRESSURE_NORMAL = 'NORMAL';
/** The OS reports memory pressure (macOS level 2; Linux PSI `some avg10` at or past 10%). */
export const MEMORY_PRESSURE_WARN = 'WARN';
/** The OS reports critical memory pressure (macOS level 4; Linux PSI `full avg10` at or past 5%). */
export const MEMORY_PRESSURE_CRITICAL = 'CRITICAL';
/** The OS offers no pressure indicator (an older Linux kernel without `/proc/pressure/memory`). */
export const MEMORY_PRESSURE_UNKNOWN = 'UNKNOWN';
export type MemoryPressure =
    | typeof MEMORY_PRESSURE_NORMAL
    | typeof MEMORY_PRESSURE_WARN
    | typeof MEMORY_PRESSURE_CRITICAL
    | typeof MEMORY_PRESSURE_UNKNOWN;

/** One whole-machine memory reading, in MB. Data only. */
export class MemorySampleDto {
    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        readonly totalMb: number,
        readonly availableMb: number,
        readonly swapUsedMb: number,
        readonly swapTotalMb: number,
        readonly pressure: MemoryPressure,
    ) {}
}

/**
 * THE memory edge (#1477): what the whole machine's RAM, swap and memory pressure look like right now —
 * what the machine-wide build queue logs as `MEM` rows and, when its memory guard is on, what it holds a
 * free slot on. Production asks the OS (`MemoryProbeClient`: macOS `sysctl` + `vm_stat`, Linux
 * `/proc/meminfo` + `/proc/pressure/memory`); a feature test binds `MockMemoryProbeApi` from
 * `@webpieces/tooling-testkit` and sets the reading itself, so a spec never shells out and can stage
 * "swapping" and "recovered" at will.
 */
export abstract class MemoryProbeApi {
    constructor() {
        new ProcessEdgeCopies().refuseUnbound(new.target, MemoryProbeApi);
    }

    /**
     * The machine's memory now, or null when this OS gave no usable answer. Never throws: a probe that
     * cannot read memory must not fail a build, and null is never a reason to hold one.
     */
    abstract sample(): Promise<MemorySampleDto | null>;
}
new ProcessEdgeCopies().register(MemoryProbeApi);
