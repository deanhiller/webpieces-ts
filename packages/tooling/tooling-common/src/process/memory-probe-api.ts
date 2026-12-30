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

/**
 * One whole-machine memory reading, in MB. Data only.
 *
 * (#1527) `swapOutMbps` / `swapInMbps` say how fast the machine is writing pages to swap and reading them
 * back RIGHT NOW, in MB per second since the previous reading — the signal a used-RAM level is blind to.
 * Null means UNKNOWN, never 0: the first reading after the probe started has no previous one, a counter
 * that went backwards (a wrap or a reboot) has no honest delta, and an OS without the counters has none.
 * `compressorMb` is the memory the macOS compressor occupies; null where the OS does not report it.
 */
export class MemorySampleDto {
    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        readonly totalMb: number,
        readonly availableMb: number,
        readonly swapUsedMb: number,
        readonly swapTotalMb: number,
        readonly pressure: MemoryPressure,
        readonly swapOutMbps: number | null,
        readonly swapInMbps: number | null,
        readonly compressorMb: number | null,
    ) {}
}

/**
 * One row of the machine's process table (#1495). Data only. `ageSec` is how long the process has run.
 *
 * `memMb` (#1578) is the process's real memory: on macOS its phys_footprint — what Activity Monitor and
 * `top -stats mem` show, COMPRESSED memory included — and RSS where the OS offers nothing better (Linux, or a
 * macOS row `top` did not report). RSS alone undercounted badly under compression: one `nx serve` read
 * ~0.3 GB RSS and a 5.0 GB footprint, 4.7 GB of it compressed. RSS counts shared pages once per process, so
 * a tree's sum reads high — acceptable for a safety decision.
 */
export class ProcessRowDto {
    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        readonly pid: number,
        readonly ppid: number,
        readonly memMb: number,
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
     * The machine's whole process table (#1495): every process's pid, parent, real memory (footprint on
     * macOS, #1578), age and command line. The build daemon sums each running build's process tree from it and names the
     * biggest memory users in its alert — one `ps` per 10 s tick for every build, never one per build.
     * Null when this OS gave no usable answer. Never throws, for the same reason as `sample()`.
     */
    abstract processes(): Promise<ProcessRowDto[] | null>;
}
new ProcessEdgeCopies().register(MemoryProbeApi);
