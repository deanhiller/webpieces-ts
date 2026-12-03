import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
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
