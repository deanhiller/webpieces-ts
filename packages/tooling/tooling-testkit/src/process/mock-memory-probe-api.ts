import { MEMORY_PRESSURE_NORMAL, MemoryProbeApi, MemorySampleDto, ProcessRowDto } from '@webpieces/tooling-common';

/**
 * The feature-test {@link MemoryProbeApi}: answers whatever reading the TEST last set, and counts how often
 * it was asked. Starts as a calm 16 GB machine with no swap in use, so a spec that never mentions memory
 * sees a machine nothing would hold a build for.
 */
export class MockMemoryProbeApi extends MemoryProbeApi {
    private current: MemorySampleDto | null = new MemorySampleDto(16_384, 8_192, 0, 2_048, MEMORY_PRESSURE_NORMAL, null, null, null);
    private asked = 0;
    private table: ProcessRowDto[] | null = [];

    /** From now on every `sample()` answers `reading` (null: the OS gave no usable answer). */
    set(reading: MemorySampleDto | null): this {
        this.current = reading;
        return this;
    }

    /**
     * From now on `processes()` answers `rows` — the machine's process table, from which the build daemon
     * sums each build's tree and names the biggest memory users (#1495). Null: the OS gave no usable answer.
     */
    setProcesses(rows: ProcessRowDto[] | null): this {
        this.table = rows;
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

    override processes(): Promise<ProcessRowDto[] | null> {
        return Promise.resolve(this.table === null ? null : [...this.table]);
    }
}
