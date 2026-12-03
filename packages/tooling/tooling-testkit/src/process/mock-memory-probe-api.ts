import { MEMORY_PRESSURE_NORMAL, MemoryProbeApi, MemorySampleDto } from '@webpieces/tooling-common';

/**
 * The feature-test {@link MemoryProbeApi}: answers whatever reading the TEST last set, and counts how often
 * it was asked. Starts as a calm 16 GB machine with no swap in use, so a spec that never mentions memory
 * sees a machine nothing would hold a build for.
 */
export class MockMemoryProbeApi extends MemoryProbeApi {
    private current: MemorySampleDto | null = new MemorySampleDto(16_384, 8_192, 0, 2_048, MEMORY_PRESSURE_NORMAL);
    private asked = 0;
    private readonly treeRss = new Map<number, number | null>();

    /** From now on every `sample()` answers `reading` (null: the OS gave no usable answer). */
    set(reading: MemorySampleDto | null): this {
        this.current = reading;
        return this;
    }

    /**
     * From now on `processTreeRssMb(pid)` answers `rssMb` — what the build in process `pid` and its children
     * use (#1482). A pid never set answers null: the probe could not see that process.
     */
    setProcessTreeRss(pid: number, rssMb: number | null): this {
        this.treeRss.set(pid, rssMb);
        return this;
    }

    /** How many times the program asked for a reading. */
    sampleCount(): number {
        return this.asked;
    }

    override sample(): Promise<MemorySampleDto | null> {
        this.asked += 1;
        return Promise.resolve(this.current);
    }

    override processTreeRssMb(rootPid: number): Promise<number | null> {
        return Promise.resolve(this.treeRss.get(rootPid) ?? null);
    }
}
