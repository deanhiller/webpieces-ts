import { spawn, spawnSync } from 'child_process';
import { bindingScopeValues, injectable } from 'inversify';

import { toError } from '../to-error';
import { CapturedRunDto, ChildProcessCalls } from './child-process-calls';
import { NativeProcessApi, ProcessResultDto, ShellTerminationDto } from './native-process-api';

/** The production {@link NativeProcessApi}: programs started without a shell, except `runShellToFile`. */
@injectable(bindingScopeValues.Singleton)
export class NativeProcessClient extends NativeProcessApi {
    private readonly calls = new ChildProcessCalls();

    override run(program: string, args: string[], cwd?: string, signal?: AbortSignal): Promise<ProcessResultDto> {
        return this.calls.captured(program, args, new CapturedRunDto(cwd, process.env, signal));
    }

    override passThrough(program: string, args: string[], cwd?: string): Promise<ProcessResultDto> {
        return this.calls.inherited(program, args, cwd);
    }

    // eslint-disable-next-line @typescript-eslint/max-params
    override runShellToFile(
        command: string, cwd: string, outputFd: number, env: NodeJS.ProcessEnv, signal: AbortSignal | null,
    ): Promise<ShellTerminationDto> {
        return new Promise<ShellTerminationDto>((resolve: (termination: ShellTerminationDto) => void): void => {
            let settled = false;
            const child = spawn(command, { cwd, env, shell: true, stdio: ['ignore', outputFd, outputFd] });
            signal?.addEventListener('abort', (): void => this.terminateTree(child.pid), { once: true });
            child.on('error', (err: Error): void => {
                if (settled) return;
                settled = true;
                resolve(new ShellTerminationDto(null, null, err.message));
            });
            child.on('close', (code: number | null, signal: NodeJS.Signals | null): void => {
                if (settled) return;
                settled = true;
                resolve(new ShellTerminationDto(code, signal, null));
            });
        });
    }

    /**
     * SIGTERM `rootPid` and every process descended from it, deepest first (#1495) — a build's shell, nx, and
     * nx's workers — read from ONE `ps` answer. Best effort: a process that already exited is skipped.
     */
    private terminateTree(rootPid: number | undefined): void {
        if (rootPid === undefined) return;
        const ps = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' });
        const children = new Map<number, number[]>();
        for (const line of (ps.stdout ?? '').split('\n')) {
            const parts = line.trim().split(/\s+/).map((p: string): number => Number.parseInt(p, 10));
            if (parts.length !== 2 || parts.some((n: number): boolean => !Number.isFinite(n))) continue;
            children.set(parts[1], [...(children.get(parts[1]) ?? []), parts[0]]);
        }
        const order: number[] = [];
        const pending = [rootPid];
        while (pending.length > 0) {
            const pid = pending.shift() ?? rootPid;
            if (order.includes(pid)) continue;
            order.push(pid);
            pending.push(...(children.get(pid) ?? []));
        }
        for (const pid of order.reverse()) {
            // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
            try {
                process.kill(pid, 'SIGTERM');
                // webpieces-disable catch-must-propagate -- a process that exited between ps and kill is the goal already reached
            } catch (err: unknown) {
                const error = toError(err);
                void error;
            }
        }
    }
}
