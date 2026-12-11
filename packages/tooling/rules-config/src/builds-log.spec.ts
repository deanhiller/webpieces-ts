import { specTempDirs } from '@webpieces/tooling-testkit';
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
    BuildsLog, BuildTicket, BuildTermination, BUILDS_LOG_GENERATIONS, BUILD_START,
    MAX_BUILDS_LOG_BYTES, MAX_ROW_BYTES, REASON_EXIT_CODE, REASON_SIGNAL, REASON_SUCCESS, REASON_TASKS_FAILED,
} from './builds-log';
import { DotWebpieces , MachineClient } from '@webpieces/tooling-common';


const dirs: string[] = [];

afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/**
 * A throwaway HOME. NOTHING in this suite may touch the real `~/.webpieces/builds.log` — it is the
 * developer's actual machine-wide ledger, and a spec that appended to it would both corrupt real data
 * and make its own assertions depend on whatever else the box happened to be building.
 */
function fakeHome(): string {
    const dir = specTempDirs.makeReal('wp-buildslog-');
    dirs.push(dir);
    return dir;
}

function ledger(): BuildsLog {
    return new BuildsLog(new DotWebpieces(), new MachineClient());
}

function readLog(home: string): string[] {
    const file = new BuildsLog(new DotWebpieces(), new MachineClient()).logPath(home);
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').split('\n').filter((line: string): boolean => line.trim() !== '');
}

/**
 * A pid no process can hold — death as a fact, not a mock, and with no process started (#1381).
 *
 * It is above every kernel's pid ceiling (Linux caps `pid_max` at 2^22, macOS at 99999), so the kernel
 * itself answers `process.kill(pid, 0)` with ESRCH: the same one answer a reaped child's pid gets. (A
 * killed-but-UNREAPED child would still answer "alive", which is the trap this must never walk into.)
 */
function deadPid(): number {
    const pid = 2 ** 31 - 2;
    expect((): boolean => process.kill(pid, 0)).toThrow(/ESRCH/);
    return pid;
}

/** Write a START row by hand for a pid we control. The renderer is exercised elsewhere. */
function writeStartRow(home: string, id: string, pid: number): void {
    const file = new BuildsLog(new DotWebpieces(), new MachineClient()).logPath(home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file,
        `${BUILD_START}\tid=${id}\tt=${new Date().toISOString()}\tms=${String(Date.now())}\t`
        + `by=build\trepo=/tmp/x\ttree=primary\tcwd=/tmp/x\tbranch=main\tpid=${String(pid)}\twp=\n`);
}

describe('BuildsLog — START/DONE pairing by uuid', () => {
    it('counts a START with no DONE as running, and stops counting it once finished', () => {
        const home = fakeHome();
        const log = ledger();
        const ticket = log.start('build', process.cwd(), 'gh-1491', home);
        expect(log.running(home).map((b: { id: string }): string => b.id)).toEqual([ticket.id]);
        log.finish(ticket, new BuildTermination(0, null, REASON_SUCCESS), home);
        expect(log.running(home)).toEqual([]);
    });

    it('pairs the RIGHT start with the right done when several are open at once', () => {
        const home = fakeHome();
        const log = ledger();
        const first = log.start('build', process.cwd(), 'gh-1491', home);
        const second = log.start('review', process.cwd(), 'gh-1491', home);
        const third = log.start('finish', process.cwd(), 'gh-1491', home);
        log.finish(second, new BuildTermination(0, null, REASON_SUCCESS), home);
        const ids = log.running(home).map((b: { id: string }): string => b.id).sort();
        expect(ids).toEqual([first.id, third.id].sort());
    });

    it('records a FAILING build as DONE-FAIL carrying its exit code, and stops counting it', () => {
        const home = fakeHome();
        const log = ledger();
        const ticket = log.start('build', process.cwd(), 'gh-1491', home);
        log.finish(ticket, new BuildTermination(7, null, REASON_EXIT_CODE), home);
        expect(log.running(home)).toEqual([]);
        const done = readLog(home).filter((line: string): boolean => line.startsWith('DONE-FAIL\t'));
        expect(done).toHaveLength(1);
        expect(done[0]).toContain('exit=7');
        expect(done[0]).toContain('reason=exit-code');
        expect(done[0]).toContain(`id=${ticket.id}`);
    });

    it('records a signalled build with its null code and signal', () => {
        const home = fakeHome();
        const log = ledger();
        const ticket = log.start('build', process.cwd(), 'gh-1491', home);
        log.finish(ticket, new BuildTermination(null, 'SIGTERM', REASON_SIGNAL), home);
        const done = readLog(home).find((line: string): boolean => line.startsWith('DONE-FAIL\t'));
        expect(done).toContain('exit=null');
        expect(done).toContain('signal=SIGTERM');
        expect(done).toContain('reason=signal');
    });

    // #1480/#1541: nx exits 130 on an ordinary failed task. The row says exit=1 — a failed check, never the
    // shell's Ctrl-C number — and keeps nx's 130 only as the named diagnostic rawExit=.
    it('records a failed check that exited 130 as exit=1 reason=tasks-failed, nx code only as rawExit', () => {
        const home = fakeHome();
        const log = ledger();
        const ticket = log.start('review', process.cwd(), 'gh-1491', home);
        log.finish(ticket, new BuildTermination(130, null, REASON_TASKS_FAILED), home);
        const done = readLog(home).find((line: string): boolean => line.startsWith('DONE-FAIL\t')) ?? '';
        expect(done.split('\t')).toEqual(expect.arrayContaining(['exit=1', 'rawExit=130', 'reason=tasks-failed']));
        expect(done).not.toContain('exit=130');
        expect(done).not.toContain('signal=');
    });

    // A failed check that nx already reported as 1 needs no diagnostic.
    it('writes no rawExit when a failed check already exited 1', () => {
        const home = fakeHome();
        const log = ledger();
        log.finish(log.start('review', process.cwd(), 'gh-1491', home), new BuildTermination(1, null, REASON_TASKS_FAILED), home);
        const done = readLog(home).find((line: string): boolean => line.startsWith('DONE-FAIL\t')) ?? '';
        expect(done.split('\t')).toEqual(expect.arrayContaining(['exit=1', 'reason=tasks-failed']));
        expect(done).not.toContain('rawExit=');
    });

    it('writes no reason on a DONE-SUCCESS row', () => {
        const home = fakeHome();
        const log = ledger();
        log.finish(log.start('build', process.cwd(), 'gh-1491', home), new BuildTermination(0, null, REASON_SUCCESS), home);
        const done = readLog(home).find((line: string): boolean => line.startsWith('DONE-SUCCESS\t')) ?? '';
        expect(done).not.toContain('reason=');
        expect(done).not.toContain('exit=');
    });

    /**
     * The row-size invariant is what makes an unlocked append safe (a write at or under macOS `PIPE_BUF`
     * is indivisible), so it is a behaviour with a test, not a comment. Checked against a deliberately
     * absurd cwd so the clipping is what holds the line down, not the shortness of a temp path.
     */
    it('keeps every row under PIPE_BUF even with a pathologically long path', () => {
        const home = fakeHome();
        const deep = path.join(home, ...Array.from({ length: 8 }, (): string => 'a-very-long-directory-name'));
        fs.mkdirSync(deep, { recursive: true });
        const log = ledger();
        log.finish(log.start('build', deep, 'gh-1491', home), new BuildTermination(0, null, REASON_SUCCESS), home);
        for (const line of readLog(home)) {
            expect(Buffer.from(`${line}\n`, 'utf8').length).toBeLessThanOrEqual(MAX_ROW_BYTES);
        }
    });
});

describe('BuildsLog — a START whose process is DEAD is not running', () => {
    /**
     * THE REGRESSION THAT MATTERS MOST. A build killed with SIGKILL writes no DONE row. Without the pid
     * liveness test its START would count forever, the machine would sit permanently at the limit, and
     * every future `wp-build` would be refused with no way back short of deleting the file by hand.
     */
    it('drops an unpaired START whose pid has exited', () => {
        const home = fakeHome();
        writeStartRow(home, 'dead-build-uuid', deadPid());
        expect(ledger().running(home)).toEqual([]);
    });

    it('still counts an unpaired START whose pid IS alive', () => {
        const home = fakeHome();
        writeStartRow(home, 'live-build-uuid', process.pid);
        expect(ledger().running(home)).toHaveLength(1);
    });

    it('ignores a malformed row rather than throwing', () => {
        const home = fakeHome();
        const file = ledger().logPath(home);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, 'START\tnot even fields\n\nSTART\tid=\tpid=0\n');
        expect(ledger().running(home)).toEqual([]);
    });

    it('reports nothing, and never throws, when the ledger does not exist at all', () => {
        expect(ledger().running(fakeHome())).toEqual([]);
    });
});

describe('BuildsLog — rotation at 1 MB keeps exactly five generations', () => {
    it('shifts .4→.5 … .log→.1 and drops the oldest', () => {
        const home = fakeHome();
        const log = ledger();
        const file = log.logPath(home);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        // Every generation already present and individually identifiable, plus an oversized current log.
        for (let gen = 1; gen <= BUILDS_LOG_GENERATIONS; gen += 1) {
            fs.writeFileSync(log.rotatedPath(gen, home), `generation ${String(gen)}\n`);
        }
        fs.writeFileSync(file, 'x'.repeat(MAX_BUILDS_LOG_BYTES + 1));

        log.finish(log.start('build', process.cwd(), 'gh-1491', home), new BuildTermination(0, null, REASON_SUCCESS), home);

        // The current log was rotated to .1 and a fresh one holds only this build's two rows.
        expect(fs.statSync(log.rotatedPath(1, home)).size).toBeGreaterThan(MAX_BUILDS_LOG_BYTES);
        expect(readLog(home)).toHaveLength(2);
        // Each old generation moved up one, and the old .5 is gone rather than kept as a .6.
        for (let gen = 2; gen <= BUILDS_LOG_GENERATIONS; gen += 1) {
            expect(fs.readFileSync(log.rotatedPath(gen, home), 'utf8')).toBe(`generation ${String(gen - 1)}\n`);
        }
        expect(fs.existsSync(log.rotatedPath(BUILDS_LOG_GENERATIONS + 1, home))).toBe(false);
    });

    it('does NOT rotate a log that is still under the limit', () => {
        const home = fakeHome();
        const log = ledger();
        log.finish(log.start('build', process.cwd(), 'gh-1491', home), new BuildTermination(0, null, REASON_SUCCESS), home);
        expect(fs.existsSync(log.rotatedPath(1, home))).toBe(false);
        expect(readLog(home)).toHaveLength(2);
    });
});

describe('BuildsLog — concurrency', () => {
    /**
     * Many appenders at once, all landing intact. Rows are under `PIPE_BUF`, so even a writer that lost
     * the race for the lock cannot tear a line — which is the property that lets the append proceed
     * unlocked on timeout rather than failing the build it was logging.
     */
    it('lands every row intact when many builds start at the same instant', () => {
        const home = fakeHome();
        const log = ledger();
        const tickets: BuildTicket[] = [];
        for (let i = 0; i < 25; i += 1) tickets.push(log.start('build', process.cwd(), 'gh-1491', home));
        const lines = readLog(home);
        expect(lines).toHaveLength(25);
        for (const ticket of tickets) {
            expect(lines.filter((line: string): boolean => line.includes(`id=${ticket.id}`))).toHaveLength(1);
        }
        expect(log.running(home)).toHaveLength(25);
    });

    /**
     * A lock held by a LIVE process is not stolen — and the append happens anyway once the wait times
     * out. Logging may never fail a build, which is the whole reason the timeout path exists.
     */
    it('appends anyway, without throwing, when the lock is held by a live process', () => {
        const home = fakeHome();
        const log = ledger();
        const lock = log.lockPath(home);
        fs.mkdirSync(path.dirname(lock), { recursive: true });
        // OUR pid: alive by definition, so the holder is never reclaimed as stale.
        fs.writeFileSync(lock, `{"pid":${String(process.pid)},"started":${String(Date.now())}}\n`);
        const ticket = log.start('build', process.cwd(), 'gh-1491', home);
        expect(readLog(home).some((line: string): boolean => line.includes(`id=${ticket.id}`))).toBe(true);
        // The foreign lock is left exactly where it was — we never held it, so we never release it.
        expect(fs.existsSync(lock)).toBe(true);
    });

    it('reclaims a lock left behind by a DEAD process', () => {
        const home = fakeHome();
        const log = ledger();
        const pid = deadPid();
        const lock = log.lockPath(home);
        fs.mkdirSync(path.dirname(lock), { recursive: true });
        fs.writeFileSync(lock, `{"pid":${String(pid)},"started":${String(Date.now())}}\n`);
        const ticket = log.start('build', process.cwd(), 'gh-1491', home);
        expect(readLog(home).some((line: string): boolean => line.includes(`id=${ticket.id}`))).toBe(true);
        // Reclaimed AND released: a dead holder's lock must not survive the run that stepped over it.
        expect(fs.existsSync(lock)).toBe(false);
    });

    it('never throws when the ledger directory cannot be written', () => {
        const home = fakeHome();
        // A FILE where `.webpieces/` belongs: every mkdir/append below it fails with ENOTDIR.
        fs.writeFileSync(path.join(home, '.webpieces'), 'not a directory\n');
        const log = ledger();
        const ticket = log.start('build', process.cwd(), 'gh-1491', home);
        expect((): void => { log.finish(ticket, new BuildTermination(0, null, REASON_SUCCESS), home); }).not.toThrow();
        expect(log.running(home)).toEqual([]);
    });
});

describe('BuildsLog — executingVersion', () => {
    /**
     * Running from SOURCE (which is what this suite does, via tsconfig paths) has no enclosing
     * `node_modules/@webpieces/<pkg>`, and '' is the correct answer for that — not an error and not a
     * guess. The value is a log FIELD, so being unable to answer must degrade to an empty column.
     */
    it('answers a string, and never throws, wherever it is running from', () => {
        expect(typeof ledger().executingVersion()).toBe('string');
    });
});
