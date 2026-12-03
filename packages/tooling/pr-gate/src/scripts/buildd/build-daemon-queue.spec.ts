import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { CliExitError, RuleFailError } from '@webpieces/rules-config';
import { MEMORY_PRESSURE_WARN, MemorySampleDto, ProcessRowDto, ShellTerminationDto } from '@webpieces/tooling-common';
import { CheckoutLayout, MockScheduledTask, ScriptedShellRun, specTempDirs } from '@webpieces/tooling-testkit';

// The PUBLIC client, imported from the package entry point exactly as a consumer does — never a deep import.
import {
    BuildDaemonQueue, QueuedWork, QueuedWorkKind, QueuedWorkRequest, WORK_KIND_DEPLOY, WORK_KIND_TERRAFORM,
} from '../../index';
import { CapturedOutput, PrGateFeature } from '../../__tests__/feature-harness';
import { MemoryConnection } from '../../__tests__/mock-build-daemon-host';
import { BuildAffected, BuildGateOptions, QUEUE_PLACE_FIFO } from '../workflow/build-affected';
import { BUILD_STAGE } from '../workflow/build-gate-log';
import { WorkTicket } from '../workflow/work-ticket';
import { RepoConfigFixture } from '../workflow/repo-config-testkit';
import { BuildQueueCommand, BuildQueueOptions } from '../commands/build-queue-command';
import {
    AcquireMessage, BUILDD_SOCKET_FILE, DaemonCodec, DaemonMessage, PrioritizeMessage, RejectMessage, WaitMessage,
} from './build-daemon-protocol';

/**
 * ══ DEPLOYS, SLOTS, BACKLOG REFUSAL AND HAND-SET PRIORITY (#1504) ═══════════════════════════════════════
 *
 * Feature tests through the shipped container: builds through `BuildAffected`, deploy and terraform work
 * through the PUBLIC `BuildDaemonQueue` (imported from the package entry point), and reordering through
 * `wp-build-queue`. Only the edges are mocked — the build command, the clock, memory, and the daemon's socket,
 * whose `startDaemon` runs the REAL `wp-buildd` in this process.
 */

let feature: PrGateFeature;
let output: CapturedOutput;
const GB = 1024;

beforeEach(async () => {
    feature = await PrGateFeature.create();
    output = CapturedOutput.start();
});

afterEach(() => {
    output.stop();
});

function home(...parts: string[]): string {
    return path.join(feature.machine.homeDir(), '.webpieces', ...parts);
}

// webpieces-disable no-any-unknown -- the user's config file is arbitrary JSON by definition
function homeConfig(config: Record<string, unknown>): void {
    fs.mkdirSync(home(), { recursive: true });
    fs.writeFileSync(home('config.json'), JSON.stringify(config));
}

function repo(name: string): string {
    const dir = path.join(specTempDirs.makeReal('wp-buildd-q-'), `repo-${name}`);
    new CheckoutLayout().primary(dir, `dean/${name}`);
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
class HeldBuild {
    readonly done: Promise<void>;
    error: Error | null = null;
    private finishers: ((run: ScriptedShellRun) => void)[] = [];

    constructor(readonly name: string) {
        feature.processes.respondToShell(`build-${name}`, (): Promise<ScriptedShellRun> =>
            new Promise<ScriptedShellRun>((resolve: (run: ScriptedShellRun) => void): void => {
                this.finishers.push(resolve);
            }));
        this.done = feature.container.get(BuildAffected)
            .runBuildGate(repo(name), new BuildGateOptions(
                '🛠️  Build gate', 'pnpm wp-build gh 1504', 'Build failed.', BUILD_STAGE, QUEUE_PLACE_FIFO,
                new WorkTicket('gh', '1504')))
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

/** Deploy or terraform work joining through the PUBLIC client, as a consumer's pipeline does. */
class HeldWork {
    work: QueuedWork | null = null;
    error: Error | null = null;
    said = '';
    readonly done: Promise<void>;

    constructor(readonly kind: QueuedWorkKind, readonly name: string) {
        this.done = feature.container.get(BuildDaemonQueue)
            .acquire(new QueuedWorkRequest(kind, repo(name), 'none'), (text: string): void => {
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

async function settle(): Promise<void> {
    for (let i = 0; i < 50; i += 1) await new Promise<void>((resolve: () => void): void => void setImmediate(resolve));
}

async function tick(): Promise<void> {
    const tasks = feature.timer.getScheduledTasks()
        .filter((t: MockScheduledTask): boolean => t.task.description === 'buildd tick');
    for (const task of tasks) task.run();
    await settle();
}

function memory(usedGb: number, totalGb = 64): void {
    feature.memory.set(new MemorySampleDto(totalGb * GB, (totalGb - usedGb) * GB, 0, 0, MEMORY_PRESSURE_WARN));
}

async function queueText(first = '', priority = ''): Promise<string> {
    let text = '';
    await feature.container.get(BuildQueueCommand).run(new BuildQueueOptions(false, '', first, priority),
        (chunk: string): void => {
            text += chunk;
        });
    return text;
}

/** The lines of one section (`## Running` / `## Waiting`) of the daemon's view. */
async function section(name: string): Promise<string[]> {
    const text = (await queueText()).split(`## ${name}\n`)[1] ?? '';
    return text.split('\n\n')[0].split('\n').filter((l: string): boolean => l.trim() !== '');
}

/** The daemon id of the one waiting or running entry whose line names `branch=dean/<name>`. */
async function idOf(name: string): Promise<string> {
    const line = (await queueText()).split('\n').find((l: string): boolean => l.includes(`branch=dean/${name} `)) ?? '';
    return /id (\S+)$/.exec(line)?.[1] ?? '';
}

function ledger(kind: string): string[] {
    const file = home('builds.log');
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').split('\n').filter((l: string): boolean => l.startsWith(`${kind}\t`));
}

describe('a deploy joins the line through the public client and costs TWO slots', () => {
    it('with 2 slots free it is admitted, occupies both, and shows as ONE entry of weight 2', async () => {
        homeConfig({ maxConcurrentBuilds: 2 });
        const deploy = new HeldWork(WORK_KIND_DEPLOY, 'deploy');
        await deploy.done;
        expect(deploy.error).toBeNull();
        expect(deploy.work?.weight).toBe(2);
        const text = await queueText();
        expect(text).toContain('Builds: 1 running on 2 of 2 slots');
        expect(await section('Running')).toHaveLength(1);
        expect((await section('Running'))[0]).toContain('kind=deploy weight=2');

        const build = new HeldBuild('a');
        await settle();
        expect(build.runs()).toBe(0);
        expect(await queueText()).toContain('Why the next build is not admitted: all 2 build slots are busy.');
        await deploy.end();
        await settle();
        expect(build.runs()).toBe(1);
        await build.end();
        expect(ledger('START').filter((r: string): boolean => r.includes('\tby=deploy\tkind=deploy\tweight=2\t')))
            .toHaveLength(1);
        expect(ledger('DONE-SUCCESS').filter((r: string): boolean => r.includes('\tby=deploy\t'))).toHaveLength(1);
    });

    it('waits until BOTH its slots are free, and says why', async () => {
        homeConfig({ maxConcurrentBuilds: 2 });
        const build = new HeldBuild('a');
        await settle();
        const deploy = new HeldWork(WORK_KIND_DEPLOY, 'deploy');
        await settle();
        expect(deploy.work).toBeNull();
        expect(deploy.said).toContain('the next in line is a deploy that needs 2 slots, and only 1 of 2 are free');
        expect(ledger('QUEUED').filter((r: string): boolean => r.includes('\tkind=deploy\tweight=2\t'))).toHaveLength(1);
        await build.end();
        await deploy.done;
        expect(deploy.work).not.toBeNull();
        await deploy.end();
    });
});

describe('a deploy is NEVER pre-empted', () => {
    it('above the high mark the daemon stops a BUILD, even an older one, and never the newer deploy', async () => {
        memory(8);
        homeConfig({ maxConcurrentBuilds: 4 });
        feature.machine.setPid(9400);
        feature.memory.setProcesses([new ProcessRowDto(9400, 1, 6 * GB, 60, 'node')]);
        feature.timer.setNow(1_000);
        const build = new HeldBuild('a');
        await settle();
        feature.timer.setNow(2_000);
        const deploy = new HeldWork(WORK_KIND_DEPLOY, 'deploy');
        await deploy.done;

        memory(60);
        await tick();
        expect(output.stdout).toContain('this build was PRE-EMPTED');
        expect(deploy.said).not.toContain('pre-empt');
        expect((await section('Running')).join('\n')).toContain('kind=deploy');
        expect((await section('Waiting')).join('\n')).toContain('branch=dean/a ');

        await tick();
        await tick();
        expect((await section('Running')).join('\n')).toContain('kind=deploy');

        memory(8);
        await tick();
        expect(build.runs()).toBe(2);
        await build.end();
        await deploy.end();
        expect(build.error).toBeNull();
    });

    it('with only a deploy running and memory high, it holds and the alert says nothing may be pre-empted', async () => {
        memory(8);
        homeConfig({ maxConcurrentBuilds: 4 });
        const deploy = new HeldWork(WORK_KIND_DEPLOY, 'deploy');
        await deploy.done;
        const terraform = new HeldWork(WORK_KIND_TERRAFORM, 'tf');
        await terraform.done;
        memory(60);
        await tick();
        const build = new HeldBuild('a');
        await settle();
        await tick();
        expect(build.runs()).toBe(0);
        expect(feature.daemon.alerts[0].message).toContain('only deploy / terraform work is running, and that is never pre-empted');
        memory(8);
        await tick();
        await build.end();
        await terraform.end();
        await deploy.end();
    });
});

describe('builds are refused outright while builds wait; deploy and terraform work only queues', () => {
    it('the first build that cannot start waits; the next is REFUSED naming the setting, and never runs', async () => {
        homeConfig({ maxConcurrentBuilds: 1 });
        const a = new HeldBuild('a');
        await settle();
        const b = new HeldBuild('b');
        await settle();
        const c = new HeldBuild('c');
        await settle();
        await c.done;
        expect(c.error).toBeInstanceOf(CliExitError);
        expect(c.error?.message).toContain('this build was REFUSED — 1 build(s) already waiting');
        expect(c.error?.message).toContain('`maxWaitingBuilds` (~/.webpieces/config.json, default 1) is 1');
        expect(c.error?.message).toContain('Finish other work first, or run the same command again later');
        // never-tell-an-ai-to-end-its-turn: it names what to do instead, and never prescribes stopping.
        expect(c.error?.message).not.toMatch(/end (your|the) turn|stop working|no further tool calls/i);
        expect(c.runs()).toBe(0);

        const deploy = new HeldWork(WORK_KIND_DEPLOY, 'deploy');
        await settle();
        const terraform = new HeldWork(WORK_KIND_TERRAFORM, 'tf');
        await settle();
        expect([deploy.error, terraform.error]).toEqual([null, null]);
        const waiting = (await section('Waiting')).join('\n');
        expect(waiting).toContain('kind=deploy weight=2');
        expect(waiting).toContain('kind=terraform weight=1');

        await a.end();
        await deploy.done;
        await deploy.end();
        await terraform.done;
        await terraform.end();
        await settle();
        await b.end();
    });

    it('a waiting deploy does not count: a build behind it queues instead of being refused', async () => {
        homeConfig({ maxConcurrentBuilds: 1 });
        const a = new HeldBuild('a');
        await settle();
        const deploy = new HeldWork(WORK_KIND_DEPLOY, 'deploy');
        await settle();
        const b = new HeldBuild('b');
        await settle();
        expect(b.error).toBeNull();
        expect(await section('Waiting')).toHaveLength(2);
        await a.end();
        await deploy.done;
        await deploy.end();
        await settle();
        await b.end();
        expect(b.runs()).toBe(1);
    });

    it('the limit is configurable: maxWaitingBuilds 2 lets a second build wait', async () => {
        homeConfig({ maxConcurrentBuilds: 1, maxWaitingBuilds: 2 });
        const a = new HeldBuild('a');
        await settle();
        const b = new HeldBuild('b');
        await settle();
        const c = new HeldBuild('c');
        await settle();
        expect([b.error, c.error]).toEqual([null, null]);
        expect(await queueText()).toContain('a new build is refused once 2 build(s) wait');
        await a.end();
        await settle();
        await b.end();
        await settle();
        await c.end();
    });
});

describe('priority: kinds first by config, and one entry reordered by hand', () => {
    it('by default a waiting deploy starts before a build that waited longer', async () => {
        homeConfig({ maxConcurrentBuilds: 2, maxWaitingBuilds: 5 });
        const a = new HeldBuild('a');
        await settle();
        const x = new HeldBuild('x');
        await settle();
        feature.timer.setNow(1_000);
        const b = new HeldBuild('b');
        await settle();
        feature.timer.setNow(2_000);
        const deploy = new HeldWork(WORK_KIND_DEPLOY, 'deploy');
        await settle();
        const waiting = await section('Waiting');
        expect(waiting[0]).toMatch(/branch=dean\/deploy .*priority=15, kind=deploy/);
        expect(waiting[1]).toMatch(/branch=dean\/b .*priority=35, kind=build/);
        await a.end();
        await x.end();
        await deploy.done;
        expect(b.runs()).toBe(0);
        await deploy.end();
        await settle();
        await b.end();
    });

    it('kindPriority in ~/.webpieces/config.json puts builds first instead', async () => {
        homeConfig({ maxConcurrentBuilds: 1, kindPriority: ['build', 'deploy'] });
        const a = new HeldBuild('a');
        await settle();
        const deploy = new HeldWork(WORK_KIND_DEPLOY, 'deploy');
        await settle();
        const b = new HeldBuild('b');
        await settle();
        const waiting = await section('Waiting');
        expect(waiting[0]).toMatch(/branch=dean\/b .*priority=15/);
        expect(waiting[1]).toMatch(/branch=dean\/deploy .*priority=25/);
        await a.end();
        await settle();
        expect(b.runs()).toBe(1);
        await b.end();
        await deploy.done;
        await deploy.end();
    });

    it('wp-build-queue --first moves one waiting entry to the front, live, and stops nothing running', async () => {
        homeConfig({ maxConcurrentBuilds: 1 });
        const a = new HeldBuild('a');
        await settle();
        const b = new HeldBuild('b');
        await settle();
        const deploy = new HeldWork(WORK_KIND_DEPLOY, 'deploy');
        await settle();
        expect((await section('Waiting'))[0]).toContain('branch=dean/deploy ');

        const id = await idOf('b');
        const text = await queueText(id.slice(0, 8), '');
        expect(text).toContain(`Moved ${id}: priority=14, first in line. Nothing running was stopped.`);
        expect((await section('Waiting'))[0]).toMatch(/branch=dean\/b .*priority=14 \(set by hand\)/);
        expect(a.runs()).toBe(1);
        expect((await section('Running')).join('\n')).toContain('branch=dean/a ');

        await a.end();
        await settle();
        expect(b.runs()).toBe(1);
        expect(deploy.work).toBeNull();
        await b.end();
        await deploy.done;
        await deploy.end();
    });

    it('wp-build-queue --priority <id>:<n> sets a priority; a running id, an unknown id and a bad value are refused', async () => {
        homeConfig({ maxConcurrentBuilds: 1 });
        const a = new HeldBuild('a');
        await settle();
        const deploy = new HeldWork(WORK_KIND_DEPLOY, 'deploy');
        await settle();
        const b = new HeldBuild('b');
        await settle();
        const id = await idOf('b');
        expect(await queueText('', `${id}:3`)).toContain(`Re-prioritized ${id}: priority=3.`);
        expect((await section('Waiting'))[0]).toMatch(/branch=dean\/b .*priority=3 \(set by hand\)/);

        await expect(queueText('', `${await idOf('a')}:1`)).rejects.toThrow(/is already running — priority only orders/);
        await expect(queueText('', 'nope:1')).rejects.toThrow(/no build or deploy with id nope is in line/);
        await expect(queueText('', 'just-an-id')).rejects.toBeInstanceOf(RuleFailError);

        await a.end();
        await settle();
        await b.end();
        await deploy.done;
        await deploy.end();
    });
});

describe('the contract additions (#1504): additive, and an older client is never refused', () => {
    async function rawClient(): Promise<MemoryConnection> {
        const connection = await feature.daemon.connect(home(BUILDD_SOCKET_FILE));
        if (connection === null) throw new Error('no daemon listening');
        return connection as MemoryConnection;
    }

    async function exchange(connection: MemoryConnection, message: DaemonMessage): Promise<DaemonMessage[]> {
        const received: DaemonMessage[] = [];
        connection.onMessage((m: DaemonMessage): void => void received.push(m));
        connection.send(message);
        await settle();
        return received;
    }

    function acquire(id: string, kind: string, rejectable: boolean): AcquireMessage {
        return new AcquireMessage(id, '/repos/r', '', 4242, 'build', 'primary', `dean/${id}`, false, 1, false, 0, 0,
            kind, 0, rejectable);
    }

    it('reject{id,reason} answers only a REJECTABLE build; an older client (no kind, rejectable absent) waits', async () => {
        homeConfig({ maxConcurrentBuilds: 1 });
        const a = new HeldBuild('a');
        await settle();
        const first = await exchange(await rawClient(), acquire('w1', '', false));
        expect(first).toEqual([new WaitMessage('w1', 1, 1, 'all 1 build slots are busy')]);
        const old = await exchange(await rawClient(), acquire('w2', '', false));
        expect(old).toEqual([new WaitMessage('w2', 2, 2, 'all 1 build slots are busy')]);
        const fresh = await exchange(await rawClient(), acquire('w3', 'build', true));
        expect(fresh).toHaveLength(1);
        expect(fresh[0]).toBeInstanceOf(RejectMessage);
        expect((fresh[0] as RejectMessage).reason).toContain('2 build(s) already waiting');
        await a.end();
    });

    it('prioritize{id,priority,first} answers the full id and the priority now in effect', async () => {
        homeConfig({ maxConcurrentBuilds: 1 });
        const a = new HeldBuild('a');
        await settle();
        await exchange(await rawClient(), acquire('waiting-1', 'deploy', false));
        expect(await exchange(await rawClient(), new PrioritizeMessage('waiting', 7, false, '')))
            .toEqual([new PrioritizeMessage('waiting-1', 7, false, '')]);
        await a.end();
    });

    it('the new fields and messages decode, and an older acquire reads as a weight-1, never-refused build', () => {
        const codec = new DaemonCodec();
        for (const m of [new RejectMessage('r', 'why'), new PrioritizeMessage('p', -2, true, 'err')]) {
            expect(codec.decode(codec.encode(m).trimEnd())).toEqual(m);
        }
        expect(codec.decode('{"type":"acquire","id":"y","kind":"deploy","weight":2,"rejectable":true}'))
            .toEqual(new AcquireMessage('y', '', '', 0, '', '', '', false, 0, false, 0, 0, 'deploy', 2, true));
        expect(codec.decode('{"type":"acquire","id":"z"}'))
            .toEqual(new AcquireMessage('z', '', '', 0, '', '', '', false, 0, false, 0, 0, '', 0, false));
    });
});
