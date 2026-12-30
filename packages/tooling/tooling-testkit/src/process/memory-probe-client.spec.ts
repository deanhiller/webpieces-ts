import { describe, expect, it } from 'vitest';
import {
    MEMORY_PRESSURE_CRITICAL, MEMORY_PRESSURE_NORMAL, MEMORY_PRESSURE_UNKNOWN, MEMORY_PRESSURE_WARN,
    MemoryProbeClient, MemorySampleDto, ProcessRowDto,
} from '@webpieces/tooling-common';

import { MockNativeProcessApi } from './mock-native-process-api';
import { MockTimerApi } from './mock-timer-api';

/**
 * The production memory probe (#1477) reading what macOS and Linux actually print — through the PROCESS
 * edge, scripted here, so no `sysctl`, `vm_stat` or `cat` is ever started. The outputs below are copied
 * from real machines.
 */

const SYSCTL = ['-n', 'hw.memsize', 'vm.swapusage', 'kern.memorystatus_vm_pressure_level'];
const VM_STAT = 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\n' +
    'Pages free:                              65536.\n' +
    'Pages active:                            821708.\n' +
    'Pages inactive:                          65536.\n' +
    'Pages speculative:                       0.\n' +
    'Pages purgeable:                         0.\n' +
    'Pages wired down:                        736674.\n';

function darwin(level: string): MockNativeProcessApi {
    const native = new MockNativeProcessApi();
    native.respond('sysctl', SYSCTL, native.ok(
        `68719476736\ntotal = 15360.00M  used = 14166.56M  free = 1193.44M  (encrypted)\n${level}\n`));
    native.respond('vm_stat', [], native.ok(VM_STAT));
    return native;
}

const MEMINFO = 'MemTotal:       32768000 kB\nMemFree:         1024000 kB\nMemAvailable:    8192000 kB\n' +
    'SwapTotal:       4096000 kB\nSwapFree:        3072000 kB\n';

function linux(stdout: string, code = 0): MockNativeProcessApi {
    const native = new MockNativeProcessApi();
    native.respond('cat', ['/proc/meminfo', '/proc/vmstat', '/proc/pressure/memory'],
        code === 0 ? native.ok(stdout) : native.fail(code, 'cat: /proc/pressure/memory: No such file', stdout));
    return native;
}

describe('MemoryProbeClient on macOS', () => {
    it('reads total RAM, available pages, swap and the kernel pressure level', async () => {
        const sample = await new MemoryProbeClient(darwin('1'), new MockTimerApi()).sampleOn('darwin');
        // 65536 free + 65536 inactive pages of 16 KB = 2048 MB.
        expect(sample).toEqual(new MemorySampleDto(65_536, 2_048, 14_167, 15_360, MEMORY_PRESSURE_NORMAL, null, null, null));
    });

    it('maps the pressure levels 2 and 4 to WARN and CRITICAL', async () => {
        expect((await new MemoryProbeClient(darwin('2'), new MockTimerApi()).sampleOn('darwin'))?.pressure).toBe(MEMORY_PRESSURE_WARN);
        expect((await new MemoryProbeClient(darwin('4'), new MockTimerApi()).sampleOn('darwin'))?.pressure).toBe(MEMORY_PRESSURE_CRITICAL);
    });

    it('answers null, never a throw, when sysctl fails', async () => {
        const native = new MockNativeProcessApi();
        native.respond('sysctl', SYSCTL, native.fail(1, 'unknown oid'));
        native.respond('vm_stat', [], native.ok(VM_STAT));
        expect(await new MemoryProbeClient(native, new MockTimerApi()).sampleOn('darwin')).toBeNull();
    });
});

describe('MemoryProbeClient on Linux', () => {
    it('reads /proc/meminfo and the PSI averages', async () => {
        const psi = 'some avg10=12.00 avg60=3.00 avg300=1.00 total=1\nfull avg10=0.50 avg60=0.00 avg300=0.00 total=1\n';
        const sample = await new MemoryProbeClient(linux(MEMINFO + psi), new MockTimerApi()).sampleOn('linux');
        expect(sample).toEqual(new MemorySampleDto(32_000, 8_000, 1_000, 4_000, MEMORY_PRESSURE_WARN, null, null, null));
    });

    it('reads CRITICAL from full stalls, and UNKNOWN on a kernel without PSI', async () => {
        const full = 'some avg10=40.00 avg60=0 avg300=0 total=1\nfull avg10=9.00 avg60=0 avg300=0 total=1\n';
        expect((await new MemoryProbeClient(linux(MEMINFO + full), new MockTimerApi()).sampleOn('linux'))?.pressure)
            .toBe(MEMORY_PRESSURE_CRITICAL);
        expect((await new MemoryProbeClient(linux(MEMINFO, 1), new MockTimerApi()).sampleOn('linux'))?.pressure)
            .toBe(MEMORY_PRESSURE_UNKNOWN);
    });

    it('answers null when /proc/meminfo lacks the fields', async () => {
        expect(await new MemoryProbeClient(linux('nothing useful\n', 1), new MockTimerApi()).sampleOn('linux')).toBeNull();
    });
});

describe('MemoryProbeClient elsewhere', () => {
    it('answers null and starts nothing on a platform it has no probe for', async () => {
        const native = new MockNativeProcessApi();
        expect(await new MemoryProbeClient(native, new MockTimerApi()).sampleOn('win32')).toBeNull();
        expect(native.calls).toEqual([]);
    });
});

describe('MemoryProbeClient — the whole process table in one ps (#1495)', () => {
    const PS = ['-A', '-o', 'pid=,ppid=,rss=,etime=,args='];
    const TABLE = '    1     0   10240 10-02:00:00 /sbin/launchd\n' +
        '  100     1  102400    01:05 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --flag\n' +
        '  200   100  204800 02:00:00 node nx serve lang-angular\n' +
        'garbage line\n';

    it('reads pid, parent, MB, age in seconds and the full command line of every process', async () => {
        const native = new MockNativeProcessApi();
        native.respond('ps', PS, native.ok(TABLE));
        expect(await new MemoryProbeClient(native, new MockTimerApi()).processesOn('linux')).toEqual([
            new ProcessRowDto(1, 0, 10, 10 * 86_400 + 7_200, '/sbin/launchd'),
            new ProcessRowDto(100, 1, 100, 65, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --flag'),
            new ProcessRowDto(200, 100, 200, 7_200, 'node nx serve lang-angular'),
        ]);
    });

    it('answers null when ps fails', async () => {
        const broken = new MockNativeProcessApi();
        broken.respond('ps', PS, broken.fail(1, 'ps: not permitted'));
        expect(await new MemoryProbeClient(broken, new MockTimerApi()).processesOn('linux')).toBeNull();
    });

    /**
     * #1578: on macOS RSS leaves out compressed memory — one `nx serve` read ~0.3 GB RSS against a 5.0 GB
     * footprint. Each row's memory is its phys_footprint from ONE `top -l 1 -stats pid,mem`.
     */
    const TOP = ['-l', '1', '-stats', 'pid,mem'];
    it('on macOS reports each process\'s footprint from top, compressed memory included', async () => {
        const native = new MockNativeProcessApi();
        native.respond('ps', PS, native.ok(TABLE));
        native.respond('top', TOP, native.ok('Processes: 3 total\nPID    MEM\n1      12M\n100    2048K+\n200    5G-\n'));
        expect(await new MemoryProbeClient(native, new MockTimerApi()).processesOn('darwin')).toEqual([
            new ProcessRowDto(1, 0, 12, 10 * 86_400 + 7_200, '/sbin/launchd'),
            new ProcessRowDto(100, 1, 2, 65, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --flag'),
            new ProcessRowDto(200, 100, 5120, 7_200, 'node nx serve lang-angular'),
        ]);
    });

    it('on macOS keeps RSS for every row when top fails, never a guess', async () => {
        const native = new MockNativeProcessApi();
        native.respond('ps', PS, native.ok(TABLE));
        native.respond('top', TOP, native.fail(1, 'top: not permitted'));
        const rows = await new MemoryProbeClient(native, new MockTimerApi()).processesOn('darwin');
        expect(rows?.map((r: ProcessRowDto): number => r.memMb)).toEqual([10, 100, 200]);
    });
});

/**
 * (#1527) The swap RATE: two successive readings of the cumulative counters, over the clock's elapsed time.
 * The clock is the mocked TimerApi, so "ten seconds later" is a number the test sets, never a wait.
 */
describe('MemoryProbeClient — swap-out / swap-in rate and compressor size (#1527)', () => {
    function vmStat(swapouts: number, swapins: number): string {
        return `${VM_STAT}Pages occupied by compressor:            970000.\n` +
            `Pageouts:                               8388809.\nSwapins:                                ${String(swapins)}.\n` +
            `Swapouts:                               ${String(swapouts)}.\n`;
    }

    function darwinReadings(...readings: string[]): MockNativeProcessApi {
        const native = new MockNativeProcessApi();
        for (const text of readings) {
            native.respond('sysctl', SYSCTL, native.ok(
                '68719476736\ntotal = 30720.00M  used = 29900.00M  free = 820.00M  (encrypted)\n1\n'));
            native.respond('vm_stat', [], native.ok(text));
        }
        return native;
    }

    it('the first reading is UNKNOWN; the next is the delta in MB/s, sized by vm_stat\'s page size', async () => {
        const timer = new MockTimerApi().setNow(1_000_000);
        // +22 400 pages out and +2 560 pages in, of 16 KB, over 10 s: 350 MB and 40 MB.
        const probe = new MemoryProbeClient(
            darwinReadings(vmStat(73_689_885, 51_129_088), vmStat(73_712_285, 51_131_648)), timer);

        const first = await probe.sampleOn('darwin');
        expect([first?.swapOutMbps, first?.swapInMbps]).toEqual([null, null]);
        // 970 000 pages of 16 KB occupied by the compressor.
        expect(first?.compressorMb).toBe(15_156);

        timer.setNow(1_010_000);
        const second = await probe.sampleOn('darwin');
        expect([second?.swapOutMbps, second?.swapInMbps, second?.compressorMb]).toEqual([35, 4, 15_156]);
    });

    it('a counter that went backwards (a wrap or a reboot) is UNKNOWN, never negative; the next delta recovers', async () => {
        const timer = new MockTimerApi().setNow(0);
        const probe = new MemoryProbeClient(darwinReadings(
            vmStat(1_000_000, 500_000), vmStat(10, 500_640), vmStat(650, 500_640)), timer);

        await probe.sampleOn('darwin');
        timer.setNow(10_000);
        const wrapped = await probe.sampleOn('darwin');
        // Swap-out went backwards: unknown. Swap-in still counted up: 640 pages of 16 KB over 10 s = 1 MB/s.
        expect([wrapped?.swapOutMbps, wrapped?.swapInMbps]).toEqual([null, 1]);

        timer.setNow(20_000);
        const recovered = await probe.sampleOn('darwin');
        expect([recovered?.swapOutMbps, recovered?.swapInMbps]).toEqual([1, 0]);
    });

    it('a vm_stat without the swap counters leaves the rates and the compressor UNKNOWN', async () => {
        const probe = new MemoryProbeClient(darwinReadings(VM_STAT, VM_STAT), new MockTimerApi());
        await probe.sampleOn('darwin');
        const sample = await probe.sampleOn('darwin');
        expect([sample?.swapOutMbps, sample?.swapInMbps, sample?.compressorMb]).toEqual([null, null, null]);
    });

    it('Linux: pswpout / pswpin from /proc/vmstat, sized by getconf PAGESIZE asked once; no compressor', async () => {
        const timer = new MockTimerApi().setNow(0);
        const native = new MockNativeProcessApi();
        for (const [out, inn] of [[1_000, 2_000], [26_600, 4_560]]) {
            native.respond('cat', ['/proc/meminfo', '/proc/vmstat', '/proc/pressure/memory'],
                native.ok(`${MEMINFO}pswpin ${String(inn)}\npswpout ${String(out)}\n`));
        }
        native.respond('getconf', ['PAGESIZE'], native.ok('4096\n'));
        const probe = new MemoryProbeClient(native, timer);

        const first = await probe.sampleOn('linux');
        expect([first?.swapOutMbps, first?.swapInMbps, first?.compressorMb]).toEqual([null, null, null]);
        timer.setNow(10_000);
        const second = await probe.sampleOn('linux');
        // +25 600 pages out and +2 560 in, of 4 KB, over 10 s: 10 MB/s and 1 MB/s.
        expect([second?.swapOutMbps, second?.swapInMbps, second?.compressorMb]).toEqual([10, 1, null]);
        expect(native.commandLines().filter((line: string): boolean => line.startsWith('getconf'))).toHaveLength(1);
    });
});

