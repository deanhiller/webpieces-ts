import { vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { ShellTerminationDto, MEMORY_PRESSURE_WARN, MemorySampleDto } from '@webpieces/tooling-common';
import { CheckoutLayout, MockScheduledTask, ScriptedShellRun, specTempDirs } from '@webpieces/tooling-testkit';

import { BuildDaemonQueue, QueuedWork, QueuedWorkKind, QueuedWorkRequest, QueuePriority } from '../index';
import { BuildAffected, BuildGateOptions, QUEUE_PLACE_FIFO } from '../scripts/workflow/build-affected';
import { BUILD_STAGE } from '../scripts/workflow/build-gate-log';
import { WorkTicket } from '../scripts/workflow/work-ticket';
import { RepoConfigFixture } from '../scripts/workflow/repo-config-testkit';
import { BuildQueueCommand, BuildQueueOptions } from '../scripts/commands/build-queue-command';
import { PrGateCliApp } from '../scripts/pr-gate-cli-app';
import { PrGateCliExit, PrGateCliInvocation, PrGateCliOutput, PrGateCliStdin } from '../scripts/pr-gate-cli-invocation';
import { CapturedOutput, PrGateFeature } from './feature-harness';

/**
 * The world the build daemon's queue feature tests run in (#1504, #1508, #1584): builds through `BuildAffected`, the
 * published `wp-*` commands through `PrGateCliApp`, deploy and terraform work through the PUBLIC `BuildDaemonQueue`,
 * and `wp-build-queue` — over the shipped container, with only the edges mocked (the build command, the clock,
 * memory, the daemon's socket whose `startDaemon` runs the REAL `wp-buildd` in this process, and the environment).
 * Shared by `build-daemon-queue.spec.ts` and `build-daemon-hotfix.spec.ts`.
 */
// Live bindings: each spec reads the world `openQueueWorld` built for the test running now.
export let feature: PrGateFeature;
export let output: CapturedOutput;
export const GB = 1024;

/** A fresh world per test: the shipped container with only its edges mocked, and the console captured. */
export async function openQueueWorld(): Promise<void> {
    feature = await PrGateFeature.create();
    output = CapturedOutput.start();
}

export function closeQueueWorld(): void {
    output.stop();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
}

/** The command runs under an AI agent's harness (#1516: that no longer changes what `--priority` allows). */
export function asAgent(): void {
    vi.stubEnv('CLAUDECODE', '1');
}

/** (#1584) No AI harness runs the command — a human at a plain terminal (the spec itself may run under one). */
export function asHuman(): void {
    for (const name of ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CODEX_SESSION_ID', 'CODEX_THREAD_ID']) vi.stubEnv(name, '');
}

export function home(...parts: string[]): string {
    return path.join(feature.machine.homeDir(), '.webpieces', ...parts);
}

// webpieces-disable no-any-unknown -- the user's config file is arbitrary JSON by definition
export function homeConfig(config: Record<string, unknown>): void {
    fs.mkdirSync(home(), { recursive: true });
    fs.writeFileSync(home('config.json'), JSON.stringify(config));
}

/** A checkout of its own on `branch` — `dean/<name>` unless a test names another (a `/hotfix/` one, #1584). */
export function repo(name: string, branch = `dean/${name}`): string {
    const dir = path.join(specTempDirs.makeReal('wp-buildd-q-'), `repo-${name}`);
    new CheckoutLayout().primary(dir, branch);
    const fixture = new RepoConfigFixture();
    const config = fixture.load();
    // webpieces-disable no-any-unknown -- narrowing one nested section
    const commands = config['commands'] as Record<string, Record<string, unknown>>;
    commands['pr-gate']['buildCommand'] = `build-${name}`;
    fixture.writeTo(dir, config);
    feature.git.respond(['-C', dir, 'rev-parse', '--short', 'HEAD'], feature.git.ok('abc1234\n'));
    return dir;
}

/** A `wp-*` build the test holds open until `end()`. */
export class HeldBuild {
    readonly done: Promise<void>;
    error: Error | null = null;
    private finishers: ((run: ScriptedShellRun) => void)[] = [];

    constructor(readonly name: string, priority: QueuePriority = QueuePriority.NORMAL, branch = `dean/${name}`) {
        feature.processes.respondToShell(`build-${name}`, (): Promise<ScriptedShellRun> =>
            new Promise<ScriptedShellRun>((resolve: (run: ScriptedShellRun) => void): void => {
                this.finishers.push(resolve);
            }));
        this.done = feature.container.get(BuildAffected)
            .runBuildGate(repo(name, branch), new BuildGateOptions(
                '🛠️  Build gate', 'pnpm wp-build gh 1508', 'Build failed.', BUILD_STAGE, QUEUE_PLACE_FIFO,
                new WorkTicket('gh', '1508'), priority))
            .catch((err: Error): void => {
                this.error = err;
            });
    }

    async end(): Promise<void> {
        this.finishers.pop()?.(new ScriptedShellRun(`${this.name} built\n`, new ShellTerminationDto(0, null, null)));
        await this.done;
    }

    runs(): number {
        return feature.processes.shellCalls.filter((c): boolean => c.args[0] === `build-${this.name}`).length;
    }
}

/** One stream a `wp-*` command writes to. */
export class TextSink extends PrGateCliOutput {
    text = '';

    override write(bytes: string): void {
        this.text += bytes;
    }
}

export class NoStdin extends PrGateCliStdin {
    override read(): string {
        return '';
    }
}

export class RecordedExit extends PrGateCliExit {
    code: number | null = null;

    override exit(code: number): void {
        this.code = code;
    }
}

/** A published `wp-*` command run the way its user runs it — argv in, stdout / stderr / exit code out. */
export class CliRun {
    readonly done: Promise<void>;
    readonly exit = new RecordedExit();
    private readonly out = new TextSink();
    private readonly err = new TextSink();

    constructor(binName: string, argv: string[], cwd = '/fixture/repo') {
        this.done = feature.container.get(PrGateCliApp).run(
            new PrGateCliInvocation(binName, argv, cwd, new NoStdin(), this.out, this.err, this.exit));
    }

    get stderr(): string {
        return this.err.text;
    }
}

/** `pnpm wp-build gh 1516 <flags>` in a checkout of its own, whose build the test holds open until `end()`. */
export class CliBuild {
    readonly run: CliRun;
    private readonly finishers: ((run: ScriptedShellRun) => void)[] = [];

    constructor(readonly name: string, flags: string[], branch = `dean/${name}`) {
        const dir = repo(name, branch);
        vi.spyOn(process, 'cwd').mockReturnValue(dir);
        feature.processes.respondToShell(`build-${name}`, (): Promise<ScriptedShellRun> =>
            new Promise<ScriptedShellRun>((resolve: (run: ScriptedShellRun) => void): void => {
                this.finishers.push(resolve);
            }));
        this.run = new CliRun('wp-build', ['gh', '1516', ...flags], dir);
    }

    get done(): Promise<void> {
        return this.run.done;
    }

    get exit(): RecordedExit {
        return this.run.exit;
    }

    get stderr(): string {
        return this.run.stderr;
    }

    async end(): Promise<void> {
        this.finishers.pop()?.(new ScriptedShellRun(`${this.name} built\n`, new ShellTerminationDto(0, null, null)));
        await this.run.done;
    }

    runs(): number {
        return feature.processes.shellCalls.filter((c): boolean => c.args[0] === `build-${this.name}`).length;
    }
}

/** Deploy or terraform work joining through the PUBLIC client, as a consumer's pipeline does. */
export class HeldWork {
    work: QueuedWork | null = null;
    error: Error | null = null;
    said = '';
    readonly done: Promise<void>;

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        readonly kind: QueuedWorkKind, readonly name: string, priority: QueuePriority = QueuePriority.NORMAL,
        branch = `dean/${name}`,
    ) {
        this.done = feature.container.get(BuildDaemonQueue)
            .acquire(new QueuedWorkRequest(kind, repo(name, branch), 'none', priority), (text: string): void => {
                this.said += text;
            })
            .then((work: QueuedWork): void => {
                this.work = work;
            }, (err: Error): void => {
                this.error = err;
            });
    }

    async end(exitCode = 0): Promise<void> {
        const work = this.work;
        if (work === null) throw new Error(`${this.name} was never admitted`);
        await feature.container.get(BuildDaemonQueue).release(work, exitCode);
    }
}

export async function settle(): Promise<void> {
    for (let i = 0; i < 50; i += 1) await new Promise<void>((resolve: () => void): void => void setImmediate(resolve));
}

export async function tick(): Promise<void> {
    const tasks = feature.timer.getScheduledTasks()
        .filter((t: MockScheduledTask): boolean => t.task.description === 'buildd tick');
    for (const task of tasks) task.run();
    await settle();
}

export function memory(usedGb: number, totalGb = 64): void {
    feature.memory.set(new MemorySampleDto(totalGb * GB, (totalGb - usedGb) * GB, 0, 0, MEMORY_PRESSURE_WARN, null, null, null));
}

/** `pnpm wp-build-queue`, or with `id` given `pnpm wp-build-queue --priority <id> <level>`. */
export async function queueText(id = '', level = ''): Promise<string> {
    let text = '';
    await feature.container.get(BuildQueueCommand).run(new BuildQueueOptions(false, '', id !== '', id, level),
        (chunk: string): void => {
            text += chunk;
        });
    return text;
}

/** The lines of one section (`## Running` / `## Waiting`) of the daemon's view. */
export async function section(name: string): Promise<string[]> {
    const text = (await queueText()).split(`## ${name}\n`)[1] ?? '';
    return text.split('\n\n')[0].split('\n').filter((l: string): boolean => l.trim() !== '');
}

/** The daemon id of the one waiting or running entry whose line names `branch=dean/<name>`. */
export async function idOf(name: string): Promise<string> {
    const line = (await queueText()).split('\n').find((l: string): boolean => l.includes(`branch=dean/${name} `)) ?? '';
    return /id (\S+)$/.exec(line)?.[1] ?? '';
}

export function ledger(kind: string): string[] {
    const file = home('builds.log');
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').split('\n').filter((l: string): boolean => l.startsWith(`${kind}\t`));
}
