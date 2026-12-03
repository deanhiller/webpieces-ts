import * as fs from 'fs';
import * as path from 'path';
import { injectable, bindingScopeValues } from 'inversify';
import { HOME_CONFIG_DIR } from '@webpieces/rules-config';
import { BuildsLog } from '@webpieces/rules-config';
import { MachineApi } from '@webpieces/tooling-common';
import { toError } from '@webpieces/tooling-common/to-error';

import { BUILDD_LOCK_FILE } from './build-daemon-protocol';

/** Who holds `~/.webpieces/buildd.lock`. Data-only. */
export class DaemonLockHolder {
    constructor(readonly pid: number, readonly version: string, readonly startedMs: number) {}
}

/**
 * EXACTLY ONE DAEMON (#1495): `~/.webpieces/buildd.lock`, created with O_EXCL so one of any number of racing
 * starters wins. A holder whose process is gone (or whose pid was recycled — `BuildsLog.isLive`) is a crashed
 * daemon, and its lock is taken over. The socket bind is the second guard.
 */
@injectable(bindingScopeValues.Singleton)
export class BuildDaemonLock {
    constructor(private readonly machine: MachineApi, private readonly buildsLog: BuildsLog) {}

    lockPath(home: string): string {
        return path.join(home, HOME_CONFIG_DIR, BUILDD_LOCK_FILE);
    }

    /** Take the lock for `version`, or return the LIVE holder that has it. */
    acquire(home: string, version: string, nowMs: number): DaemonLockHolder | null {
        const file = this.lockPath(home);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        for (let attempt = 0; attempt < 2; attempt += 1) {
            if (this.create(file, new DaemonLockHolder(this.machine.pid(), version, nowMs))) return null;
            const holder = this.read(home);
            if (holder !== null && this.buildsLog.isLive(holder.pid, holder.startedMs)) return holder;
            fs.rmSync(file, { force: true });
        }
        return this.read(home) ?? new DaemonLockHolder(0, '', 0);
    }

    /** Give the lock back — only when it is still OURS (a newer daemon may already have taken it). */
    release(home: string, version: string): void {
        const holder = this.read(home);
        if (holder !== null && holder.pid === this.machine.pid() && holder.version === version) {
            fs.rmSync(this.lockPath(home), { force: true });
        }
    }

    read(home: string): DaemonLockHolder | null {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            // webpieces-disable no-any-unknown -- the lock file's JSON, narrowed field by field below
            const raw = JSON.parse(fs.readFileSync(this.lockPath(home), 'utf8')) as Record<string, unknown>;
            const pid = typeof raw['pid'] === 'number' ? raw['pid'] : 0;
            const version = typeof raw['version'] === 'string' ? raw['version'] : '';
            const startedMs = typeof raw['startedMs'] === 'number' ? raw['startedMs'] : 0;
            return pid > 0 ? new DaemonLockHolder(pid, version, startedMs) : null;
            // webpieces-disable catch-must-propagate -- no lock file, or a torn one, is "no holder"
        } catch (err: unknown) {
            const error = toError(err);
            void error;
            return null;
        }
    }

    private create(file: string, holder: DaemonLockHolder): boolean {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            fs.writeFileSync(file, JSON.stringify(holder), { flag: 'wx' });
            return true;
            // webpieces-disable catch-must-propagate -- EEXIST is the ordinary "somebody holds it" answer; anything else propagates
        } catch (err: unknown) {
            const error = toError(err);
            // webpieces-disable no-any-unknown -- node attaches `code` to fs errors without typing it on Error
            if ((error as unknown as Record<string, unknown>)['code'] === 'EEXIST') return false;
            throw error;
        }
    }
}
