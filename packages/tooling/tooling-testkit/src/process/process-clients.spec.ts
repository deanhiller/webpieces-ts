import * as fs from 'fs';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
    GitProcessClient,
    MachineClient,
    NativeProcessClient,
    PROCESS_KILLED,
    PROCESS_NOT_STARTED,
} from '@webpieces/tooling-common';

import { specTempDirs } from '../spec-temp-dirs';

/**
 * The FEW real-process tests (#1381). Every feature test in the tooling rebinds these edges to mocks;
 * this is the one place that proves the production clients really start the program, report its exit
 * code, capture its output whole, and never throw for a program that could not be started.
 *
 * They sit here, beside the MOCKS of the same edges, rather than in `@webpieces/tooling-common` beside
 * the clients: a scratch directory must come from `specTempDirs` (so it is reaped), which lives in this
 * package, and tooling-common may not depend on its own testkit.
 */

const dirs: string[] = [];

function scratch(): string {
    const dir = specTempDirs.make('wp-process-clients-');
    dirs.push(dir);
    return dir;
}

afterEach((): void => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('GitProcessClient', () => {
    it("reports git's exit code and output, and a refusal as a non-zero result rather than a throw", async () => {
        const dir = scratch();
        const git = new GitProcessClient();

        expect((await git.run(['init', '-q', '-b', 'main'], dir)).code).toBe(0);
        const inside = await git.run(['rev-parse', '--is-inside-work-tree'], dir);
        expect(inside.ok).toBe(true);
        expect(inside.stdout.trim()).toBe('true');

        const missing = await git.run(['rev-parse', '--verify', 'no-such-ref'], dir);
        expect(missing.code).toBe(128);
        expect(missing.stderr).toContain('Needed a single revision');
    });

    it('reports a git that could not be started (a cwd that does not exist) as PROCESS_NOT_STARTED', async () => {
        const result = await new GitProcessClient().run(['status'], path.join(scratch(), 'gone'));
        expect(result.code).toBe(PROCESS_NOT_STARTED);
        expect(result.stderr).toContain('ENOENT');
    });

    // The guard's blocking path: same contract, synchronously.
    it("runSync reports git's exit code and output without a promise, and a missing cwd as not started", () => {
        const dir = scratch();
        const git = new GitProcessClient();
        expect(git.runSync(['init', '-q', '-b', 'main'], dir, 30_000).code).toBe(0);
        expect(git.runSync(['rev-parse', '--is-inside-work-tree'], dir, 30_000).stdout.trim()).toBe(
            'true',
        );
        expect(git.runSync(['rev-parse', '--verify', 'no-such-ref'], dir, 30_000).code).toBe(128);
        expect(git.runSync(['status'], path.join(dir, 'gone'), 30_000).code).toBe(
            PROCESS_NOT_STARTED,
        );
    });
});

describe('a deadline kills the run', () => {
    // What CommandTimeouts relies on: aborting the signal kills the child and the run resolves KILLED.
    it('reports a run whose signal aborted as PROCESS_KILLED, never as a hang or a throw', async () => {
        const abort = new AbortController();
        const running = new NativeProcessClient().run(
            process.execPath,
            ['-e', 'setInterval(() => undefined, 1000)'],
            undefined,
            abort.signal,
        );
        abort.abort();
        const result = await running;
        expect(result.code).toBe(PROCESS_KILLED);
        expect(result.ok).toBe(false);
    });
});

describe('NativeProcessClient', () => {
    it('captures stdout and stderr separately and returns the exit code', async () => {
        const result = await new NativeProcessClient().run(process.execPath, [
            '-e',
            'process.stdout.write("out"); process.stderr.write("err"); process.exit(3)',
        ]);
        expect(result.code).toBe(3);
        expect(result.stdout).toBe('out');
        expect(result.stderr).toBe('err');
    });

    it('never throws for a program that is not on PATH', async () => {
        const result = await new NativeProcessClient().run('no-such-program-anywhere-1381', []);
        expect(result.code).toBe(PROCESS_NOT_STARTED);
        expect(result.ok).toBe(false);
    });

    it('a pass-through run returns the exit code and captures nothing', async () => {
        const result = await new NativeProcessClient().passThrough(process.execPath, [
            '-e',
            'process.exit(5)',
        ]);
        expect(result.code).toBe(5);
        expect(result.stdout).toBe('');
    });

    it('runShellToFile sends stdout AND stderr to the file, whole, and returns the exit code', async () => {
        const dir = scratch();
        const file = path.join(dir, 'build.log');
        const fd = fs.openSync(file, 'w');
        const ended = await new NativeProcessClient().runShellToFile(
            'echo out-line $WP_SPEC_MARK; echo err-line 1>&2; awk \'BEGIN{for(i=0;i<5000;i++) print "line-" i}\'; exit 7 # a trailing comment',
            dir,
            fd,
            { ...process.env, WP_SPEC_MARK: 'from-env' },
            null,
        );
        fs.closeSync(fd);

        expect(ended.code).toBe(7);
        expect(ended.signal).toBeNull();
        const body = fs.readFileSync(file, 'utf8');
        expect(body).toContain('out-line from-env');
        expect(body).toContain('err-line');
        expect(body.trim().split('\n')).toHaveLength(5002);
        expect(body).toContain('line-4999');
    });

    it('runShellToFile reports a command killed by a signal', async () => {
        const dir = scratch();
        const fd = fs.openSync(path.join(dir, 'build.log'), 'w');
        const ended = await new NativeProcessClient().runShellToFile(
            'kill -TERM $$',
            dir,
            fd,
            process.env,
            null,
        );
        fs.closeSync(fd);
        expect(ended.code).toBeNull();
        expect(ended.signal).toBe('SIGTERM');
    });

    it('runShellToFile reports a command that could not be started instead of throwing', async () => {
        const dir = scratch();
        const fd = fs.openSync(path.join(dir, 'build.log'), 'w');
        const ended = await new NativeProcessClient().runShellToFile(
            'echo never',
            path.join(dir, 'gone'),
            fd,
            process.env,
            null,
        );
        fs.closeSync(fd);
        expect(ended.startError).toContain('ENOENT');
    });
});

describe('MachineClient — the machine edge speaks ps and atomic executable copies correctly (#1483)', () => {
    it("reads this process's own start time: at or before now, and no earlier than its uptime says", () => {
        const before = Date.now();
        const started = new MachineClient().processStartMs(process.pid);
        expect(started).not.toBeNull();
        // `ps` lstart is whole seconds, truncated down — hence the margin.
        expect(started as number).toBeLessThanOrEqual(before);
        expect(started as number).toBeGreaterThanOrEqual(before - process.uptime() * 1000 - 2_000);
    });

    it('answers unknown, never a time, for a pid no process holds', () => {
        expect(new MachineClient().processStartMs(2 ** 31 - 2)).toBeNull();
    });

    it('copies to distinct inodes, reuses current content, and atomically migrates old hardlinks', () => {
        const dir = scratch();
        const binary = path.join(dir, 'node');
        fs.writeFileSync(binary, 'v1');
        const firstIdentity = new MachineClient().executableIdentity(binary);
        const link = path.join(dir, 'bin', 'repo', 'wp-repo');
        const machine = new MachineClient();
        expect(machine.ensureExecutableCopy(binary, link, machine.executableIdentity(binary))).toBe(
            '',
        );
        expect(fs.statSync(link).ino).not.toBe(fs.statSync(binary).ino);
        const inode = fs.statSync(link).ino;
        expect(machine.ensureExecutableCopy(binary, link, machine.executableIdentity(binary))).toBe(
            '',
        );

        expect(fs.statSync(link).ino).toBe(inode);

        // The node binary was replaced by a new file (an upgrade): the link must follow it.
        fs.rmSync(binary);
        fs.writeFileSync(binary, 'v2');
        expect(machine.ensureExecutableCopy(binary, link, machine.executableIdentity(binary))).toBe(
            '',
        );
        expect(fs.readFileSync(link, 'utf8')).toBe('v2');
        expect(machine.ensureExecutableCopy(binary, link, firstIdentity)).toContain(
            'runtime changed',
        );
        expect(fs.readFileSync(link, 'utf8')).toBe('v2');
        const shared = path.join(dir, 'shared');
        fs.linkSync(binary, shared);
        fs.rmSync(link);
        fs.linkSync(binary, link);
        const sourceInode = fs.statSync(binary).ino;
        const sourceMode = fs.statSync(binary).mode;
        expect(machine.ensureExecutableCopy(binary, link, machine.executableIdentity(binary))).toBe(
            '',
        );
        expect(fs.statSync(link).ino).not.toBe(sourceInode);
        expect(fs.statSync(shared).ino).toBe(sourceInode);
        expect(fs.statSync(binary).mode).toBe(sourceMode);
        expect(fs.readFileSync(binary, 'utf8')).toBe('v2');
        expect(fs.readdirSync(path.dirname(link))).toEqual(['wp-repo']);
    });

    it('migrates a symlink without changing its source and never accepts a differently named inode', () => {
        const dir = scratch();
        const binary = path.join(dir, 'node');
        const alias = path.join(dir, 'wp-a');
        const other = path.join(dir, 'wp-b');
        fs.writeFileSync(binary, 'runtime', { mode: 0o751 });
        fs.symlinkSync(binary, alias);
        const machine = new MachineClient();
        expect(
            machine.ensureExecutableCopy(binary, alias, machine.executableIdentity(binary)),
        ).toBe('');
        expect(machine.ensureExecutableCopy(alias, other, machine.executableIdentity(alias))).toBe(
            '',
        );
        expect(fs.lstatSync(alias).isSymbolicLink()).toBe(false);
        expect(
            new Set([binary, alias, other].map((file: string): number => fs.statSync(file).ino))
                .size,
        ).toBe(3);
        expect(fs.statSync(binary).mode & 0o777).toBe(0o751);
        expect(fs.statSync(alias).mode & 0o777).toBe(0o751);
        expect(fs.readFileSync(binary, 'utf8')).toBe('runtime');
        const blocked = path.join(dir, 'blocked');
        fs.writeFileSync(blocked, 'not a directory');
        expect(
            machine.ensureExecutableCopy(
                binary,
                path.join(blocked, 'wp-a'),
                machine.executableIdentity(binary),
            ),
        ).not.toBe('');
        expect(fs.readFileSync(binary, 'utf8')).toBe('runtime');
    });

    it('returns why it could not link instead of throwing', () => {
        const dir = scratch();
        expect(
            new MachineClient().ensureExecutableCopy(
                path.join(dir, 'missing'),
                path.join(dir, 'l'),
                'missing',
            ),
        ).toContain('ENOENT');
    });

    it('makes, reads and atomically repoints a symlink; resolves it; lists and probes paths without throwing (#1513)', () => {
        const dir = fs.realpathSync(scratch());
        const libA = path.join(dir, 'a', 'lib');
        const libB = path.join(dir, 'b', 'lib');
        fs.mkdirSync(libA, { recursive: true });
        fs.mkdirSync(libB, { recursive: true });
        fs.writeFileSync(path.join(libA, 'libnode.127.dylib'), '');
        const shared = path.join(dir, 'bin', 'lib');
        const machine = new MachineClient();

        expect(machine.readSymlink(shared)).toBeNull();
        expect(machine.pathExists(shared)).toBe(false);
        expect(machine.replaceSymlink(libA, shared)).toBe('');
        expect(machine.readSymlink(shared)).toBe(libA);
        expect(machine.realPath(shared)).toBe(libA);
        expect(machine.listDir(shared)).toEqual(['libnode.127.dylib']);
        expect(machine.replaceSymlink(libB, shared)).toBe('');
        expect(machine.readSymlink(shared)).toBe(libB);
        expect(fs.readdirSync(path.join(dir, 'bin'))).toEqual(['lib']);

        // A dangling symlink still EXISTS — it is a path somebody made.
        fs.rmSync(libB, { recursive: true });
        expect(machine.pathExists(shared)).toBe(true);
        expect(machine.listDir(shared)).toEqual([]);
        expect(machine.realPath(path.join(dir, 'missing'))).toBe(path.join(dir, 'missing'));
        expect(machine.readSymlink(libA)).toBeNull();
    });

    it('returns why a symlink could not be made instead of throwing', () => {
        const dir = scratch();
        fs.writeFileSync(path.join(dir, 'bin'), 'a file, so nothing can be made under it');
        expect(
            new MachineClient().replaceSymlink('/somewhere/lib', path.join(dir, 'bin', 'lib')),
        ).not.toBe('');
    });

    it('says whether a node binary starts: this node does, a missing one says why (#1513)', () => {
        const machine = new MachineClient();
        expect(machine.nodeStarts(process.execPath)).toBe('');
        expect(machine.nodeStarts(path.join(scratch(), 'no-such-node'))).toContain('ENOENT');
    });
});
