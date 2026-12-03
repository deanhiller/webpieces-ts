import { injectable, bindingScopeValues } from 'inversify';

import {
    MEMORY_PRESSURE_CRITICAL, MEMORY_PRESSURE_WARN, MemoryProbeApi, MemorySampleDto,
} from '@webpieces/tooling-common';
import { toError } from '@webpieces/tooling-common/to-error';
import { MemoryRowDto } from './builds-log';
import { NO_SWAP_BASELINE } from './build-queue-file';

/**
 * How much swap in use may grow between one MEM row and the next before the memory guard reads the machine
 * as SWAPPING (#1477). Absolute swap in use is no signal on macOS — it stays high for hours after the
 * pressure that caused it is gone — so the guard holds on swap that is still RISING, not on swap that is
 * merely used.
 */
export const MEMORY_GUARD_SWAP_RISE_MB = 256;

/**
 * The machine-wide build queue's view of MEMORY (#1477): one never-throwing reading, the memory guard's
 * one decision (hold a free slot, and why), and the memory-by-concurrency table `pnpm wp-build-queue`
 * prints. It decides nothing about WHO samples or WHEN — that is `BuildQueue`, under the queue lock.
 */
@injectable(bindingScopeValues.Singleton)
export class BuildQueueMemory {
    constructor(private readonly probe: MemoryProbeApi) {}

    /** The machine's memory now, or null — a probe that fails is an unknown reading, never a failed build. */
    async sample(): Promise<MemorySampleDto | null> {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            return await this.probe.sample();
            // webpieces-disable catch-must-propagate -- memory is evidence for tuning; a broken probe must never fail or stall a build
        } catch (err: unknown) {
            const error = toError(err);
            void error;
            return null;
        }
    }

    /**
     * One build's process tree's resident memory (MB) now (#1482), or null — like `sample()`, a probe that
     * fails is an unknown reading, never a failed build.
     */
    async processTreeRssMb(rootPid: number): Promise<number | null> {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            return await this.probe.processTreeRssMb(rootPid);
            // webpieces-disable catch-must-propagate -- memory is evidence for admission; a broken probe must never fail or stall a build
        } catch (err: unknown) {
            const error = toError(err);
            void error;
            return null;
        }
    }

    /**
     * Why a free slot should NOT be taken now, or '' to take it. Every reason that applies, joined with
     * ` / `: memory pressure WARN or CRITICAL; swap in use up `MEMORY_GUARD_SWAP_RISE_MB` or more since the
     * last MEM row (`baselineSwapMb`); and the PROJECTED available memory (#1482) at or below `minAvailableMb`:
     *
     *     projected = available now − `runningGrowthMb` − `expectedPeakMb`
     *
     * where `runningGrowthMb` is how much more the running builds are still expected to take (each one's
     * expected peak less its current RSS, never below 0) and `expectedPeakMb` is this build's own expected
     * peak. The middle term is what stops several builds admitted seconds apart from each seeing the same
     * free memory. An unknown reading never holds — the guard only ever acts on evidence. The caller has
     * already admitted any build that would run ALONE: never-starve is decided there, not here.
     */
    // eslint-disable-next-line @typescript-eslint/max-params
    holdReason(
        sample: MemorySampleDto | null, baselineSwapMb: number, minAvailableMb: number, runningGrowthMb: number,
        expectedPeakMb: number,
    ): string {
        if (sample === null) return '';
        const reasons: string[] = [];
        if (sample.pressure === MEMORY_PRESSURE_WARN || sample.pressure === MEMORY_PRESSURE_CRITICAL) {
            reasons.push(`memory pressure ${sample.pressure}`);
        }
        const rise = sample.swapUsedMb - baselineSwapMb;
        if (baselineSwapMb !== NO_SWAP_BASELINE && rise >= MEMORY_GUARD_SWAP_RISE_MB) {
            reasons.push(`swap used ${this.gb(sample.swapUsedMb)} rising (+${String(rise)} MB since the last MEM row)`);
        }
        const projected = sample.availableMb - runningGrowthMb - expectedPeakMb;
        if (projected <= minAvailableMb) {
            reasons.push(`projected ${this.gb(projected)} available (${this.gb(sample.availableMb)} now − ` +
                `${this.gb(runningGrowthMb)} still expected by running builds − ${this.gb(expectedPeakMb)} ` +
                `this build's expected peak) not above the ${this.gb(minAvailableMb)} guard`);
        }
        return reasons.join(' / ');
    }

    /** One line: the reading as a person reads it. */
    describe(sample: MemorySampleDto | null): string {
        if (sample === null) return 'the memory probe gave no usable answer on this machine.';
        return `${this.gb(sample.totalMb)} total, ${this.gb(sample.availableMb)} available, swap ` +
            `${this.gb(sample.swapUsedMb)} of ${this.gb(sample.swapTotalMb)} used, pressure ${sample.pressure}.`;
    }

    /**
     * The table `maxConcurrentBuilds` is tuned with: the recent MEM rows grouped by `running=`, each with
     * its median and worst available memory and swap in use, and how many rows saw memory pressure.
     */
    byConcurrency(rows: readonly MemoryRowDto[]): string {
        if (rows.length === 0) {
            return '- (no MEM rows yet — one is written at each queued build\'s START and DONE, and about ' +
                'once a minute while every slot is busy or a build is waiting)\n';
        }
        const groups = new Map<number, MemoryRowDto[]>();
        for (const row of rows) groups.set(row.running, [...(groups.get(row.running) ?? []), row]);
        const lines = [
            '| running | rows | available median | available min | swap used median | swap used peak | under pressure |',
            '|---|---|---|---|---|---|---|',
        ];
        for (const running of [...groups.keys()].sort((a: number, b: number): number => a - b)) {
            const group = groups.get(running) ?? [];
            const avail = group.map((r: MemoryRowDto): number => r.availableMb);
            const swap = group.map((r: MemoryRowDto): number => r.swapUsedMb);
            const pressured = group.filter((r: MemoryRowDto): boolean =>
                r.pressure === MEMORY_PRESSURE_WARN || r.pressure === MEMORY_PRESSURE_CRITICAL).length;
            lines.push(`| ${String(running)} | ${String(group.length)} | ${this.gb(this.median(avail))} | ` +
                `${this.gb(Math.min(...avail))} | ${this.gb(this.median(swap))} | ${this.gb(Math.max(...swap))} | ` +
                `${String(pressured)} |`);
        }
        return `${lines.join('\n')}\n`;
    }

    private median(values: number[]): number {
        const sorted = [...values].sort((a: number, b: number): number => a - b);
        const mid = Math.floor(sorted.length / 2);
        return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
    }

    private gb(mb: number): string {
        return `${(mb / 1024).toFixed(1)} GB`;
    }
}
