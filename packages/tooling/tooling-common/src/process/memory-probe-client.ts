import { bindingScopeValues, injectable } from 'inversify';

import {
    MEMORY_PRESSURE_CRITICAL, MEMORY_PRESSURE_NORMAL, MEMORY_PRESSURE_UNKNOWN, MEMORY_PRESSURE_WARN,
    MemoryPressure, MemoryProbeApi, MemorySampleDto, ProcessRowDto,
} from './memory-probe-api';
import { NativeProcessApi } from './native-process-api';
import { TimerApi } from './timer-api';

/** Linux PSI: `some avg10` at or past this percentage reads as WARN. */
const PSI_SOME_WARN_PCT = 10;
/** Linux PSI: `full avg10` at or past this percentage reads as CRITICAL. */
const PSI_FULL_CRITICAL_PCT = 5;
const BYTES_PER_MB = 1024 * 1024;

/**
 * (#1527) The cumulative swap page counters at one reading, and when it was taken. Data only. The OS only
 * ever counts UP, so the rate is the delta between two of these over the time between them.
 */
class SwapCounters {
    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        readonly outPages: number,
        readonly inPages: number,
        readonly pageBytes: number,
        readonly atMs: number,
    ) {}
}

/** (#1527) Swap-out and swap-in in MB/s; null is UNKNOWN, never 0. Data only. */
class SwapRates {
    constructor(readonly outMbps: number | null, readonly inMbps: number | null) {}
}

const UNKNOWN_RATES = new SwapRates(null, null);

/**
 * The production {@link MemoryProbeApi}. It asks the OS through the PROCESS edge ({@link NativeProcessApi}),
 * so even this implementation is exercised in a spec with scripted program answers rather than real ones.
 *
 *   • macOS — ONE `sysctl -n hw.memsize vm.swapusage kern.memorystatus_vm_pressure_level` (total RAM,
 *     swap total/used, and the kernel's own pressure level 1/2/4 — the number `memory_pressure` prints,
 *     without that tool's slow sampling), plus `vm_stat`, whose free + inactive + speculative + purgeable
 *     pages are what macOS can reclaim for a new process without swapping. The build daemon's "used" (#1495)
 *     is total minus exactly this — never swap.
 *   • Linux — `cat /proc/meminfo /proc/pressure/memory`: MemTotal, MemAvailable, SwapTotal, SwapFree, and
 *     the PSI averages when the kernel has them (an older kernel without PSI is pressure UNKNOWN).
 *   • anything else, or any answer that does not parse — null. A broken probe never fails a build.
 *   • the whole process table (#1495) — `ps -A -o pid=,ppid=,rss=,etime=,args=` on both, see `processes`;
 *     on macOS each row's memory is then replaced by its phys_footprint from ONE `top -l 1 -stats pid,mem`
 *     (#1578), so compressed memory counts. A row `top` did not report, or a `top` that failed, keeps RSS.
 *   • (#1527) swap RATES — the cumulative `Swapouts:` / `Swapins:` pages of the same `vm_stat` (and its
 *     "Pages occupied by compressor"), or Linux's `pswpout` / `pswpin` from `/proc/vmstat` with the page
 *     size `getconf PAGESIZE` prints, read once. The rate is the delta since the PREVIOUS reading over the
 *     clock's elapsed time, so this singleton keeps that one previous reading. The first reading, and a
 *     counter that went backwards, are UNKNOWN (null) — never 0, never negative.
 */
@injectable(bindingScopeValues.Singleton)
export class MemoryProbeClient extends MemoryProbeApi {
    private previous: SwapCounters | null = null;
    private linuxPageBytes: number | null = null;

    constructor(private readonly native: NativeProcessApi, private readonly timer: TimerApi) {
        super();
    }

    override sample(): Promise<MemorySampleDto | null> {
        return this.sampleOn(process.platform);
    }

    /**
     * ONE `ps -A -o pid=,ppid=,rss=,etime=,args=` (the same flags on macOS and Linux; `rss` is in KB, `etime`
     * is `[[dd-]hh:]mm:ss`, and `args` comes last because it holds spaces). A few milliseconds — cheap enough
     * for the build daemon's 10 s tick (#1495), which reads every build's tree from this one answer.
     */
    override processes(): Promise<ProcessRowDto[] | null> {
        return this.processesOn(process.platform);
    }

    /** The process table for one platform — `processes()` passes the running one. */
    async processesOn(platform: NodeJS.Platform): Promise<ProcessRowDto[] | null> {
        const ps = await this.native.run('ps', ['-A', '-o', 'pid=,ppid=,rss=,etime=,args=']);
        if (!ps.ok) return null;
        const footprint = platform === 'darwin' ? await this.darwinFootprints() : new Map<number, number>();
        const rows: ProcessRowDto[] = [];
        for (const line of ps.stdout.split('\n')) {
            const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line);
            if (match === null) continue;
            const pid = Number.parseInt(match[1], 10);
            const rssMb = Math.round(Number.parseInt(match[3], 10) / 1024);
            rows.push(new ProcessRowDto(
                pid, Number.parseInt(match[2], 10), footprint.get(pid) ?? rssMb, this.elapsedSeconds(match[4]), match[5].trim()));
        }
        return rows.length === 0 ? null : rows;
    }

    /**
     * (#1578) Every process's phys_footprint in MB, from ONE `top -l 1 -stats pid,mem` — the MEM column is the
     * footprint (compressed memory included), printed as `512M`, `1024K`, `2G`, sometimes with a trailing
     * `+`/`-`. Empty when `top` fails: the rows then keep RSS, never a guess.
     */
    private async darwinFootprints(): Promise<Map<number, number>> {
        const footprints = new Map<number, number>();
        const top = await this.native.run('top', ['-l', '1', '-stats', 'pid,mem']);
        if (!top.ok) return footprints;
        for (const line of top.stdout.split('\n')) {
            const match = /^\s*(\d+)\s+([\d.]+)([BKMGT])[+-]?\s*$/.exec(line);
            if (match === null) continue;
            footprints.set(Number.parseInt(match[1], 10), Math.round(Number.parseFloat(match[2]) * this.unitMb(match[3])));
        }
        return footprints;
    }

    // `top`'s MEM unit suffix as MB.
    private unitMb(unit: string): number {
        if (unit === 'T') return 1024 * 1024;
        if (unit === 'G') return 1024;
        if (unit === 'M') return 1;
        if (unit === 'K') return 1 / 1024;
        return 1 / BYTES_PER_MB;
    }

    // `ps`'s etime: `mm:ss`, `hh:mm:ss` or `dd-hh:mm:ss`. 0 for anything else.
    private elapsedSeconds(etime: string): number {
        const dayMatch = /^(\d+)-(.*)$/.exec(etime);
        const days = dayMatch === null ? 0 : Number.parseInt(dayMatch[1], 10);
        const clock = (dayMatch === null ? etime : dayMatch[2]).split(':')
            .map((part: string): number => Number.parseInt(part, 10));
        if (clock.some((n: number): boolean => !Number.isFinite(n))) return 0;
        let seconds = 0;
        for (const part of clock) seconds = seconds * 60 + part;
        return days * 86_400 + seconds;
    }

    /** The probe for one platform — `sample()` passes the running one. */
    async sampleOn(platform: string): Promise<MemorySampleDto | null> {
        if (platform === 'darwin') return this.darwin();
        if (platform === 'linux') return this.linux();
        return null;
    }

    private async darwin(): Promise<MemorySampleDto | null> {
        const sysctl = await this.native.run(
            'sysctl', ['-n', 'hw.memsize', 'vm.swapusage', 'kern.memorystatus_vm_pressure_level']);
        const vmStat = await this.native.run('vm_stat', []);
        if (!sysctl.ok || !vmStat.ok) return null;
        const lines = sysctl.stdout.split('\n').map((l: string): string => l.trim()).filter((l: string): boolean => l !== '');
        if (lines.length < 3) return null;
        const totalBytes = Number.parseInt(lines[0], 10);
        const swapTotal = this.swapField(lines[1], 'total');
        const swapUsed = this.swapField(lines[1], 'used');
        const available = this.vmStatAvailableBytes(vmStat.stdout);
        if (!Number.isFinite(totalBytes) || swapTotal === null || swapUsed === null || available === null) return null;
        const pageBytes = Number.parseInt(/page size of (\d+) bytes/.exec(vmStat.stdout)?.[1] ?? '', 10);
        const rates = this.ratesFrom(this.darwinCounters(vmStat.stdout, pageBytes));
        const compressorPages = this.counter(vmStat.stdout, /^Pages occupied by compressor:\s*(\d+)/m);
        return new MemorySampleDto(
            Math.round(totalBytes / BYTES_PER_MB), Math.round(available / BYTES_PER_MB),
            Math.round(swapUsed), Math.round(swapTotal), this.darwinPressure(lines[2]), rates.outMbps, rates.inMbps,
            compressorPages === null ? null : Math.round((compressorPages * pageBytes) / BYTES_PER_MB));
    }

    // vm_stat's cumulative `Swapouts:` / `Swapins:` pages, or null when either is missing.
    private darwinCounters(text: string, pageBytes: number): SwapCounters | null {
        const out = this.counter(text, /^Swapouts:\s*(\d+)/m);
        const inn = this.counter(text, /^Swapins:\s*(\d+)/m);
        if (out === null || inn === null) return null;
        return new SwapCounters(out, inn, pageBytes, this.timer.now());
    }

    private counter(text: string, pattern: RegExp): number | null {
        const match = pattern.exec(text);
        return match === null ? null : Number.parseInt(match[1], 10);
    }

    /**
     * (#1527) The MB/s since the previous reading, which this reading then replaces. UNKNOWN when there is no
     * previous one, no time passed, or a counter went backwards (a wrap or a reboot) — never 0 or negative.
     * A reading without the counters leaves the previous one in place, so the next delta spans both ticks.
     */
    private ratesFrom(current: SwapCounters | null): SwapRates {
        if (current === null || !Number.isFinite(current.pageBytes) || current.pageBytes <= 0) return UNKNOWN_RATES;
        const before = this.previous;
        this.previous = current;
        if (before === null) return UNKNOWN_RATES;
        const seconds = (current.atMs - before.atMs) / 1000;
        if (seconds <= 0) return UNKNOWN_RATES;
        return new SwapRates(
            this.mbps(before.outPages, current.outPages, current.pageBytes, seconds),
            this.mbps(before.inPages, current.inPages, current.pageBytes, seconds));
    }

    // eslint-disable-next-line @typescript-eslint/max-params
    private mbps(beforePages: number, nowPages: number, pageBytes: number, seconds: number): number | null {
        if (nowPages < beforePages) return null;
        return Math.round((((nowPages - beforePages) * pageBytes) / BYTES_PER_MB / seconds) * 10) / 10;
    }

    // `total = 15360.00M  used = 14166.56M  free = 1193.44M  (encrypted)` — the value in MB.
    private swapField(line: string, name: string): number | null {
        const match = new RegExp(`${name}\\s*=\\s*([\\d.]+)([KMG])`).exec(line);
        if (match === null) return null;
        const value = Number.parseFloat(match[1]);
        if (match[2] === 'G') return value * 1024;
        if (match[2] === 'K') return value / 1024;
        return value;
    }

    private vmStatAvailableBytes(text: string): number | null {
        const pageSize = /page size of (\d+) bytes/.exec(text);
        if (pageSize === null) return null;
        let pages = 0;
        for (const name of ['free', 'inactive', 'speculative', 'purgeable']) {
            const match = new RegExp(`Pages ${name}:\\s*(\\d+)`).exec(text);
            if (match === null) return null;
            pages += Number.parseInt(match[1], 10);
        }
        return pages * Number.parseInt(pageSize[1], 10);
    }

    private darwinPressure(level: string): MemoryPressure {
        if (level === '1') return MEMORY_PRESSURE_NORMAL;
        if (level === '2') return MEMORY_PRESSURE_WARN;
        if (level === '4') return MEMORY_PRESSURE_CRITICAL;
        return MEMORY_PRESSURE_UNKNOWN;
    }

    private async linux(): Promise<MemorySampleDto | null> {
        // `cat` exits non-zero when the PSI file is missing, yet still prints /proc/meminfo — so the exit
        // code is not the test of a usable answer; the four meminfo fields are.
        const result = await this.native.run('cat', ['/proc/meminfo', '/proc/vmstat', '/proc/pressure/memory']);
        const text = result.stdout;
        const total = this.meminfoKb(text, 'MemTotal');
        const available = this.meminfoKb(text, 'MemAvailable');
        const swapTotal = this.meminfoKb(text, 'SwapTotal');
        const swapFree = this.meminfoKb(text, 'SwapFree');
        if (total === null || available === null || swapTotal === null || swapFree === null) return null;
        const rates = this.ratesFrom(await this.linuxCounters(text));
        return new MemorySampleDto(
            Math.round(total / 1024), Math.round(available / 1024),
            Math.round((swapTotal - swapFree) / 1024), Math.round(swapTotal / 1024), this.linuxPressure(text),
            rates.outMbps, rates.inMbps, null);
    }

    // /proc/vmstat's cumulative `pswpout` / `pswpin` pages, sized by `getconf PAGESIZE` (asked once).
    private async linuxCounters(text: string): Promise<SwapCounters | null> {
        const out = this.counter(text, /^pswpout\s+(\d+)/m);
        const inn = this.counter(text, /^pswpin\s+(\d+)/m);
        if (out === null || inn === null) return null;
        if (this.linuxPageBytes === null) {
            const getconf = await this.native.run('getconf', ['PAGESIZE']);
            if (!getconf.ok) return null;
            this.linuxPageBytes = Number.parseInt(getconf.stdout.trim(), 10);
        }
        return new SwapCounters(out, inn, this.linuxPageBytes, this.timer.now());
    }

    private meminfoKb(text: string, name: string): number | null {
        const match = new RegExp(`^${name}:\\s*(\\d+)\\s*kB`, 'm').exec(text);
        return match === null ? null : Number.parseInt(match[1], 10);
    }

    // `some avg10=0.00 avg60=…` / `full avg10=0.00 …` — the 10-second averages.
    private linuxPressure(text: string): MemoryPressure {
        const some = /^some avg10=([\d.]+)/m.exec(text);
        const full = /^full avg10=([\d.]+)/m.exec(text);
        if (some === null || full === null) return MEMORY_PRESSURE_UNKNOWN;
        if (Number.parseFloat(full[1]) >= PSI_FULL_CRITICAL_PCT) return MEMORY_PRESSURE_CRITICAL;
        if (Number.parseFloat(some[1]) >= PSI_SOME_WARN_PCT) return MEMORY_PRESSURE_WARN;
        return MEMORY_PRESSURE_NORMAL;
    }
}
