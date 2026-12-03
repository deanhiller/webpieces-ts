import 'reflect-metadata';
import { Container } from 'inversify';
import { GitProcessApi, MachineApi, MemoryProbeApi, NativeProcessApi, TimerApi } from '@webpieces/tooling-common';
import {
    MockGitProcessApi, MockMachineApi, MockMemoryProbeApi, MockNativeProcessApi, MockTimerApi, specTempDirs,
} from '@webpieces/tooling-testkit';

import { BuildsLog } from '@webpieces/rules-config';
import { PrGateContainer } from '../scripts/pr-gate-container';
import { BuildDaemonVersion } from '../scripts/buildd/build-daemon-client';
import { BuildDaemonHostApi } from '../scripts/buildd/build-daemon-host-api';
import { FixedDaemonVersion, MockBuildDaemonHost } from './mock-build-daemon-host';

/**
 * A feature test's program: the SHIPPED container (`new PrGateContainer().create()`, the one every `wp-*` bin
 * resolves from) with only the edges rebound to mocks. Everything a test resolves from `container` is the
 * production DAG; `git`, `processes` and `timer` are what the outside world answers (and the clock), and
 * `machine` is the computer itself — a throwaway HOME (so `~/.webpieces` is a temp dir) and a process table
 * the test edits (#1474) — and `memory` is what that computer's RAM, swap and pressure read as (#1477).
 * `daemon` is the build daemon's OS edge (#1495): an in-memory socket whose `startDaemon` runs the REAL
 * `wp-buildd` in this process, and `version` is the webpieces release the client (and, unless the test says
 * otherwise, the daemon) runs.
 *
 * A checkout's on-disk layout without git is `checkoutLayout` in `@webpieces/tooling-testkit`.
 */
export class PrGateFeature {
    constructor(
        readonly container: Container,
        readonly git: MockGitProcessApi,
        readonly processes: MockNativeProcessApi,
        readonly timer: MockTimerApi,
        readonly machine: MockMachineApi,
        readonly memory: MockMemoryProbeApi,
        readonly daemon: MockBuildDaemonHost,
        readonly version: FixedDaemonVersion,
    ) {}

    static async create(): Promise<PrGateFeature> {
        const container = new PrGateContainer().create();
        const git = new MockGitProcessApi();
        const processes = new MockNativeProcessApi();
        const timer = new MockTimerApi();
        const machine = new MockMachineApi(specTempDirs.makeReal('wp-machine-home-'));
        const memory = new MockMemoryProbeApi();
        (await container.rebind(GitProcessApi)).toConstantValue(git);
        (await container.rebind(NativeProcessApi)).toConstantValue(processes);
        (await container.rebind(TimerApi)).toConstantValue(timer);
        (await container.rebind(MachineApi)).toConstantValue(machine);
        (await container.rebind(MemoryProbeApi)).toConstantValue(memory);
        const daemon = new MockBuildDaemonHost(container);
        (await container.rebind(BuildDaemonHostApi)).toConstantValue(daemon);
        const version = new FixedDaemonVersion(container.get(BuildsLog));
        (await container.rebind(BuildDaemonVersion)).toConstantValue(version);
        return new PrGateFeature(container, git, processes, timer, machine, memory, daemon, version);
    }
}

/** Everything a program wrote to stdout and stderr while a test ran it. */
export class CapturedOutput {
    stdout = '';
    stderr = '';
    private readonly restore: (() => void)[] = [];

    static start(): CapturedOutput {
        const captured = new CapturedOutput();
        const out = process.stdout.write.bind(process.stdout);
        const err = process.stderr.write.bind(process.stderr);
        process.stdout.write = ((chunk: string | Uint8Array): boolean => {
            captured.stdout += String(chunk);
            return true;
        }) as typeof process.stdout.write;
        process.stderr.write = ((chunk: string | Uint8Array): boolean => {
            captured.stderr += String(chunk);
            return true;
        }) as typeof process.stderr.write;
        captured.restore.push((): void => {
            process.stdout.write = out;
            process.stderr.write = err;
        });
        return captured;
    }

    stop(): void {
        for (const undo of this.restore) undo();
        this.restore.length = 0;
    }
}
