import { describe, expect, it } from 'vitest';
import {
    MEMORY_PRESSURE_CRITICAL, MEMORY_PRESSURE_NORMAL, MEMORY_PRESSURE_UNKNOWN, MEMORY_PRESSURE_WARN,
    MemoryProbeClient, MemorySampleDto, ProcessRowDto,
} from '@webpieces/tooling-common';

import { MockNativeProcessApi } from './mock-native-process-api';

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
    native.respond('cat', ['/proc/meminfo', '/proc/pressure/memory'],
        code === 0 ? native.ok(stdout) : native.fail(code, 'cat: /proc/pressure/memory: No such file', stdout));
    return native;
}

describe('MemoryProbeClient on macOS', () => {
    it('reads total RAM, available pages, swap and the kernel pressure level', async () => {
        const sample = await new MemoryProbeClient(darwin('1')).sampleOn('darwin');
        // 65536 free + 65536 inactive pages of 16 KB = 2048 MB.
        expect(sample).toEqual(new MemorySampleDto(65_536, 2_048, 14_167, 15_360, MEMORY_PRESSURE_NORMAL));
    });

    it('maps the pressure levels 2 and 4 to WARN and CRITICAL', async () => {
        expect((await new MemoryProbeClient(darwin('2')).sampleOn('darwin'))?.pressure).toBe(MEMORY_PRESSURE_WARN);
        expect((await new MemoryProbeClient(darwin('4')).sampleOn('darwin'))?.pressure).toBe(MEMORY_PRESSURE_CRITICAL);
    });

    it('answers null, never a throw, when sysctl fails', async () => {
        const native = new MockNativeProcessApi();
        native.respond('sysctl', SYSCTL, native.fail(1, 'unknown oid'));
        native.respond('vm_stat', [], native.ok(VM_STAT));
        expect(await new MemoryProbeClient(native).sampleOn('darwin')).toBeNull();
    });
});

describe('MemoryProbeClient on Linux', () => {
    it('reads /proc/meminfo and the PSI averages', async () => {
        const psi = 'some avg10=12.00 avg60=3.00 avg300=1.00 total=1\nfull avg10=0.50 avg60=0.00 avg300=0.00 total=1\n';
        const sample = await new MemoryProbeClient(linux(MEMINFO + psi)).sampleOn('linux');
        expect(sample).toEqual(new MemorySampleDto(32_000, 8_000, 1_000, 4_000, MEMORY_PRESSURE_WARN));
    });

    it('reads CRITICAL from full stalls, and UNKNOWN on a kernel without PSI', async () => {
        const full = 'some avg10=40.00 avg60=0 avg300=0 total=1\nfull avg10=9.00 avg60=0 avg300=0 total=1\n';
        expect((await new MemoryProbeClient(linux(MEMINFO + full)).sampleOn('linux'))?.pressure)
            .toBe(MEMORY_PRESSURE_CRITICAL);
        expect((await new MemoryProbeClient(linux(MEMINFO, 1)).sampleOn('linux'))?.pressure)
            .toBe(MEMORY_PRESSURE_UNKNOWN);
    });

    it('answers null when /proc/meminfo lacks the fields', async () => {
        expect(await new MemoryProbeClient(linux('nothing useful\n', 1)).sampleOn('linux')).toBeNull();
    });
});

describe('MemoryProbeClient elsewhere', () => {
    it('answers null and starts nothing on a platform it has no probe for', async () => {
        const native = new MockNativeProcessApi();
        expect(await new MemoryProbeClient(native).sampleOn('win32')).toBeNull();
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
        expect(await new MemoryProbeClient(native).processes()).toEqual([
            new ProcessRowDto(1, 0, 10, 10 * 86_400 + 7_200, '/sbin/launchd'),
            new ProcessRowDto(100, 1, 100, 65, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --flag'),
            new ProcessRowDto(200, 100, 200, 7_200, 'node nx serve lang-angular'),
        ]);
    });

    it('answers null when ps fails', async () => {
        const broken = new MockNativeProcessApi();
        broken.respond('ps', PS, broken.fail(1, 'ps: not permitted'));
        expect(await new MemoryProbeClient(broken).processes()).toBeNull();
    });
});

