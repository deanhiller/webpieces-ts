import * as fs from 'fs';
import * as path from 'path';

import { MachineApi } from '@webpieces/tooling-common';
import { toError } from '@webpieces/tooling-common/to-error';

/** How long a build may hold the lock before another writer stops waiting and appends anyway. */
const LOCK_RETRY_MS = 50;
const LOCK_TIMEOUT_MS = 2000;

/**
 * The filesystem primitives `BuildsLog` uses, every one SWALLOWING its own error — the ledger may never fail
 * a build (see `builds-log.ts`'s file docblock). Split out of `BuildsLog` with `BuildsLogLock` (#1506) to keep
 * that file under the size limit.
 */
export class QuietFs {
    ensureDir(file: string): void {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            // webpieces-disable catch-must-propagate -- the build ledger may never fail a build; a failed file op is a skipped row, by design
        } catch (err: unknown) {
            const error = toError(err);
            void error;
        }
    }

    unlinkQuietly(file: string): void {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            if (fs.existsSync(file)) fs.unlinkSync(file);
            // webpieces-disable catch-must-propagate -- the build ledger may never fail a build; a failed file op is a skipped row, by design
        } catch (err: unknown) {
            const error = toError(err);
            void error;
        }
    }

    renameQuietly(from: string, to: string): void {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            if (fs.existsSync(from)) fs.renameSync(from, to);
            // webpieces-disable catch-must-propagate -- the build ledger may never fail a build; a failed file op is a skipped row, by design
        } catch (err: unknown) {
            const error = toError(err);
            void error;
        }
    }

    readTextOrEmpty(file: string): string {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
            // webpieces-disable catch-must-propagate -- the build ledger may never fail a build; a failed file op is a skipped row, by design
        } catch (err: unknown) {
            const error = toError(err);
            void error;
            return '';
        }
    }

    readLines(file: string): string[] {
        const text = this.readTextOrEmpty(file);
        if (text === '') return [];
        return text.split('\n').filter((line: string): boolean => line.trim() !== '');
    }
}

/**
 * The ledger lock, `~/.webpieces/builds.log.lock` — `{"pid":N,"started":<epochMs>}`. Belt-and-braces for an
 * append (a row under `PIPE_BUF` is one indivisible write) and load-bearing for rotation. Never throws.
 */
export class BuildsLogLock {
    constructor(private readonly machine: MachineApi, private readonly quiet: QuietFs) {}

    /**
     * Take the ledger lock, retrying every `LOCK_RETRY_MS` until `LOCK_TIMEOUT_MS`. False means "carry on
     * without it" — never an error, and never a reason to skip the append.
     *
     * The mechanism is `MainSyncLockService.tryAcquireMainSyncLock`'s, proven and deliberately copied
     * rather than re-invented: an `wx` (O_CREAT|O_EXCL) create so exactly one of N racers wins, a payload
     * carrying pid + started so a dead holder is identifiable, stale reclaim gated on pid liveness, and a
     * re-read afterwards to confirm the entry on disk is OURS (a simultaneous reclaimer could have
     * unlinked ours and written its own between the two calls).
     */
    tryAcquire(lockFile: string): boolean {
        const deadline = Date.now() + LOCK_TIMEOUT_MS;
        this.quiet.ensureDir(lockFile);
        // Rendered rather than JSON.stringify'd off an anonymous object — two fields, both numbers, and
        // the file's whole contract is `{"pid":N,"started":M}`.
        const payload = `{"pid":${String(this.machine.pid())},"started":${String(Date.now())}}\n`;
        for (;;) {
            if (this.createExclusive(lockFile, payload)) return true;
            if (!this.isHolderAlive(lockFile)) {
                this.quiet.unlinkQuietly(lockFile);
                if (this.createExclusive(lockFile, payload) && this.holderIsUs(lockFile)) return true;
            }
            if (Date.now() >= deadline) return false;
            this.sleep(LOCK_RETRY_MS);
        }
    }

    release(lockFile: string): void {
        if (!this.holderIsUs(lockFile)) return;
        this.quiet.unlinkQuietly(lockFile);
    }

    // O_CREAT|O_EXCL write: true when THIS call created the file, false when it already existed.
    private createExclusive(file: string, payload: string): boolean {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            fs.writeFileSync(file, payload, { flag: 'wx' });
            return true;
            // webpieces-disable catch-must-propagate -- the build ledger may never fail a build; a failed file op is a skipped row, by design
        } catch (err: unknown) {
            const error = toError(err);
            void error;
            return false;
        }
    }

    // The pid recorded in the lock file, or 0 when there is no readable lock.
    private lockHolderPid(lockFile: string): number {
        const text = this.quiet.readTextOrEmpty(lockFile);
        if (text === '') return 0;
        const match = /"pid"\s*:\s*(\d+)/.exec(text);
        return match === null ? 0 : Number.parseInt(match[1], 10);
    }

    // An unreadable or pid-less lock file counts as DEAD: it is a corpse from a crashed writer, and
    // leaving it forever would mean every future append silently skips rotation.
    private isHolderAlive(lockFile: string): boolean {
        const pid = this.lockHolderPid(lockFile);
        return pid > 0 && this.machine.isAlive(pid);
    }

    private holderIsUs(lockFile: string): boolean {
        return this.lockHolderPid(lockFile) === this.machine.pid();
    }

    // A blocking sleep, because the lock retry sits on a synchronous append path that must not become
    // async — `finish()` is called from a `finally` and an async logger there could outlive the process.
    private sleep(ms: number): void {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
            // webpieces-disable catch-must-propagate -- the build ledger may never fail a build; a failed file op is a skipped row, by design
        } catch (err: unknown) {
            const error = toError(err);
            void error;
        }
    }
}
