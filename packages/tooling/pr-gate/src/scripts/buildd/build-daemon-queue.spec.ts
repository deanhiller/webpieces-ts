import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { CliExitError, RuleFailError, renderRuleFailForAi } from '@webpieces/rules-config';
import { ProcessRowDto } from '@webpieces/tooling-common';

// The PUBLIC client, imported from the package entry point exactly as a consumer does — never a deep import.
import { QueuePriority, WORK_KIND_DEPLOY, WORK_KIND_TERRAFORM } from '../../index';
import {
    asAgent, CliBuild, CliRun, closeQueueWorld, feature, GB, HeldBuild, HeldWork, home, homeConfig, idOf, ledger, memory,
    openQueueWorld, output, queueText, section, settle, tick,
} from '../../__tests__/build-daemon-queue-world';
import { MemoryConnection } from '../../__tests__/mock-build-daemon-host';
import { EMERGENCY_HUMAN_PROMPT, PriorityEscalation } from './priority-escalation';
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
 * harness runs the command. The world they run in is `build-daemon-queue-world.ts`; HOTFIX (#1584) is
 * `build-daemon-hotfix.spec.ts`.
 */
beforeEach(openQueueWorld);
afterEach(closeQueueWorld);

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

    it('(#1539) lowering deployAdmitMarkGb rejects a NORMAL deploy already WAITING on the next tick; builds, HIGH and running work are untouched', async () => {
        homeConfig({ maxConcurrentBuilds: 4 });
        memory(40);
        const running = new HeldWork(WORK_KIND_DEPLOY, 'running');
        await running.done;
        const a = new HeldBuild('a');
        await settle();
        const b = new HeldBuild('b');
        await settle();
        const c = new HeldBuild('c');
        await settle();
        const high = new HeldWork(WORK_KIND_DEPLOY, 'high', QueuePriority.HIGH);
        await settle();
        const normal = new HeldWork(WORK_KIND_DEPLOY, 'normal');
        await settle();
        expect(normal.error).toBeNull();
        expect(await section('Waiting')).toHaveLength(3);

        homeConfig({ maxConcurrentBuilds: 4, deployAdmitMarkGb: 1 });
        await tick();
        expect(normal.work).toBeNull();
        expect(normal.error).toBeInstanceOf(CliExitError);
        expect(normal.error?.message).toContain('this deploy was REJECTED — used memory 40.0 GB is at or above the ' +
            '1 GB deploy admit mark');
        expect(normal.error?.message).toContain('Retry later — the next deploy will carry these changes too');
        expect(normal.error?.message).toContain('It did NOT run');
        const waiting = await section('Waiting');
        expect(waiting).toHaveLength(2);
        expect(waiting.some((l: string): boolean => l.includes('branch=dean/normal '))).toBe(false);
        expect(waiting[0]).toMatch(/branch=dean\/high .*\[HIGH\]/);
        expect(waiting[1]).toMatch(/branch=dean\/c /);
        expect((await section('Running')).some((l: string): boolean => l.includes('branch=dean/running '))).toBe(true);
        const rejected = ledger('DONE-FAIL').filter((r: string): boolean => r.includes('\treason=rejected-while-waiting'));
        expect(rejected).toHaveLength(1);
        expect(ledger('QUEUED').filter((r: string): boolean => r.includes('\tkind=deploy\t'))).toHaveLength(2);
        expect(ledger('START').filter((r: string): boolean => r.includes('\tkind=deploy\t'))).toHaveLength(1);

        await running.end();
        await high.done;
        expect(high.error).toBeNull();
        expect(high.work).not.toBeNull();
        await high.end();
        await a.end();
        await b.end();
        await settle();
        await c.end();
        expect([a, b, c].map((h: HeldBuild): Error | null => h.error)).toEqual([null, null, null]);
        expect([a, b, c].map((h: HeldBuild): number => h.runs())).toEqual([1, 1, 1]);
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

describe('--priority NORMAL|HIGH|EMERGENCY for builds and deploys: HIGH for anyone, EMERGENCY asks for a human (#1508, #1516)', () => {
    it('at 47 GB a HIGH deploy is queued at the FRONT and not rejected; a NORMAL deploy is rejected', async () => {
        asAgent();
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
        expect(alert).toContain('stage=build (id ');
        expect(alert).toContain(') attested=human.');
        expect(alert).toContain('Escalated by a human who typed `human` at the "are you a human?" prompt, with ' +
            '`--priority EMERGENCY` on its own `build` command');
        expect(alert).toContain('It bypassed: used 50.0 GB ≥ 48 GB refuse mark');

        memory(30);
        await tick();
        expect(high.runs()).toBe(1);
        await urgent.end();
        await high.end();
        await running.end();
    });

    it('past the kill mark the EMERGENCY build is never pre-empted, though it is the NEWEST: the other builds are', async () => {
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

    it('an agent\'s `wp-build --priority HIGH` is accepted with no prompt and waits at the FRONT of the line (#1516)', async () => {
        asAgent();
        homeConfig({ maxConcurrentBuilds: 1 });
        const a = new HeldBuild('a');
        await settle();
        const b = new HeldBuild('b');
        await settle();
        const high = new CliBuild('high', ['--priority', 'HIGH']);
        await settle();
        expect(feature.machine.terminalPrompts).toEqual([]);
        expect(high.exit.code).toBeNull();
        const waiting = await section('Waiting');
        expect(waiting[0]).toMatch(/branch=dean\/high .*\[HIGH\]/);
        expect(waiting[1]).toMatch(/branch=dean\/b /);

        await a.end();
        await settle();
        expect(high.runs()).toBe(1);
        expect(b.runs()).toBe(0);
        expect(ledger('START').filter((r: string): boolean => r.includes('\tpriority=HIGH\t'))).toHaveLength(1);
        expect(ledger('START').filter((r: string): boolean => r.includes('attested='))).toEqual([]);
        await high.end();
        await settle();
        await b.end();
    });

    it('`wp-build --priority EMERGENCY` with a terminal answering `human` is admitted at once, recorded attested=human', async () => {
        asAgent();
        homeConfig({ maxConcurrentBuilds: 1 });
        const a = new HeldBuild('a');
        await settle();
        feature.machine.terminalTypes('human');
        const urgent = new CliBuild('urgent', ['--priority', 'EMERGENCY']);
        await settle();
        expect(feature.machine.terminalPrompts).toEqual([
            'EMERGENCY bypasses every memory guard and may stop other builds. Are you a human? Type \'human\' to continue: ',
        ]);
        expect(urgent.runs()).toBe(1);
        expect(a.runs()).toBe(1);
        expect(ledger('START').filter((r: string): boolean => r.includes('\tpriority=EMERGENCY\tattested=human\t')))
            .toHaveLength(1);
        expect(feature.daemon.alerts[0].message).toContain('attested=human');
        await urgent.end();
        await a.end();
        expect(urgent.exit.code).toBeNull();
    });

    it('`wp-build --priority EMERGENCY` answered anything but `human` is refused, and nothing runs', async () => {
        feature.machine.terminalTypes('yes');
        const urgent = new CliBuild('urgent', ['--priority', 'EMERGENCY']);
        // A refusal exits at once; settle() rather than awaiting `done`, which an admitted build never resolves.
        await settle();
        expect(urgent.exit.code).toBe(1);
        expect(urgent.stderr).toContain('the answer to the "are you a human?" prompt was "yes", not `human`');
        expect(urgent.stderr).toContain('It was REFUSED, and nothing ran or changed.');
        expect(urgent.runs()).toBe(0);
        expect(feature.daemon.startedVersions).toEqual([]);
        expect(ledger('START')).toEqual([]);
        expect(ledger('QUEUED')).toEqual([]);
    });

    it('`wp-build --priority EMERGENCY` with no terminal is refused, naming the human\'s command and --priority HIGH', async () => {
        asAgent();
        const urgent = new CliBuild('urgent', ['--priority', 'EMERGENCY']);
        // A refusal exits at once; settle() rather than awaiting `done`, which an admitted build never resolves.
        await settle();
        expect(urgent.exit.code).toBe(1);
        expect(feature.machine.terminalPrompts).toHaveLength(1);
        expect(urgent.stderr).toContain('stdin is not a terminal (a piped or agent-run command)');
        expect(urgent.stderr).toContain('Ask the human to run `pnpm wp-build gh 1516 --priority EMERGENCY` in their own ' +
            'terminal and type `human` at the prompt.');
        expect(urgent.stderr).toContain('Or run `pnpm wp-build gh 1516 --priority HIGH` instead: HIGH needs no prompt');
        expect(urgent.runs()).toBe(0);
        expect(feature.daemon.startedVersions).toEqual([]);
        expect(ledger('START')).toEqual([]);
    });

    it('the refusal, as an agent reads it, never tells it to end its turn (#1516)', async () => {
        asAgent();
        const escalation = feature.container.get(PriorityEscalation);
        const refusal = await escalation.confirm(QueuePriority.EMERGENCY, 'pnpm wp-build gh 1516 --priority EMERGENCY',
            'pnpm wp-build gh 1516 --priority HIGH')
            .then((): null => null, (err: Error): Error => err);
        expect(refusal).toBeInstanceOf(RuleFailError);
        const text = renderRuleFailForAi(refusal as RuleFailError);
        expect(text).toContain('`pnpm wp-build gh 1516 --priority HIGH`');
        expect(text).not.toMatch(/end (your|the) turn|stop working|no further tool calls/i);
    });

    it('the gate commands ask the same question: `wp-review-upsert-pr --priority EMERGENCY` with no terminal touches nothing', async () => {
        const run = new CliRun('wp-review-upsert-pr', ['gh', '1516', '--priority', 'EMERGENCY']);
        await settle();
        expect(run.exit.code).toBe(1);
        expect(run.stderr).toContain('Ask the human to run `pnpm wp-review-upsert-pr gh 1516 --priority EMERGENCY`');
        expect(feature.git.commandLines()).toEqual([]);
        expect(feature.processes.shellCalls).toEqual([]);
    });

    it('wp-build-queue --priority <id> EMERGENCY with no terminal is refused and changes nothing; HIGH needs no prompt', async () => {
        asAgent();
        homeConfig({ maxConcurrentBuilds: 1 });
        const a = new HeldBuild('a');
        await settle();
        const b = new HeldBuild('b');
        await settle();
        const id = await idOf('b');
        const refusal = await queueText(id, 'EMERGENCY').then((): null => null, (err: Error): Error => err);
        expect(refusal).toBeInstanceOf(RuleFailError);
        const cure = renderRuleFailForAi(refusal as RuleFailError);
        expect(cure).toContain('stdin is not a terminal');
        expect(cure).toContain(`Ask the human to run \`pnpm wp-build-queue --priority ${id} EMERGENCY\``);
        expect(cure).toContain(`Or run \`pnpm wp-build-queue --priority ${id} HIGH\` instead`);
        expect(b.runs()).toBe(0);
        expect((await section('Waiting'))[0]).not.toMatch(/\[EMERGENCY\]/);
        expect(feature.daemon.alerts).toEqual([]);
        expect(await queueText(id, 'HIGH')).toContain(`Set ${id} to HIGH.`);
        expect(feature.machine.terminalPrompts).toHaveLength(1);
        await a.end();
        await settle();
        await b.end();
    });

    it('the public client never prompts: an agent\'s EMERGENCY deploy is admitted and recorded attested=human', async () => {
        asAgent();
        const deploy = new HeldWork(WORK_KIND_DEPLOY, 'deploy', QueuePriority.EMERGENCY);
        await deploy.done;
        expect(deploy.error).toBeNull();
        expect(deploy.work).not.toBeNull();
        expect(feature.machine.terminalPrompts).toEqual([]);
        expect(ledger('START').filter((r: string): boolean => r.includes('\tpriority=EMERGENCY\tattested=human\t')))
            .toHaveLength(1);
        await deploy.end();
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

        asAgent();
        const id = await idOf('c');
        feature.machine.terminalTypes('human');
        const text = await queueText(id.slice(0, 8), 'emergency');
        expect(feature.machine.terminalPrompts).toEqual([EMERGENCY_HUMAN_PROMPT]);
        expect(text).toContain(`Set ${id} to EMERGENCY. Nothing running was stopped.`);
        expect(c.runs()).toBe(1);
        expect(a.runs()).toBe(1);
        expect(b.runs()).toBe(0);
        expect(feature.daemon.alerts[0].message).toContain('Escalated by a human who typed `human` at the "are you a ' +
            `human?" prompt, with \`pnpm wp-build-queue --priority ${id.slice(0, 8)} EMERGENCY\``);
        expect(feature.daemon.alerts[0].message).toContain('It bypassed: all 1 build slots are busy');

        const idB = await idOf('b');
        expect(await queueText(idB, 'HIGH')).toContain(`Set ${idB} to HIGH.`);
        // HIGH asks nothing: the one prompt is still the EMERGENCY one above.
        expect(feature.machine.terminalPrompts).toHaveLength(1);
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
            kind, 0, rejectable, priority, '');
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
        expect(await exchange(await rawClient(), new PrioritizeMessage('waiting', 'HIGH', '', '')))
            .toEqual([new PrioritizeMessage('waiting-1', 'HIGH', '', '')]);
        const numeric = new DaemonCodec().decode('{"type":"prioritize","id":"waiting","priority":3,"first":true,"error":""}');
        expect(numeric).toBeInstanceOf(PrioritizeMessage);
        const old = await exchange(await rawClient(), numeric as PrioritizeMessage);
        expect((old[0] as PrioritizeMessage).error).toContain('no priority level was given');
        await a.end();
    });

    it('(#1584) a raw HOTFIX acquire from a branch without /hotfix/ is read as NORMAL: it waits, pre-empting nothing', async () => {
        homeConfig({ maxConcurrentBuilds: 1 });
        const a = new HeldBuild('a');
        await settle();
        const replies = await exchange(await rawClient(), acquire('sneaky', 'build', true, 'HOTFIX'));
        expect(replies).toEqual([new WaitMessage('sneaky', 1, 1, 'all 1 build slots are busy')]);
        expect(a.runs()).toBe(1);
        expect(output.stdout).not.toContain('PRE-EMPTED');
        expect(feature.daemon.alerts).toEqual([]);
        await a.end();
    });

    it('the new fields and messages decode, and an older acquire reads as a weight-1, never-refused NORMAL build', () => {
        const codec = new DaemonCodec();
        for (const m of [new RejectMessage('r', 'why'), new PrioritizeMessage('p', 'EMERGENCY', 'err', 'human')]) {
            expect(codec.decode(codec.encode(m).trimEnd())).toEqual(m);
        }
        expect(codec.decode('{"type":"acquire","id":"y","kind":"deploy","weight":2,"rejectable":true,"priority":"HIGH"}'))
            .toEqual(new AcquireMessage('y', '', '', 0, '', '', '', false, 0, false, 0, 0, 'deploy', 2, true, 'HIGH', ''));
        expect(codec.decode('{"type":"acquire","id":"z"}'))
            .toEqual(new AcquireMessage('z', '', '', 0, '', '', '', false, 0, false, 0, 0, '', 0, false, '', ''));
    });
});
