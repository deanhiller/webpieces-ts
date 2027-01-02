import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { BuildsLog, BuildTermination, CliExitError, REASON_SUCCESS, WorkSize } from '@webpieces/rules-config';
import { MEMORY_PRESSURE_WARN, MemorySampleDto, ProcessRowDto, ShellTerminationDto } from '@webpieces/tooling-common';
import { CheckoutLayout, MockScheduledTask, ScriptedShellRun, specTempDirs } from '@webpieces/tooling-testkit';

import { CapturedOutput, PrGateFeature } from '../../__tests__/feature-harness';
import { MemoryConnection } from '../../__tests__/mock-build-daemon-host';
import { BuildAffected, BuildGateOptions, QUEUE_PLACE_FIFO, QUEUE_PLACE_HOTFIX_FIRST, QueuePlace } from '../workflow/build-affected';
import { BUILD_STAGE } from '../workflow/build-gate-log';
import { WorkTicket } from '../workflow/work-ticket';
import { RepoConfigFixture } from '../workflow/repo-config-testkit';
import { BuildQueueCommand, BuildQueueOptions } from '../commands/build-queue-command';
import {
    AcquireMessage, AdmitMessage, BUILDD_PROTOCOL, BUILDD_SOCKET_FILE, DaemonCodec, DaemonMessage, HelloMessage,
    PreemptMessage, ReleaseMessage, StatusMessage, TakeoverMessage, UpgradeAdvice, WaitMessage,
    QueuePriority,
} from './build-daemon-protocol';

/**
 * ══ THE BUILD DAEMON (#1495) ═════════════════════════════════════════════════════════════════════════
 *
 * Feature tests through the ONE build runner (`BuildAffected`) and `wp-build-queue`, resolved from the
 * shipped container. The edges are mocked: the build command (a build the TEST holds open), the clock (the
 * daemon's 10 s tick is a scheduled task the test runs), the machine's memory and process table, and the
 * daemon's socket — an in-memory pair whose `startDaemon` runs the REAL `wp-buildd` in this process.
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

/** One build the test controls: each run of its command stays open until `end()`. */
class HeldBuild {
    readonly done: Promise<void>;
    error: Error | null = null;
    private finishers: ((run: ScriptedShellRun) => void)[] = [];

    constructor(readonly name: string, readonly dir: string, place: QueuePlace = QUEUE_PLACE_FIFO) {
        feature.processes.respondToShell(`build-${name}`, (): Promise<ScriptedShellRun> =>
            new Promise<ScriptedShellRun>((resolve: (run: ScriptedShellRun) => void): void => {
                this.finishers.push(resolve);
            }));
        this.done = feature.container.get(BuildAffected)
            .runBuildGate(dir, new BuildGateOptions(
                '🛠️  Build gate', 'pnpm wp-build gh 1495', 'Build failed.', BUILD_STAGE, place, new WorkTicket('gh', '1495'), QueuePriority.NORMAL))
            .catch((err: Error): void => {
                this.error = err;
            });
    }

    async end(): Promise<void> {
        const finish = this.finishers.pop();
        finish?.(new ScriptedShellRun(`${this.name} built\n`, new ShellTerminationDto(0, null, null)));
        await this.done;
    }

    /** How many times its command has been started. */
    runs(): number {
        return feature.processes.shellCalls.filter((c): boolean => c.args[0] === `build-${this.name}`).length;
    }
}

function home(...parts: string[]): string {
    return path.join(feature.machine.homeDir(), '.webpieces', ...parts);
}

// webpieces-disable no-any-unknown -- the user's config file is arbitrary JSON by definition
function homeConfig(config: Record<string, unknown>): void {
    fs.mkdirSync(home(), { recursive: true });
    fs.writeFileSync(home('config.json'), JSON.stringify(config));
}

function configure(dir: string, name: string): void {
    const fixture = new RepoConfigFixture();
    const config = fixture.load();
    // webpieces-disable no-any-unknown -- narrowing one nested section
    const commands = config['commands'] as Record<string, Record<string, unknown>>;
    commands['pr-gate']['buildCommand'] = `build-${name}`;
    fixture.writeTo(dir, config);
    feature.git.respond(['-C', dir, 'rev-parse', '--short', 'HEAD'], feature.git.ok('abc1234\n'));
}

function repo(name: string, base = `repo-${name}`): string {
    const dir = path.join(specTempDirs.makeReal('wp-buildd-'), base);
    new CheckoutLayout().primary(dir, `dean/${name}`);
    configure(dir, name);
    return dir;
}

function build(name: string, dir: string = repo(name), place: QueuePlace = QUEUE_PLACE_FIFO): HeldBuild {
    return new HeldBuild(name, dir, place);
}

async function settle(): Promise<void> {
    for (let i = 0; i < 50; i += 1) await new Promise<void>((resolve: () => void): void => void setImmediate(resolve));
}

/** Run every pending task with this description (the daemon tick, a client's reconnect retry), then settle. */
async function runTasks(description: string): Promise<void> {
    const tasks = feature.timer.getScheduledTasks()
        .filter((t: MockScheduledTask): boolean => t.task.description === description);
    for (const task of tasks) task.run();
    await settle();
}

async function tick(): Promise<void> {
    await runTasks('buildd tick');
}

/** The machine reads `usedGb` of `totalGb` used (used = total − available, as the probe reports it). */
function memory(usedGb: number, totalGb = 64): void {
    feature.memory.set(new MemorySampleDto(totalGb * GB, (totalGb - usedGb) * GB, 0, 0, MEMORY_PRESSURE_WARN, null, null, null));
}

async function queueText(): Promise<string> {
    let text = '';
    await feature.container.get(BuildQueueCommand).run(new BuildQueueOptions(false, '', false, '', ''), (chunk: string): void => {
        text += chunk;
    });
    return text;
}

function ledger(kind: string): string[] {
    const file = home('builds.log');
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').split('\n').filter((l: string): boolean => l.startsWith(`${kind}\t`));
}

/** A raw client on the daemon's socket — what an OTHER release's client looks like on the wire. */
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

/** Start a daemon by running one quick build through it. */
async function daemonRunning(): Promise<void> {
    const warm = build('warm');
    await settle();
    await warm.end();
}

describe('the contract: one feature test per message', () => {
    it('hello — answers its protocol and version, and offers upgrade{latest} only to an OLDER client', async () => {
        feature.version.version = '0.4.1030';
        await daemonRunning();
        const older = await exchange(await rawClient(), new HelloMessage(BUILDD_PROTOCOL, '0.4.1024', null));
        expect(older).toEqual([new HelloMessage(BUILDD_PROTOCOL, '0.4.1030', new UpgradeAdvice('0.4.1030'))]);
        const same = await exchange(await rawClient(), new HelloMessage(BUILDD_PROTOCOL, '0.4.1030', null));
        expect(same).toEqual([new HelloMessage(BUILDD_PROTOCOL, '0.4.1030', null)]);
    });

    it('acquire → admit when there is room', async () => {
        await daemonRunning();
        const replies = await exchange(await rawClient(), new AcquireMessage(
            'raw-1', '/repos/r', '', 4242, 'build', 'primary', 'dean/x', false, 1, false, 0, 0, '', 0, false, '', ''));
        expect(replies).toEqual([new AdmitMessage('raw-1')]);
    });

    it('acquire → wait{position,length,reason} when every slot is busy, then admit on release', async () => {
        homeConfig({ maxConcurrentBuilds: 1 });
        const a = build('a');
        await settle();
        const client = await rawClient();
        const replies = await exchange(client, new AcquireMessage(
            'raw-2', '/repos/r', 'gh 1495', 4242, 'build', 'primary', 'dean/x', false, 1, false, 0, 0, '', 0, false, '', ''));
        expect(replies).toEqual([new WaitMessage('raw-2', 1, 1, 'all 1 build slots are busy')]);
        await a.end();
        await settle();
        expect(client.sentLines).toHaveLength(1);
        expect(a.error).toBeNull();
    });

    it('release → answers the peak process-tree memory it observed, which lands as peakMb= on DONE', async () => {
        feature.machine.setPid(9100);
        feature.memory.setProcesses([new ProcessRowDto(9100, 1, 200, 60, 'node wp-build'),
            new ProcessRowDto(9101, 9100, 3000, 50, 'node nx')]);
        const a = build('a');
        await settle();
        await tick();
        await a.end();
        const done = ledger('DONE-SUCCESS');
        expect(done).toHaveLength(1);
        expect(done[0]).toContain('peakMb=3200');
    });

    it('preempt — the newest build at the kill mark is stopped, requeued FIRST, and re-run', async () => {
        memory(8);
        feature.machine.setPid(9200);
        feature.memory.setProcesses([new ProcessRowDto(9200, 1, 6 * GB, 60, 'node nx')]);
        feature.timer.setNow(1_000);
        const a = build('a');
        await settle();
        feature.timer.setNow(2_000);
        const b = build('b');
        await settle();
        expect([a.runs(), b.runs()]).toEqual([1, 1]);

        memory(63);
        await tick();
        expect(output.stdout).toContain('this build was PRE-EMPTED');
        expect(ledger('DONE-FAIL').filter((r: string): boolean => r.includes('reason=preempted'))).toHaveLength(1);
        expect(await queueText()).toMatch(/## Waiting\n1\. .*branch=dean\/b.*pre-empted 1x/);

        memory(30);
        await tick();
        expect(b.runs()).toBe(2);
        await b.end();
        await a.end();
        expect([a.error, b.error]).toEqual([null, null]);
        expect(ledger('DONE-SUCCESS')).toHaveLength(2);
    });

    it('preempt — never the only running build: it holds, and the desktop alert says why', async () => {
        memory(8);
        homeConfig({ maxConcurrentBuilds: 4 });
        const a = build('a');
        await settle();
        // The daemon reads memory once per tick (ONE sampler) — this tick is what sees the climb.
        memory(63);
        await tick();
        const b = build('b');
        await settle();
        await tick();
        expect(a.runs()).toBe(1);
        expect(b.runs()).toBe(0);
        expect(feature.daemon.alerts).toHaveLength(1);
        expect(feature.daemon.alerts[0].message).toContain('the only build running is never pre-empted');
        expect(feature.daemon.alerts[0].message).toContain('You hit 56 GB of memory, so new builds are waiting.');
        memory(8);
        await tick();
        expect(b.runs()).toBe(1);
        await b.end();
        await a.end();
    });

    it('status — wp-build-queue shows the daemon\'s view: band, memory, running and waiting', async () => {
        memory(20);
        homeConfig({ maxConcurrentBuilds: 1 });
        const a = build('a');
        await settle();
        const b = build('b');
        await settle();
        const text = await queueText();
        expect(text).toContain('Band: OPEN');
        expect(text).toContain('used 20.0 GB of 64.0 GB');
        expect(text).toMatch(/## Running\n- .*branch=dean\/a/);
        expect(text).toMatch(/## Waiting\n1\. .*branch=dean\/b/);
        expect(text).toContain('Why the next build is not admitted: all 1 build slots are busy.');
        expect(fs.readFileSync(home('build-queue.status.md'), 'utf8')).toContain('## Waiting');
        await a.end();
        await settle();
        await b.end();
    });

    it('takeover — a newer daemon is accepted; an equal or older one is refused', async () => {
        feature.version.version = '0.4.1030';
        await daemonRunning();
        expect(await exchange(await rawClient(), new TakeoverMessage('0.4.1029', false)))
            .toEqual([new TakeoverMessage('0.4.1030', false)]);
        expect(feature.daemon.stops).toEqual([]);
        expect(await exchange(await rawClient(), new TakeoverMessage('0.4.1031', false)))
            .toEqual([new TakeoverMessage('0.4.1030', true)]);
        expect(feature.daemon.stops).toEqual(['taken over by wp-buildd 0.4.1031']);
    });

    it('additive only — an unknown message type, unknown fields and a broken line are ignored', async () => {
        const codec = new DaemonCodec();
        expect(codec.decode('{"type":"teleport","id":"x"}')).toBeNull();
        expect(codec.decode('not json')).toBeNull();
        expect(codec.decode('{"type":"admit","id":"x","futureField":{"deep":true}}')).toEqual(new AdmitMessage('x'));
        // A field a FUTURE release adds to acquire, and one an older release never sent, both decode.
        const acquire = codec.decode('{"type":"acquire","id":"y","repo":"/r","pid":1,"stage":"build","priority":9}');
        expect(acquire).toEqual(new AcquireMessage('y', '/r', '', 1, 'build', '', '', false, 0, false, 0, 0, '', 0, false, '', ''));
        for (const m of [new ReleaseMessage('z', 12), new StatusMessage('text'), new PreemptMessage('p', 'why'),
            new WaitMessage('w', 2, 3, 'hold')]) {
            expect(codec.decode(codec.encode(m).trimEnd())).toEqual(m);
        }
    });
});

describe('the waiting line: hotfix → priorityRepos → everyone else', () => {
    it('orders by lane, FIFO within each, and shows [HOTFIX] and [PRIORITY]', async () => {
        homeConfig({ maxConcurrentBuilds: 1, priorityRepos: ['monorepo-nx1'] });
        const running = build('running');
        await settle();
        feature.timer.setNow(1_000);
        const plain = build('plain');
        await settle();
        feature.timer.setNow(2_000);
        const priority = build('prio', repo('prio', 'monorepo-nx1'));
        await settle();
        feature.timer.setNow(3_000);
        const hotfix = build('hot', repo('hot'), QUEUE_PLACE_HOTFIX_FIRST);
        await settle();

        const waiting = (await queueText()).split('## Waiting\n')[1].split('\n').filter((l: string): boolean => /^\d\./.test(l));
        expect(waiting[0]).toMatch(/branch=dean\/hot .*\[HOTFIX\]/);
        expect(waiting[1]).toMatch(/branch=dean\/prio .*\[PRIORITY\]/);
        expect(waiting[2]).toMatch(/branch=dean\/plain/);

        await running.end();
        await settle();
        expect([hotfix.runs(), priority.runs(), plain.runs()]).toEqual([1, 0, 0]);
        await hotfix.end();
        await settle();
        expect(priority.runs()).toBe(1);
        await priority.end();
        await settle();
        await plain.end();
    });

    it('a worktree of a priority repo is priority too — the lane is matched on the MAIN repo root', async () => {
        homeConfig({ maxConcurrentBuilds: 1, priorityRepos: ['monorepo-nx1'] });
        const running = build('running');
        await settle();
        const root = specTempDirs.makeReal('wp-buildd-wt-');
        const primary = path.join(root, 'monorepo-nx1');
        const worktree = path.join(primary, '.claude', 'worktrees', 'agent-7');
        new CheckoutLayout().primaryWithWorktree(primary, worktree, 'dean/wt');
        configure(worktree, 'wt');
        const wt = build('wt', worktree);
        await settle();
        expect(await queueText()).toMatch(/1\. .*\[tree=agent-7\].*\[PRIORITY\]/);
        await running.end();
        await settle();
        await wt.end();
    });

    it('priority never bypasses the memory marks', async () => {
        homeConfig({ maxConcurrentBuilds: 4, priorityRepos: ['monorepo-nx1'] });
        memory(8);
        const running = build('running');
        await settle();
        memory(57);
        await tick();
        const priority = build('prio', repo('prio', 'monorepo-nx1'));
        await settle();
        await tick();
        expect(priority.runs()).toBe(0);
        expect(await queueText()).toContain('not admitting until it cools to 45 GB');
        memory(8);
        await tick();
        expect(priority.runs()).toBe(1);
        await priority.end();
        await running.end();
    });
});

describe('one daemon, newest version wins, upgrades never fail a build', () => {
    it('a newer client takes an older daemon over; the build already running keeps going', async () => {
        feature.version.version = '0.4.1024';
        const old = build('old');
        await settle();
        expect(feature.daemon.startedVersions).toEqual(['0.4.1024']);

        feature.version.version = '0.4.1030';
        const fresh = build('fresh');
        await settle();
        // Both clients reach the new daemon through the client's own retry (the old one is gone, the new one binding).
        for (let i = 0; i < 5 && fresh.runs() === 0; i += 1) await runTasks('buildd connect retry');
        expect(feature.daemon.startedVersions).toEqual(['0.4.1024', '0.4.1030']);
        expect(feature.daemon.stops).toEqual(['taken over by wp-buildd 0.4.1030']);
        expect(output.stdout).toContain('takes it over');
        expect(fresh.runs()).toBe(1);
        expect(old.runs()).toBe(1);
        expect(await queueText()).toContain('wp-buildd 0.4.1030');
        await fresh.end();
        await old.end();
        expect([old.error, fresh.error]).toEqual([null, null]);
    });

    it('an OLDER client in the primary clone is served, and told the real upgrade step once', async () => {
        feature.daemon.nextDaemonVersion = '0.4.1030';
        feature.version.version = '0.4.1024';
        const dir = repo('a');
        const a = build('a', dir);
        await settle();
        await a.end();
        expect(a.error).toBeNull();
        expect(output.stdout).toContain(`in this primary clone (${dir}) set the @webpieces/webpieces-tooling catalog ` +
            'pin in pnpm-workspace.yaml to 0.4.1030, then run pnpm install. This build continues.');
        expect(output.stdout.split('webpieces 0.4.1030 is available').length - 1).toBe(1);
    });

    it('an OLDER client in a linked worktree says to tell the MAIN agent, and never to upgrade here', async () => {
        feature.daemon.nextDaemonVersion = '0.4.1030';
        feature.version.version = '0.4.1024';
        const root = specTempDirs.makeReal('wp-buildd-wt-');
        const primary = path.join(root, 'monorepo');
        const worktree = path.join(primary, '.claude', 'worktrees', 'agent-3');
        new CheckoutLayout().primaryWithWorktree(primary, worktree, 'dean/wt');
        configure(worktree, 'wt');
        const w = build('wt', worktree);
        await settle();
        await w.end();
        expect(w.error).toBeNull();
        expect(output.stdout).toContain(`Tell the MAIN agent: webpieces 0.4.1030 is available; upgrade it in ${primary}. ` +
            'Do not upgrade from this worktree');
        expect(output.stdout).not.toContain('pnpm-workspace.yaml');
    });

    it('if no daemon can be started the build FAILS and nothing runs', async () => {
        feature.daemon.launchFailure = 'spawn EACCES';
        const a = build('a');
        await settle();
        await a.done;
        expect(a.error).toBeInstanceOf(CliExitError);
        expect(a.error?.message).toContain('This build did NOT run');
        expect(a.runs()).toBe(0);
        expect(output.stdout).toContain('could not launch wp-buildd: spawn EACCES');
    });

    it('wp-build-queue never starts a daemon', async () => {
        expect(await queueText()).toContain('No build daemon (wp-buildd) is running');
        expect(feature.daemon.startedVersions).toEqual([]);
    });

    it('one MEM row per tick while builds run, with each build\'s memory', async () => {
        memory(10);
        feature.machine.setPid(9300);
        feature.memory.setProcesses([new ProcessRowDto(9300, 1, 2 * GB, 60, 'node nx')]);
        const a = build('a');
        await settle();
        await tick();
        await tick();
        const rows = ledger('MEM');
        expect(rows).toHaveLength(2);
        expect(rows[0]).toContain('band=OPEN');
        expect(rows[0]).toMatch(/builds=[0-9a-f]{8}:2048/);
        await a.end();
    });

    it('(#1527) every MEM row and the status file carry the swap-out/in rate and the compressor size', async () => {
        feature.memory.set(new MemorySampleDto(64 * GB, 54 * GB, 29_900, 30_720, MEMORY_PRESSURE_WARN, null, null, null));
        const a = build('a');
        await settle();
        await tick();
        // The probe's first reading has no rate yet: UNKNOWN, never 0.
        expect(ledger('MEM')[0]).toContain('swapUsedMb=29900\tswapOutMbps=unknown\tswapInMbps=unknown\tcompressorMb=unknown\t');
        expect(fs.readFileSync(home('build-queue.status.md'), 'utf8'))
            .toContain('swap 29.2 GB, swapping out unknown, in unknown, compressed unknown, pressure WARN.');

        feature.memory.set(new MemorySampleDto(64 * GB, 54 * GB, 29_900, 30_720, MEMORY_PRESSURE_WARN, 35, 4.5, 15_155));
        await tick();
        const rows = ledger('MEM');
        expect(rows[1]).toContain('swapUsedMb=29900\tswapOutMbps=35\tswapInMbps=4.5\tcompressorMb=15155\t');
        // Measure and log only: the band is still decided by used memory alone.
        expect(rows.map((r: string): string => /band=(\w+)/.exec(r)?.[1] ?? '')).toEqual(['OPEN', 'OPEN']);
        expect(fs.readFileSync(home('build-queue.status.md'), 'utf8'))
            .toContain('Memory: used 10.0 GB of 64.0 GB (54.0 GB reclaimable), swap 29.2 GB, swapping out 35 MB/s, ' +
                'in 4.5 MB/s, compressed 14.8 GB, pressure WARN.');
        await a.end();
    });
});

describe('the daemon re-reads ~/.webpieces/config.json live, but prints each notice about it once (#1507)', () => {
    function notices(key: string): number {
        return output.stderr.split(`"${key}" is not a key this @webpieces release understands`).length - 1;
    }

    it('an ended experimental.* key is reported once over many admissions; a newly added bad key still is', async () => {
        homeConfig({ experimental: { turnOffAllReviewers: true } });
        for (const name of ['a', 'b', 'c', 'd']) {
            const next = build(name);
            await settle();
            await tick();
            await next.end();
        }
        expect(ledger('DONE-SUCCESS')).toHaveLength(4);
        expect(notices('experimental.turnOffAllReviewers')).toBe(1);
        expect(output.stderr).toContain('That experiment ENDED');

        homeConfig({ experimental: { turnOffAllReviewers: true }, maxConcurentBuilds: 3 });
        const e = build('e');
        await settle();
        await tick();
        await e.end();
        expect(notices('maxConcurentBuilds')).toBe(1);
        expect(notices('experimental.turnOffAllReviewers')).toBe(1);
    });

    it('the config is still read live: a limit changed mid-run takes effect without a restart', async () => {
        homeConfig({ experimental: { turnOffAllReviewers: true }, maxConcurrentBuilds: 1 });
        const a = build('a');
        await settle();
        const b = build('b');
        await settle();
        expect(b.runs()).toBe(0);
        homeConfig({ experimental: { turnOffAllReviewers: true }, maxConcurrentBuilds: 2 });
        await tick();
        expect(b.runs()).toBe(1);
        await a.end();
        await b.end();
        expect(notices('experimental.turnOffAllReviewers')).toBe(1);
    });
});

describe('a client gone mid-build: the daemon writes its DONE row (#1506)', () => {
    /** The client end of `name`'s build lease — the connection that announced its branch. */
    function clientOf(name: string): MemoryConnection {
        const end = feature.daemon.clientEnds.find((c: MemoryConnection): boolean => !c.isClosed() &&
            c.sentLines.some((l: string): boolean => l.includes('"type":"acquire"') && l.includes(`"branch":"dean/${name}"`)));
        if (end === undefined) throw new Error(`no open lease connection for ${name}`);
        return end;
    }

    function field(row: string, name: string): string {
        return row.split('\t').find((part: string): boolean => part.startsWith(`${name}=`))?.slice(name.length + 1) ?? '';
    }

    it('a client killed mid-build gets exactly ONE DONE-FAIL reason=client-gone, timed from admission, with the sampler\'s peak', async () => {
        feature.machine.setPid(9400);
        feature.memory.setProcesses([new ProcessRowDto(9400, 1, 1500, 60, 'node nx')]);
        feature.timer.setNow(5_000);
        const a = build('a');
        await settle();
        await tick();
        feature.timer.setNow(65_000);

        // The process group is SIGKILLed: its socket closes, and nothing in it writes a DONE row.
        clientOf('a').close();
        await settle();

        const starts = ledger('START');
        const failed = ledger('DONE-FAIL');
        expect(starts).toHaveLength(1);
        expect(failed).toHaveLength(1);
        expect(field(failed[0], 'id')).toBe(field(starts[0], 'id'));
        expect(field(failed[0], 'reason')).toBe('client-gone');
        // (#1508) No process exited, so the row carries no `exit=` — only its reason.
        expect(failed[0]).not.toContain('exit=');
        expect(field(failed[0], 'by')).toBe(field(starts[0], 'by'));
        expect(field(failed[0], 'took')).toBe('60000');
        expect(field(failed[0], 'total')).toBe('60000');
        expect(field(failed[0], 'peakMb')).toBe('1500');
        expect(fs.readFileSync(home('logs', 'buildd.log'), 'utf8')).toContain('reason=client-gone');

        // A client that outlived the close and ends normally does not pair its START a second time.
        const ending = a.end();
        await settle();
        await runTasks('buildd reply deadline');
        await ending;
        expect(ledger('DONE-FAIL')).toHaveLength(1);
        expect(ledger('DONE-SUCCESS')).toEqual([]);
    });

    it('a client that wrote its own DONE and THEN disconnected gets no second row', async () => {
        await daemonRunning();
        feature.machine.setPid(9500);
        const dir = repo('raw');
        const buildsLog = feature.container.get(BuildsLog);
        const ticket = buildsLog.reserve('review', dir, 'gh-1506', new WorkSize('build', 1, 'NORMAL', ''));
        const client = await rawClient();
        const replies = await exchange(client, new AcquireMessage(
            ticket.id, ticket.repo, 'gh 1506', 9500, 'review', 'primary', 'dean/raw', false, 1, false, 0, 0, 'build', 1, true, '', ''));
        expect(replies).toEqual([new AdmitMessage(ticket.id)]);
        buildsLog.startAfterWait(ticket, dir, 0);
        buildsLog.finish(ticket, new BuildTermination(0, null, REASON_SUCCESS));

        client.close();
        await settle();

        expect(ledger('DONE-SUCCESS').filter((r: string): boolean => r.includes(ticket.id))).toHaveLength(1);
        expect(ledger('DONE-FAIL')).toEqual([]);
    });

    it('after a pre-emption it closes the RE-RUN\'s START (a new id), never a sibling build of the same pid', async () => {
        memory(8);
        feature.machine.setPid(9200);
        feature.memory.setProcesses([new ProcessRowDto(9200, 1, 6 * GB, 60, 'node nx')]);
        feature.timer.setNow(1_000);
        const a = build('a');
        await settle();
        feature.timer.setNow(2_000);
        const b = build('b');
        await settle();
        memory(63);
        await tick();
        memory(30);
        await tick();
        expect(b.runs()).toBe(2);

        clientOf('b').close();
        await settle();

        const bStarts = ledger('START').filter((r: string): boolean => r.includes('branch=dean/b'));
        const gone = ledger('DONE-FAIL').filter((r: string): boolean => r.includes('reason=client-gone'));
        expect(bStarts).toHaveLength(2);
        expect(gone).toHaveLength(1);
        expect(field(gone[0], 'id')).toBe(field(bStarts[1], 'id'));
        await a.end();
        expect(ledger('DONE-SUCCESS')).toHaveLength(1);
        expect(ledger('DONE-FAIL').filter((r: string): boolean => r.includes('reason=client-gone'))).toHaveLength(1);
    });

    it('a daemon that stops (a takeover) writes nothing for the builds whose connections it closes itself', async () => {
        feature.version.version = '0.4.1030';
        const a = build('a');
        await settle();
        expect(await exchange(await rawClient(), new TakeoverMessage('0.4.1031', false)))
            .toEqual([new TakeoverMessage('0.4.1030', true)]);
        await settle();
        expect(feature.daemon.stops).toEqual(['taken over by wp-buildd 0.4.1031']);
        expect(a.runs()).toBe(1);
        expect(ledger('DONE-FAIL')).toEqual([]);
    });
});

describe('three memory marks: refuse, resume (hysteresis) and kill (#1511)', () => {
    function field(row: string, name: string): string {
        return row.split('\t').find((part: string): boolean => part.startsWith(`${name}=`))?.slice(name.length + 1) ?? '';
    }

    it('admits from cold at 50 GB; at 56 GB the next build waits; at 50 GB it still waits; at 44 GB it starts', async () => {
        homeConfig({ maxConcurrentBuilds: 4 });
        memory(50);
        const a = build('a');
        await settle();
        expect(a.runs()).toBe(1);

        memory(57);
        await tick();
        const b = build('b');
        await settle();
        expect(b.runs()).toBe(0);
        const refusing = await queueText();
        expect(refusing).toContain('Band: REFUSING — used 57.0 GB ≥ 56 GB refuse mark — not admitting until it cools to 45 GB.');
        expect(refusing).toContain('Why the next build is not admitted: used 57.0 GB ≥ 56 GB refuse mark — not admitting ' +
            'until it cools to 45 GB.');
        expect(refusing).toContain('Marks: at 56 GB new builds wait (refuse); after that, admission resumes once memory ' +
            'cools to 45 GB (resume); at 62 GB the newest build is stopped to avoid swapping (kill); a NORMAL deploy is admitted only below 45 GB (deploy admit).');

        memory(50);
        await tick();
        expect(b.runs()).toBe(0);
        const cooling = await queueText();
        expect(cooling).toContain('Band: COOLING — cooling: 50.0 GB, admitting again at 45 GB.');
        expect(cooling).toContain('Why the next build is not admitted: cooling: 50.0 GB, admitting again at 45 GB.');
        expect(cooling).not.toContain('HOLD');
        expect(fs.readFileSync(home('build-queue.status.md'), 'utf8')).toContain('cooling: 50.0 GB, admitting again at 45 GB');

        memory(44);
        await tick();
        expect(b.runs()).toBe(1);

        const rows = ledger('MEM');
        expect(rows.map((r: string): string => field(r, 'band'))).toEqual(['REFUSING', 'COOLING', 'OPEN']);
        expect([field(rows[0], 'refuseMb'), field(rows[0], 'resumeMb'), field(rows[0], 'killMb')])
            .toEqual(['57344', '46080', '63488']);
        expect(rows[0]).not.toContain('highMb=');
        // Waiting below the kill mark is no reason to interrupt a person.
        expect(feature.daemon.alerts).toEqual([]);
        await a.end();
        await b.end();
    });

    it('at the kill mark with 2 running: the newest is stopped and requeued first, and ONE alert states the marks', async () => {
        memory(8);
        homeConfig({ maxConcurrentBuilds: 4 });
        feature.machine.setPid(9200);
        feature.memory.setProcesses([new ProcessRowDto(9200, 1, 6 * GB, 60, 'node nx')]);
        feature.timer.setNow(1_000);
        const a = build('a');
        await settle();
        feature.timer.setNow(2_000);
        const b = build('b');
        await settle();

        memory(62);
        await tick();
        expect(output.stdout).toContain('this build was PRE-EMPTED');
        expect(await queueText()).toMatch(/## Waiting\n1\. .*branch=dean\/b.*pre-empted 1x/);
        expect(feature.daemon.alerts).toHaveLength(1);
        const message = feature.daemon.alerts[0].message;
        expect(message.startsWith('You hit 56 GB of memory, so new builds are waiting. We start admitting again once ' +
            'memory cools down to 45 GB. If memory reaches 62 GB we will stop builds to avoid swapping.\n\n' +
            'Memory reached 62.0 GB, past the 62 GB kill mark, so we are stopping builds: stopped the newest build, ' +
            'repo-b branch=dean/b stage=')).toBe(true);
        expect(message).toMatch(/It re-runs by itself, first in line\.\n\nMemory: used 62\.0 GB of 64\.0 GB/);
        // #1578: one line per process TREE — an admitted build's tree is named as that build, not by its command.
        expect(message).toMatch(/Biggest memory users: admitted build \S+ 6\.0 GB\./);
        expect(message).not.toContain('HOLD');

        await tick();
        await tick();
        expect(feature.daemon.alerts).toHaveLength(1);

        memory(30);
        await tick();
        expect(b.runs()).toBe(2);
        await b.end();
        await a.end();
    });

    it('the marks are configurable', async () => {
        homeConfig({ maxConcurrentBuilds: 4, buildMemoryRefuseMarkGb: 40, buildMemoryResumeMarkGb: 30.5, buildMemoryKillMarkGb: 50 });
        memory(20);
        const a = build('a');
        await settle();
        memory(42);
        await tick();
        const b = build('b');
        await settle();
        expect(b.runs()).toBe(0);
        expect(await queueText()).toContain('used 42.0 GB ≥ 40 GB refuse mark — not admitting until it cools to 30.5 GB');
        memory(30);
        await tick();
        expect(b.runs()).toBe(1);
        await a.end();
        await b.end();
    });

    it('marks out of order against this machine\'s RAM are ignored for the RAM defaults, and the status says why', async () => {
        homeConfig({ buildMemoryKillMarkGb: 70 });
        memory(20);
        const a = build('a');
        await settle();
        const text = await queueText();
        expect(text).toContain('Marks config ignored: the build memory marks must be in order resume < refuse < kill < ' +
            'this machine\'s 64 GB of RAM, but "buildMemoryResumeMarkGb" is 45 GB, "buildMemoryRefuseMarkGb" is 56 GB and ' +
            '"buildMemoryKillMarkGb" is 70 GB.');
        expect(text).toContain('at 62 GB the newest build is stopped');
        await a.end();
    });
});

/**
 * ══ PROCESS TREES AND BUILDS THE DAEMON DID NOT ADMIT (#1578) ═════════════════════════════════════════
 *
 * Measured 2026-12-30: the alert named `node /Users/…/ctoteachings/m… 10.9 GB (336 h old)` — 76 unrelated
 * processes under one cut-off label, aged by a 14-day-old MCP server — while ~20 GB of agent builds the daemon
 * never admitted were invisible to it. Now one line per process TREE with that tree's own age, and every
 * unadmitted build tree is named, counted toward the slots, and never stopped.
 */
const DAY_SEC = 86_400;

/** A machine where a Claude session (14 days old, with an MCP server) ran `pnpm nx run lang-angular:ci` itself. */
function machineWithAnUnqueuedBuild(extra: ProcessRowDto[] = []): void {
    feature.memory.setProcesses([
        new ProcessRowDto(500, 1, 5, 14 * DAY_SEC, '-zsh'),
        new ProcessRowDto(501, 500, 300, 14 * DAY_SEC, 'node /Users/x/.claude/local/claude'),
        new ProcessRowDto(502, 501, 60, 14 * DAY_SEC, 'node /Users/x/ctoteachings/mcp/firestore-ro.js'),
        new ProcessRowDto(510, 501, 2, 420, '/bin/zsh -c pnpm nx run lang-angular:ci'),
        new ProcessRowDto(511, 510, 100, 420, 'pnpm nx run lang-angular:ci'),
        new ProcessRowDto(512, 511, 5 * GB, 400, 'node /x/node_modules/nx/bin/run-executor.js'),
        new ProcessRowDto(9100, 1, 200, 60, 'node wp-build'),
        new ProcessRowDto(9101, 9100, 3000, 50, 'node nx'),
        ...extra,
    ]);
}

describe('the daemon sees process TREES, and the builds it did not admit (#1578)', () => {
    it('names one line per tree with that tree\'s OWN age, and lists the unadmitted build as NOT admitted', async () => {
        memory(20);
        homeConfig({ maxConcurrentBuilds: 4 });
        feature.machine.setPid(9100);
        machineWithAnUnqueuedBuild();
        const a = build('a');
        await settle();
        await tick();

        const status = fs.readFileSync(home('build-queue.status.md'), 'utf8');
        expect(status).toContain('## Builds the daemon did not admit');
        expect(status).toContain('- NOT admitted: pnpm nx run lang-angular:ci 5.1 GB 7 min old');
        expect(status).toContain('the daemon NEVER stops them');
        const top = status.split('\n').find((l: string): boolean => l.startsWith('Biggest memory users:')) ?? '';
        expect(top).toContain('NOT admitted: pnpm nx run lang-angular:ci 5.1 GB');
        expect(top).toMatch(/admitted build gh.1495 3\.1 GB/);
        // The Claude session and its MCP server are ONE tree, aged by the session — not the build's age, and
        // the build is not aged by the session.
        expect(top).toContain('node /Users/x/.claude/local/claude 0.4 GB (336 h old)');
        expect(top).not.toContain('lang-angular:ci 5.1 GB (');
        await a.end();
    });

    it('counts an unadmitted build tree toward the slots, so a build waits and says why', async () => {
        memory(20);
        homeConfig({ maxConcurrentBuilds: 1 });
        feature.machine.setPid(9100);
        machineWithAnUnqueuedBuild();
        const a = build('a');
        await settle();
        expect(a.runs()).toBe(0);
        expect(await queueText()).toContain('held by builds the daemon did not admit');

        // The unqueued build finishes: its tree leaves the process table, and the next tick admits.
        feature.memory.setProcesses([new ProcessRowDto(9100, 1, 200, 60, 'node wp-build')]);
        await tick();
        expect(a.runs()).toBe(1);
        await a.end();
    });

    it('does not count a stale (2 h+) build tree toward the slots, though it still names it', async () => {
        memory(20);
        homeConfig({ maxConcurrentBuilds: 1 });
        feature.machine.setPid(9100);
        feature.memory.setProcesses([
            new ProcessRowDto(700, 1, 2, 3 * 3600, '/bin/zsh -c pnpm exec vitest run packages'),
            new ProcessRowDto(701, 700, GB, 3 * 3600, 'node /x/node_modules/.bin/vitest run packages'),
        ]);
        const a = build('a');
        await settle();
        expect(a.runs()).toBe(1);
        expect(await queueText()).toContain('(not taking a slot: older than 2 h)');
        await a.end();
    });

    it('never stops a build it did not admit: at the kill mark it says who holds the memory instead', async () => {
        memory(20);
        homeConfig({ maxConcurrentBuilds: 4 });
        feature.machine.setPid(9100);
        machineWithAnUnqueuedBuild([
            new ProcessRowDto(519, 501, 2, 300, '/bin/zsh -c pnpm exec vitest run packages/big'),
            new ProcessRowDto(520, 519, 30 * GB, 300, 'pnpm exec vitest run packages/big'),
        ]);
        const a = build('a');
        await settle();
        memory(63);
        await tick();

        expect(output.stdout).not.toContain('this build was PRE-EMPTED');
        expect(feature.daemon.alerts).toHaveLength(1);
        const message = feature.daemon.alerts[0].message;
        expect(message).toContain('builds the daemon did not admit hold 35.1 GB, and it never stops those');
        expect(message).toContain('Builds the daemon did not admit (never stopped by it): NOT admitted: pnpm exec vitest run packages/big 30.0 GB');
        expect(feature.daemon.alerts[0].message).not.toContain('claude 30');
        await a.end();
    });
});
