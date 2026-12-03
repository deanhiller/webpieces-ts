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
 * One row of the machine's process table (#1495). Data only. `rssMb` counts shared pages once per process,
 * so a tree's sum reads high — acceptable for a safety decision. `ageSec` is how long the process has run.
 */
export class ProcessRowDto {
    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        readonly pid: number,
        readonly ppid: number,
        readonly rssMb: number,
        readonly ageSec: number,
        readonly command: string,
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

    /**
     * The machine's whole process table in ONE call (#1495): every process's pid, parent, resident memory,
     * age and command line. The build daemon sums each running build's process tree from it and names the
     * biggest memory users in its alert — one `ps` per 10 s tick for every build, never one per build.
     * Null when this OS gave no usable answer. Never throws, for the same reason as `sample()`.
     */
    abstract processes(): Promise<ProcessRowDto[] | null>;
}
new ProcessEdgeCopies().register(MemoryProbeApi);
