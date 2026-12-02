import * as os from 'os';
import { bindingScopeValues, injectable } from 'inversify';

import { toError } from '../to-error';
import { MachineApi } from './machine-api';

/** The production {@link MachineApi}: node's own home directory, pid, and the kernel's process table. */
@injectable(bindingScopeValues.Singleton)
export class MachineClient extends MachineApi {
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
}
