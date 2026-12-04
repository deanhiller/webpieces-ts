import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { CliExitError, RuleFailError, renderRuleFailForAi } from '@webpieces/rules-config';
import { MEMORY_PRESSURE_WARN, MemorySampleDto, ProcessRowDto, ShellTerminationDto } from '@webpieces/tooling-common';
import { CheckoutLayout, MockScheduledTask, ScriptedShellRun, specTempDirs } from '@webpieces/tooling-testkit';

// The PUBLIC client, imported from the package entry point exactly as a consumer does — never a deep import.
import {
    BuildDaemonQueue, QueuedWork, QueuedWorkKind, QueuedWorkRequest, QueuePriority, WORK_KIND_DEPLOY, WORK_KIND_TERRAFORM,
} from '../../index';
import { CapturedOutput, PrGateFeature } from '../../__tests__/feature-harness';
import { MemoryConnection } from '../../__tests__/mock-build-daemon-host';
import { BuildAffected, BuildGateOptions, QUEUE_PLACE_FIFO } from '../workflow/build-affected';
import { BUILD_STAGE } from '../workflow/build-gate-log';
import { WorkTicket } from '../workflow/work-ticket';
import { RepoConfigFixture } from '../workflow/repo-config-testkit';
import { AI_HARNESS_ENV } from '../workflow/ai-harness-env';
import { BuildQueueCommand, BuildQueueOptions } from '../commands/build-queue-command';
import {
    AcquireMessage, BUILDD_SOCKET_FILE, DaemonCodec, DaemonMessage, PrioritizeMessage, RejectMessage, WaitMessage,
} from './build-daemon-protocol';

/**
 * ══ DEPLOYS, SLOTS (#1504), THE DEPLOY ADMIT MARK AND PRIORITY LEVELS (#1508) ═══════════════════════════
 *
 * Feature tests through the shipped container: builds through `BuildAffected`, deploy and terraform work
 * through the PUBLIC `BuildDaemonQueue` (imported from the package entry point), and re-levelling through
 * `wp-build-queue`. Only the edges are mocked — the build command, the clock, memory, the daemon's socket (whose
 * `startDaemon` runs the REAL `wp-buildd` in this process), and the process environment that says whether an AI
 * harness runs the command.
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
    vi.unstubAllEnvs();
});

/** The command runs at a human's plain terminal: no AI harness env var set (this suite itself runs under one). */
function asHuman(): void {
    for (const name of AI_HARNESS_ENV) vi.stubEnv(name, '');
}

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

    constructor(readonly name: string, priority: QueuePriority = QueuePriority.NORMAL) {
        feature.processes.respondToShell(`build-${name}`, (): Promise<ScriptedShellRun> =>
            new Promise<ScriptedShellRun>((resolve: (run: ScriptedShellRun) => void): void => {
                this.finishers.push(resolve);
            }));
        this.done = feature.container.get(BuildAffected)
            .runBuildGate(repo(name), new BuildGateOptions(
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

/** Deploy or terraform work joining through the PUBLIC client, as a consumer's pipeline does. */
class HeldWork {
    work: QueuedWork | null = null;
    error: Error | null = null;
    said = '';
    readonly done: Promise<void>;

    constructor(readonly kind: QueuedWorkKind, readonly name: string, priority: QueuePriority = QueuePriority.NORMAL) {
        this.done = feature.container.get(BuildDaemonQueue)
            .acquire(new QueuedWorkRequest(kind, repo(name), 'none', priority), (text: string): void => {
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

/** `pnpm wp-build-queue`, or with `id` given `pnpm wp-build-queue --priority <id> <level>`. */
async function queueText(id = '', level = ''): Promise<string> {
    let text = '';
    await feature.container.get(BuildQueueCommand).run(new BuildQueueOptions(false, '', id !== '', id, level),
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
    it('at the kill mark the daemon stops a BUILD, even an older one, and never the newer deploy', async () => {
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

        memory(63);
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
        memory(63);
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

describe('builds are never refused; a deploy is admitted only below the deploy admit mark (#1508)', () => {
    it('used memory 44 GB: a deploy is queued and admitted', async () => {
        memory(44);
        const deploy = new HeldWork(WORK_KIND_DEPLOY, 'deploy');
        await deploy.done;
        expect(deploy.error).toBeNull();
        expect(deploy.work?.weight).toBe(2);
        await deploy.end();
    });

    it('used memory 47 GB: a NORMAL deploy is REJECTED at once, naming 47 and 45, and never runs', async () => {
        memory(47);
        const deploy = new HeldWork(WORK_KIND_DEPLOY, 'deploy');
        await deploy.done;
        expect(deploy.work).toBeNull();
        expect(deploy.error).toBeInstanceOf(CliExitError);
        expect(deploy.error?.message).toContain('this deploy was REJECTED — used memory 47.0 GB is at or above the ' +
            '45 GB deploy admit mark');
        expect(deploy.error?.message).toContain('Retry later — the next deploy will carry these changes too');
        expect(deploy.error?.message).toContain('It did NOT run');
        // never-tell-an-ai-to-end-its-turn: it names what to do instead, and never prescribes stopping.
        expect(deploy.error?.message).not.toMatch(/end (your|the) turn|stop working|no further tool calls/i);
        expect(ledger('START')).toEqual([]);
        expect(await section('Waiting')).toEqual(['- (none)']);
    });

    it('used memory 47 GB: a build is never rejected, whatever the line length, and terraform queues', async () => {
        memory(47);
        homeConfig({ maxConcurrentBuilds: 1, maxWaitingBuilds: 1 });
        const builds: HeldBuild[] = [];
        for (const name of ['a', 'b', 'c', 'd']) {
            builds.push(new HeldBuild(name));
            await settle();
        }
        const terraform = new HeldWork(WORK_KIND_TERRAFORM, 'tf');
        await settle();
        expect(builds.map((b: HeldBuild): Error | null => b.error)).toEqual([null, null, null, null]);
        expect(terraform.error).toBeNull();
        expect(await section('Waiting')).toHaveLength(4);
        expect(output.stderr).toContain('"maxWaitingBuilds"');
        expect(output.stderr).toContain('never refuses a build any more (#1508)');
        for (const b of builds) {
            await b.end();
            await settle();
        }
        await terraform.done;
        await terraform.end();
        expect(builds.map((b: HeldBuild): number => b.runs())).toEqual([1, 1, 1, 1]);
    });

    it('the deploy admit mark is configurable', async () => {
        homeConfig({ deployAdmitMarkGb: 50 });
        memory(47);
        const deploy = new HeldWork(WORK_KIND_DEPLOY, 'deploy');
        await deploy.done;
        expect(deploy.error).toBeNull();
        await deploy.end();
        memory(51);
        await tick();
        const late = new HeldWork(WORK_KIND_DEPLOY, 'late');
        await late.done;
        expect(late.error?.message).toContain('used memory 51.0 GB is at or above the 50 GB deploy admit mark');
        expect(await queueText()).toContain('a NORMAL deploy is admitted only below 50 GB (deploy admit)');
    });
});

describe('the waiting line: builds first by default, kindPriority to change it', () => {
    it('with a build and a deploy both waiting and memory open, the build is admitted first', async () => {
        homeConfig({ maxConcurrentBuilds: 1 });
        const a = new HeldBuild('a');
        await settle();
        feature.timer.setNow(1_000);
        const deploy = new HeldWork(WORK_KIND_DEPLOY, 'deploy');
        await settle();
        feature.timer.setNow(2_000);
        const b = new HeldBuild('b');
        await settle();
        const waiting = await section('Waiting');
        expect(waiting[0]).toMatch(/branch=dean\/b .*priority=15, kind=build/);
        expect(waiting[1]).toMatch(/branch=dean\/deploy .*priority=35, kind=deploy/);
        await a.end();
        await settle();
        expect(b.runs()).toBe(1);
        expect(deploy.work).toBeNull();
        await b.end();
        await deploy.done;
        await deploy.end();
    });

    it('kindPriority in ~/.webpieces/config.json puts deploys first instead', async () => {
        homeConfig({ maxConcurrentBuilds: 1, kindPriority: ['deploy', 'build'] });
        const a = new HeldBuild('a');
        await settle();
        const b = new HeldBuild('b');
        await settle();
        const deploy = new HeldWork(WORK_KIND_DEPLOY, 'deploy');
        await settle();
        const waiting = await section('Waiting');
        expect(waiting[0]).toMatch(/branch=dean\/deploy .*priority=15/);
        expect(waiting[1]).toMatch(/branch=dean\/b .*priority=25/);
        await a.end();
        await deploy.done;
        expect(b.runs()).toBe(0);
        await deploy.end();
        await settle();
        await b.end();
    });
});

describe('--priority NORMAL|HIGH|EMERGENCY: a human\'s escalation, for builds and deploys (#1508)', () => {
    it('at 47 GB a HIGH deploy is queued at the FRONT and not rejected; a NORMAL deploy is rejected', async () => {
        asHuman();
        memory(47);
        homeConfig({ maxConcurrentBuilds: 2 });
        const a = new HeldBuild('a');
        await settle();
        const b = new HeldBuild('b');
        await settle();
        const c = new HeldBuild('c');
        await settle();
        const high = new HeldWork(WORK_KIND_DEPLOY, 'high', QueuePriority.HIGH);
        await settle();
        const normal = new HeldWork(WORK_KIND_DEPLOY, 'normal');
        await normal.done;
        expect(high.error).toBeNull();
        expect(normal.error?.message).toContain('this deploy was REJECTED');
        const waiting = await section('Waiting');
        expect(waiting[0]).toMatch(/branch=dean\/high .*\[HIGH\].*priority=0, kind=deploy/);
        expect(waiting[1]).toMatch(/branch=dean\/c /);
        expect(ledger('QUEUED').filter((r: string): boolean => r.includes('\tkind=deploy\tweight=2\tpriority=HIGH\t')))
            .toHaveLength(1);

        await a.end();
        await b.end();
        await high.done;
        expect(high.work).not.toBeNull();
        expect(c.runs()).toBe(0);
        expect(ledger('START').filter((r: string): boolean => r.includes('\tpriority=HIGH\t'))).toHaveLength(1);
        await high.end();
        await settle();
        await c.end();
    });

    it('at 50 GB in REFUSING, an EMERGENCY build is admitted at once while a HIGH build waits — and the alert says so', async () => {
        asHuman();
        homeConfig({ maxConcurrentBuilds: 4, buildMemoryRefuseMarkGb: 48, buildMemoryResumeMarkGb: 40,
            buildMemoryKillMarkGb: 60 });
        memory(30);
        const running = new HeldBuild('running');
        await settle();
        memory(50);
        await tick();
        const high = new HeldBuild('high', QueuePriority.HIGH);
        await settle();
        const urgent = new HeldBuild('urgent', QueuePriority.EMERGENCY);
        await settle();
        expect(high.runs()).toBe(0);
        expect(urgent.runs()).toBe(1);
        const text = await queueText();
        expect(text).toContain('Band: REFUSING');
        expect((await section('Running')).join('\n')).toMatch(/branch=dean\/urgent .*\[EMERGENCY\]/);
        expect((await section('Waiting'))[0]).toMatch(/branch=dean\/high .*\[HIGH\]/);
        expect(ledger('START').filter((r: string): boolean => r.includes('\tpriority=EMERGENCY\t'))).toHaveLength(1);

        expect(feature.daemon.alerts).toHaveLength(1);
        const alert = feature.daemon.alerts[0].message;
        expect(alert).toContain('EMERGENCY build admitted at once: repo-urgent branch=dean/urgent');
        expect(alert).toContain('Escalated by a human, with `--priority EMERGENCY` on its own `build` command');
        expect(alert).toContain('It bypassed: used 50.0 GB ≥ 48 GB refuse mark');

        memory(30);
        await tick();
        expect(high.runs()).toBe(1);
        await urgent.end();
        await high.end();
        await running.end();
    });

    it('past the kill mark the EMERGENCY build is never pre-empted, though it is the NEWEST: the other builds are', async () => {
        asHuman();
        memory(8);
        homeConfig({ maxConcurrentBuilds: 4 });
        feature.machine.setPid(9600);
        feature.memory.setProcesses([new ProcessRowDto(9600, 1, 6 * GB, 60, 'node nx')]);
        feature.timer.setNow(1_000);
        const normal = new HeldBuild('normal');
        await settle();
        feature.timer.setNow(2_000);
        const late = new HeldBuild('late');
        await settle();
        // Newest of the three — the one a NORMAL kill would stop first.
        feature.timer.setNow(3_000);
        const urgent = new HeldBuild('urgent', QueuePriority.EMERGENCY);
        await settle();

        memory(63);
        for (let i = 0; i < 6; i += 1) await tick();
        const preempted = ledger('DONE-FAIL').filter((r: string): boolean => r.includes('reason=preempted'));
        expect(preempted).toHaveLength(2);
        expect(await section('Running')).toHaveLength(1);
        expect((await section('Running'))[0]).toContain('branch=dean/urgent ');
        expect(urgent.runs()).toBe(1);

        memory(8);
        await tick();
        await tick();
        expect(normal.runs() + late.runs()).toBe(4);
        await urgent.end();
        await normal.end();
        await late.end();
    });

    it('--priority HIGH from an agent-run command is REFUSED with the ask-the-human cure, and nothing runs', async () => {
        asHuman();
        vi.stubEnv('CLAUDECODE', '1');
        const build = new HeldBuild('agent', QueuePriority.HIGH);
        await build.done;
        expect(build.error).toBeInstanceOf(RuleFailError);
        const refusal = build.error as RuleFailError;
        expect(refusal.message).toContain('`--priority HIGH` is a HUMAN\'s escalation, and this process runs under an ' +
            'AI agent (CLAUDECODE set), so it was REFUSED and nothing ran or changed.');
        expect(renderRuleFailForAi(refusal)).toContain('Ask the human whether this work warrants HIGH. If it does, ' +
            'they run `pnpm wp-build gh 1508 --priority HIGH` themselves');
        expect(renderRuleFailForAi(refusal)).not.toMatch(/end (your|the) turn|stop working|no further tool calls/i);
        expect(build.runs()).toBe(0);
        expect(feature.daemon.startedVersions).toEqual([]);
        expect(ledger('START')).toEqual([]);

        const deploy = new HeldWork(WORK_KIND_DEPLOY, 'deploy', QueuePriority.EMERGENCY);
        await deploy.done;
        expect(deploy.error).toBeInstanceOf(RuleFailError);
        expect(deploy.error?.message).toContain('`--priority EMERGENCY` is a HUMAN\'s escalation');

        // NORMAL is never refused, whoever asks; re-levelling a waiting entry to HIGH is.
        homeConfig({ maxConcurrentBuilds: 1 });
        const plain = new HeldBuild('plain');
        await settle();
        const next = new HeldBuild('next');
        await settle();
        expect(plain.runs()).toBe(1);
        await expect(queueText(await idOf('next'), 'HIGH')).rejects.toThrow(/is a HUMAN's escalation/);
        await plain.end();
        await settle();
        await next.end();
    });

    it('wp-build-queue --priority <id> EMERGENCY admits that waiting entry on the next decision', async () => {
        homeConfig({ maxConcurrentBuilds: 1 });
        const a = new HeldBuild('a');
        await settle();
        const b = new HeldBuild('b');
        await settle();
        const c = new HeldBuild('c');
        await settle();
        expect(c.runs()).toBe(0);

        asHuman();
        const id = await idOf('c');
        const text = await queueText(id.slice(0, 8), 'emergency');
        expect(text).toContain(`Set ${id} to EMERGENCY. Nothing running was stopped.`);
        expect(c.runs()).toBe(1);
        expect(a.runs()).toBe(1);
        expect(b.runs()).toBe(0);
        expect(feature.daemon.alerts[0].message).toContain('Escalated by a human, with `pnpm wp-build-queue --priority ' +
            `${id.slice(0, 8)} EMERGENCY\``);
        expect(feature.daemon.alerts[0].message).toContain('It bypassed: all 1 build slots are busy');

        const idB = await idOf('b');
        expect(await queueText(idB, 'HIGH')).toContain(`Set ${idB} to HIGH.`);
        expect((await section('Waiting'))[0]).toMatch(/branch=dean\/b .*\[HIGH\].*priority=0 \(set by hand\)/);

        await expect(queueText(await idOf('a'), 'HIGH')).rejects.toThrow(/is already running — a priority level only orders/);
        await expect(queueText('nope', 'HIGH')).rejects.toThrow(/no build or deploy with id nope is in line/);
        await expect(queueText(idB, '')).rejects.toBeInstanceOf(RuleFailError);
        await expect(queueText(idB, '3')).rejects.toThrow(/takes `<id> <LEVEL>`/);

        await c.end();
        await a.end();
        await settle();
        await b.end();
    });
});

describe('the contract additions (#1504, #1508): additive, and an older client is never refused', () => {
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

    // eslint-disable-next-line @typescript-eslint/max-params
    function acquire(id: string, kind: string, rejectable: boolean, priority = ''): AcquireMessage {
        return new AcquireMessage(id, '/repos/r', '', 4242, 'build', 'primary', `dean/${id}`, false, 1, false, 0, 0,
            kind, 0, rejectable, priority);
    }

    it('reject{id,reason} answers only a REJECTABLE NORMAL deploy at the mark; a build, an older client and HIGH wait', async () => {
        memory(47);
        homeConfig({ maxConcurrentBuilds: 1 });
        const a = new HeldBuild('a');
        await settle();
        expect(await exchange(await rawClient(), acquire('b1', 'build', true)))
            .toEqual([new WaitMessage('b1', 1, 1, 'all 1 build slots are busy')]);
        const old = await exchange(await rawClient(), acquire('d-old', 'deploy', false));
        expect(old).toHaveLength(1);
        expect(old[0]).toBeInstanceOf(WaitMessage);
        const high = await exchange(await rawClient(), acquire('d-high', 'deploy', true, 'HIGH'));
        expect(high[0]).toBeInstanceOf(WaitMessage);
        expect((high[0] as WaitMessage).position).toBe(1);
        const fresh = await exchange(await rawClient(), acquire('d-new', 'deploy', true));
        expect(fresh).toHaveLength(1);
        expect(fresh[0]).toBeInstanceOf(RejectMessage);
        expect((fresh[0] as RejectMessage).reason).toContain('used memory 47.0 GB is at or above the 45 GB deploy admit mark');
        await a.end();
    });

    it('prioritize{id,level} answers the full id and the level now in effect; a #1504 numeric one gets an error', async () => {
        homeConfig({ maxConcurrentBuilds: 1 });
        const a = new HeldBuild('a');
        await settle();
        await exchange(await rawClient(), acquire('waiting-1', 'deploy', false));
        expect(await exchange(await rawClient(), new PrioritizeMessage('waiting', 'HIGH', '')))
            .toEqual([new PrioritizeMessage('waiting-1', 'HIGH', '')]);
        const numeric = new DaemonCodec().decode('{"type":"prioritize","id":"waiting","priority":3,"first":true,"error":""}');
        expect(numeric).toBeInstanceOf(PrioritizeMessage);
        const old = await exchange(await rawClient(), numeric as PrioritizeMessage);
        expect((old[0] as PrioritizeMessage).error).toContain('no priority level was given');
        await a.end();
    });

    it('the new fields and messages decode, and an older acquire reads as a weight-1, never-refused NORMAL build', () => {
        const codec = new DaemonCodec();
        for (const m of [new RejectMessage('r', 'why'), new PrioritizeMessage('p', 'EMERGENCY', 'err')]) {
            expect(codec.decode(codec.encode(m).trimEnd())).toEqual(m);
        }
        expect(codec.decode('{"type":"acquire","id":"y","kind":"deploy","weight":2,"rejectable":true,"priority":"HIGH"}'))
            .toEqual(new AcquireMessage('y', '', '', 0, '', '', '', false, 0, false, 0, 0, 'deploy', 2, true, 'HIGH'));
        expect(codec.decode('{"type":"acquire","id":"z"}'))
            .toEqual(new AcquireMessage('z', '', '', 0, '', '', '', false, 0, false, 0, 0, '', 0, false, ''));
    });
});
