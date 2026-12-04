import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';
import { bindingScopeValues, injectable } from 'inversify';

import { toError } from '../to-error';
import { ChildProcessCalls } from './child-process-calls';
import { MachineApi } from './machine-api';

/** `ps` answers in milliseconds; a box so loaded it does not within this long gets "unknown", never a hang. */
const PS_TIMEOUT_MS = 3_000;
/**
 * How long one `ps` answer is reused for a pid. A waiting build asks about every live START several times a
 * poll; within this window a recycled pid can at worst read "alive" a few seconds longer — the old behaviour.
 */
const START_CACHE_MS = 5_000;
/** `node -e 0` starts in well under a second; a linked node that has not by then is treated as one that does not. */
const NODE_START_TIMEOUT_MS = 10_000;

/** One cached `ps` answer. Data-only. */
class CachedStart {
    constructor(readonly startMs: number | null, readonly askedMs: number) {}
}

/** The production {@link MachineApi}: node's own home directory, pid, and the kernel's process table. */
@injectable(bindingScopeValues.Singleton)
export class MachineClient extends MachineApi {
    private readonly starts = new Map<number, CachedStart>();
    private readonly calls = new ChildProcessCalls();

    override homeDir(): string {
        return os.homedir();
    }

    override pid(): number {
        return process.pid;
    }

    /**
     * `process.kill(pid, 0)` sends no signal — it only asks the kernel. ESRCH is the ONE answer that proves
     * death; EPERM proves the opposite (it exists, it is somebody else's). Pid reuse is an accepted
     * imprecision: it errs toward "still running", which costs a wait, never an extra concurrent build.
     */
    override isAlive(pid: number): boolean {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            process.kill(pid, 0);
            return true;
            // webpieces-disable catch-must-propagate -- the kernel's ESRCH-vs-EPERM code IS the answer being asked for
        } catch (err: unknown) {
            const error = toError(err);
            return (error as NodeJS.ErrnoException).code !== 'ESRCH';
        }
    }

    /**
     * `ps -o lstart= -p <pid>` — `Thu Dec  3 09:12:01 2026`, in the local zone, on macOS and Linux alike
     * (`LC_ALL=C` pins the English names). Second resolution, truncated DOWN, so a real build's own process
     * never reads as started after the row it wrote. Anything that does not parse is null — unknown.
     */
    override processStartMs(pid: number): number | null {
        const now = Date.now();
        const cached = this.starts.get(pid);
        if (cached !== undefined && now - cached.askedMs < START_CACHE_MS) return cached.startMs;
        const result = this.calls.capturedSync(
            'ps', ['-o', 'lstart=', '-p', String(pid)], os.tmpdir(), { ...process.env, LC_ALL: 'C' }, PS_TIMEOUT_MS);
        const text = result.code === 0 ? result.stdout.trim() : '';
        const parsed = text === '' ? Number.NaN : Date.parse(text);
        const startMs = Number.isFinite(parsed) ? parsed : null;
        this.starts.set(pid, new CachedStart(startMs, now));
        return startMs;
    }

    override nodeExecPath(): string {
        return process.execPath;
    }

    override ensureHardLink(existing: string, linkPath: string): string {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            const target = fs.statSync(existing);
            if (fs.existsSync(linkPath)) {
                const current = fs.statSync(linkPath);
                if (current.ino === target.ino && current.dev === target.dev) return '';
                fs.unlinkSync(linkPath);
            }
            fs.mkdirSync(path.dirname(linkPath), { recursive: true });
            fs.linkSync(existing, linkPath);
            return '';
            // webpieces-disable catch-must-propagate -- a second build linking the same name at the same moment is success, not failure
        } catch (err: unknown) {
            const error = toError(err);
            return this.sameFile(existing, linkPath) ? '' : error.message;
        }
    }

    override realPath(file: string): string {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            return fs.realpathSync(file);
            // webpieces-disable catch-must-propagate -- an unresolvable path is answered with itself, by contract
        } catch (err: unknown) {
            const error = toError(err);
            void error;
            return file;
        }
    }

    override listDir(dir: string): string[] {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            return fs.readdirSync(dir);
            // webpieces-disable catch-must-propagate -- a missing directory holds nothing, by contract
        } catch (err: unknown) {
            const error = toError(err);
            void error;
            return [];
        }
    }

    override pathExists(file: string): boolean {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            fs.lstatSync(file);
            return true;
            // webpieces-disable catch-must-propagate -- lstat failing IS the answer "nothing there"
        } catch (err: unknown) {
            const error = toError(err);
            void error;
            return false;
        }
    }

    override readSymlink(file: string): string | null {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            return fs.readlinkSync(file);
            // webpieces-disable catch-must-propagate -- missing or not-a-symlink is the answer null, by contract
        } catch (err: unknown) {
            const error = toError(err);
            void error;
            return null;
        }
    }

    override replaceSymlink(target: string, linkPath: string): string {
        const temp = `${linkPath}.${String(process.pid)}.tmp`;
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            fs.mkdirSync(path.dirname(linkPath), { recursive: true });
            fs.rmSync(temp, { force: true });
            fs.symlinkSync(target, temp);
            // rename(2) replaces an existing symlink atomically: a loader never finds the path missing.
            fs.renameSync(temp, linkPath);
            return '';
            // webpieces-disable catch-must-propagate -- a second build pointing it at the same target at the same moment is success
        } catch (err: unknown) {
            const error = toError(err);
            this.removeQuietly(temp);
            return this.readSymlink(linkPath) === target ? '' : error.message;
        }
    }

    // Best-effort cleanup of a temp symlink that may never have been made (or whose parent is not a directory).
    private removeQuietly(file: string): void {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            fs.rmSync(file, { force: true });
            // webpieces-disable catch-must-propagate -- a leftover temp name is harmless; the real failure is already being returned
        } catch (err: unknown) {
            const error = toError(err);
            void error;
        }
    }

    override nodeStarts(binary: string): string {
        const result = this.calls.capturedSync(binary, ['-e', '0'], os.tmpdir(), process.env, NODE_START_TIMEOUT_MS);
        if (result.code === 0) return '';
        const line = result.stderr.split('\n').map((l: string): string => l.trim()).find((l: string): boolean => l !== '');
        return line ?? `exit ${String(result.code)}`;
    }

    override askTerminal(prompt: string): Promise<string | null> {
        if (process.stdin.isTTY !== true) return Promise.resolve(null);
        const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
        return new Promise<string | null>((resolve: (answer: string | null) => void): void => {
            let answered = false;
            rl.question(prompt, (answer: string): void => {
                answered = true;
                rl.close();
                resolve(answer);
            });
            // EOF (Ctrl-D) before a line is an empty answer, which every caller refuses.
            rl.on('close', (): void => {
                if (!answered) resolve('');
            });
        });
    }

    // True when both paths exist and are one inode — what a concurrent `ensureHardLink` leaves behind.
    private sameFile(a: string, b: string): boolean {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            const first = fs.statSync(a);
            const second = fs.statSync(b);
            return first.ino === second.ino && first.dev === second.dev;
            // webpieces-disable catch-must-propagate -- a missing path is the answer "not the same file"
        } catch (err: unknown) {
            const error = toError(err);
            void error;
            return false;
        }
    }
}
