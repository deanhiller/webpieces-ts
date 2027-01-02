import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { HOTFIX_BUILD_COMMAND, RuleFailError, renderRuleFailForAi } from '@webpieces/rules-config';
import { ProcessRowDto, ShellTerminationDto } from '@webpieces/tooling-common';
import { ScriptedShellRun } from '@webpieces/tooling-testkit';

// The PUBLIC client, imported from the package entry point exactly as a consumer does — never a deep import.
import { QueuePriority, WORK_KIND_DEPLOY } from '../../index';
import {
    asAgent, asHuman, CliBuild, CliRun, closeQueueWorld, feature, GB, HeldBuild, HeldWork, homeConfig, idOf, ledger, memory,
    openQueueWorld, output, queueText, repo, section, settle, tick,
} from '../../__tests__/build-daemon-queue-world';

/**
 * ══ THE HOTFIX PRIORITY LEVEL (#1584) ═══════════════════════════════════════════════════════════════════════
 *
 * An unattended AI hotfix must reach production without queueing behind ordinary builds, and without a human at a
 * terminal. `--priority HOTFIX` is open to an agent with no prompt, but only from a `/hotfix/` branch; it is
 * admitted at once past the memory band and, when its slots are not free, pre-empts the newest running builds
 * (requeued first in line). Reached through `wp-build`, the gate commands, `wp-build-queue --priority <id> HOTFIX`
 * and the public `QueuedWorkRequest` — each exercised here over the shipped container, only the edges mocked.
 */

beforeEach(openQueueWorld);
afterEach(closeQueueWorld);

describe('--priority HOTFIX: agent-usable, /hotfix/ branches only, admitted at once, pre-empting the newest builds (#1584)', () => {
    it('with every slot busy in REFUSING, a HOTFIX build starts at once and the NEWEST build is pre-empted, requeued first', async () => {
        asAgent();
        homeConfig({ maxConcurrentBuilds: 2, buildMemoryRefuseMarkGb: 48, buildMemoryResumeMarkGb: 40,
            buildMemoryKillMarkGb: 60 });
        memory(30);
        feature.timer.setNow(1_000);
        const older = new HeldBuild('older');
        await settle();
        feature.timer.setNow(2_000);
        const newer = new HeldBuild('newer');
        await settle();
        const waiter = new HeldBuild('waiter');
        await settle();
        memory(50);
        await tick();

        feature.timer.setNow(3_000);
        const fix = new HeldBuild('fix', QueuePriority.HOTFIX, 'dean/hotfix/fix');
        await settle();
        expect(fix.runs()).toBe(1);
        expect(older.runs()).toBe(1);
        expect(output.stdout).toContain('this build was PRE-EMPTED');
        const running = (await section('Running')).join('\n');
        expect(running).toMatch(/branch=dean\/hotfix\/fix .*\[HOTFIX\]/);
        expect(running).toContain('branch=dean/older ');
        expect(running).not.toContain('branch=dean/newer ');
        const waiting = await section('Waiting');
        expect(waiting[0]).toMatch(/branch=dean\/newer .*pre-empted 1x/);
        expect(waiting[1]).toContain('branch=dean/waiter ');
        expect(ledger('DONE-FAIL').filter((r: string): boolean => r.includes('reason=preempted'))).toHaveLength(1);
        expect(ledger('START').filter((r: string): boolean => r.includes('\tpriority=HOTFIX\tattested=agent\t')))
            .toHaveLength(1);

        expect(feature.daemon.alerts).toHaveLength(1);
        expect(feature.daemon.alerts[0].title).toBe('webpieces build daemon — HOTFIX');
        const alert = feature.daemon.alerts[0].message;
        expect(alert).toContain('HOTFIX build admitted at once: repo-fix branch=dean/hotfix/fix');
        expect(alert).toContain(') attested=agent.');
        expect(alert).toContain('Requested by an AI agent (its command ran under an AI harness), with `--priority HOTFIX` ' +
            'on its own `build` command');
        expect(alert).toContain('To make room it pre-empted 1 build(s), the newest first: repo-newer branch=dean/newer');
        expect(alert).toContain('It bypassed: used 50.0 GB ≥ 48 GB refuse mark');

        memory(30);
        await fix.end();
        await tick();
        expect(newer.runs()).toBe(2);
        await newer.end();
        await older.end();
        await settle();
        await waiter.end();
        expect([older, newer, fix, waiter].map((b: HeldBuild): Error | null => b.error)).toEqual([null, null, null, null]);
    });

    it('past the kill mark the HOTFIX build is never pre-empted, though it is the newest', async () => {
        memory(8);
        homeConfig({ maxConcurrentBuilds: 4 });
        feature.machine.setPid(9700);
        feature.memory.setProcesses([new ProcessRowDto(9700, 1, 6 * GB, 60, 'node nx')]);
        feature.timer.setNow(1_000);
        const normal = new HeldBuild('normal');
        await settle();
        feature.timer.setNow(2_000);
        const fix = new HeldBuild('fix', QueuePriority.HOTFIX, 'dean/hotfix/fix');
        await settle();
        memory(63);
        for (let i = 0; i < 4; i += 1) await tick();
        expect((await section('Running')).join('\n')).toContain('branch=dean/hotfix/fix ');
        expect(fix.runs()).toBe(1);
        expect(ledger('DONE-FAIL').filter((r: string): boolean => r.includes('reason=preempted'))).toHaveLength(1);
        memory(8);
        await tick();
        await fix.end();
        await tick();
        await normal.end();
    });

    it('an agent\'s `wp-build --priority HOTFIX` from a /hotfix/ branch asks nothing and starts at once with no free slot', async () => {
        asAgent();
        // The branch is read off the checkout, never a CI runner's own PR branch.
        vi.stubEnv('GITHUB_HEAD_REF', '');
        vi.stubEnv('WEBPIECES_BRANCH', '');
        homeConfig({ maxConcurrentBuilds: 1 });
        const a = new HeldBuild('a');
        await settle();
        // On a /hotfix/ branch `wp-build` runs the hotfix gate's command — held open by the test like every build here.
        const finishers: ((run: ScriptedShellRun) => void)[] = [];
        feature.processes.respondToShell(HOTFIX_BUILD_COMMAND, (): Promise<ScriptedShellRun> =>
            new Promise<ScriptedShellRun>((resolve: (run: ScriptedShellRun) => void): void => void finishers.push(resolve)));
        const fix = new CliBuild('fix', ['--priority', 'HOTFIX'], 'dean/hotfix/fix');
        await settle();
        expect(feature.machine.terminalPrompts).toEqual([]);
        expect(fix.exit.code).toBeNull();
        expect(feature.processes.shellCalls.filter((c): boolean => c.args[0] === HOTFIX_BUILD_COMMAND)).toHaveLength(1);
        expect((await section('Waiting'))[0]).toMatch(/branch=dean\/a .*pre-empted 1x/);
        expect(ledger('START').filter((r: string): boolean => r.includes('\tpriority=HOTFIX\tattested=agent\t')))
            .toHaveLength(1);
        finishers.pop()?.(new ScriptedShellRun('fix built\n', new ShellTerminationDto(0, null, null)));
        await fix.done;
        await settle();
        expect(a.runs()).toBe(2);
        await a.end();
    });

    it('`wp-build --priority HOTFIX` from any other branch is refused before anything runs, naming --priority HIGH', async () => {
        asAgent();
        const fix = new CliBuild('feature', ['--priority', 'HOTFIX']);
        // A refusal exits at once; settle() rather than awaiting `done`, which an admitted build never resolves.
        await settle();
        expect(fix.exit.code).toBe(1);
        expect(fix.stderr).toContain('`--priority HOTFIX` is only for work from a branch containing the exact `/hotfix/` ' +
            'segment, and `pnpm wp-build gh 1516 --priority HOTFIX` runs on branch "dean/feature". It was REFUSED, and ' +
            'nothing ran or changed.');
        expect(fix.stderr).toContain('Run `pnpm wp-build gh 1516 --priority HIGH` instead');
        expect(fix.stderr).not.toMatch(/end (your|the) turn|stop working|no further tool calls/i);
        expect(feature.machine.terminalPrompts).toEqual([]);
        expect(fix.runs()).toBe(0);
        expect(feature.daemon.startedVersions).toEqual([]);
        expect(ledger('QUEUED')).toEqual([]);
        expect(ledger('START')).toEqual([]);
    });

    it('the gate commands refuse a HOTFIX off a /hotfix/ branch the same way, touching nothing', async () => {
        const dir = repo('gate');
        const run = new CliRun('wp-review-upsert-pr', ['gh', '1516', '--priority', 'HOTFIX'], dir);
        await settle();
        expect(run.exit.code).toBe(1);
        expect(run.stderr).toContain('`pnpm wp-review-upsert-pr gh 1516 --priority HOTFIX` runs on branch "dean/gate"');
        expect(feature.processes.shellCalls).toEqual([]);
    });

    it('the public client: a human\'s HOTFIX deploy from a /hotfix/ checkout pre-empts a build for its 2 slots, past the deploy admit mark', async () => {
        asHuman();
        homeConfig({ maxConcurrentBuilds: 2 });
        memory(30);
        const a = new HeldBuild('a');
        await settle();
        memory(47);
        await tick();
        const deploy = new HeldWork(WORK_KIND_DEPLOY, 'deploy', QueuePriority.HOTFIX, 'dean/hotfix/deploy');
        await deploy.done;
        expect(deploy.error).toBeNull();
        expect(deploy.work?.weight).toBe(2);
        expect(feature.machine.terminalPrompts).toEqual([]);
        expect((await section('Waiting'))[0]).toMatch(/branch=dean\/a .*pre-empted 1x/);
        expect(ledger('START').filter((r: string): boolean =>
            r.includes('\tkind=deploy\tweight=2\tpriority=HOTFIX\tattested=human\t'))).toHaveLength(1);
        expect(feature.daemon.alerts[0].message).toContain('Requested by a human (no AI harness ran the command)');
        memory(30);
        await deploy.end();
        await tick();
        expect(a.runs()).toBe(2);
        await a.end();
    });

    it('the public client refuses a HOTFIX from a checkout that is not on a /hotfix/ branch, and nothing joins the line', async () => {
        asAgent();
        const deploy = new HeldWork(WORK_KIND_DEPLOY, 'deploy', QueuePriority.HOTFIX);
        await deploy.done;
        expect(deploy.work).toBeNull();
        expect(deploy.error).toBeInstanceOf(RuleFailError);
        const cure = renderRuleFailForAi(deploy.error as RuleFailError);
        expect(cure).toContain('runs on branch "dean/deploy". It was REFUSED, and nothing ran or changed.');
        expect(cure).toContain('Pass `QueuePriority.HIGH` in the QueuedWorkRequest instead');
        expect(feature.daemon.startedVersions).toEqual([]);
        expect(ledger('QUEUED')).toEqual([]);
    });

    it('wp-build-queue --priority <id> HOTFIX admits a waiting /hotfix/ entry at once, pre-empting; any other entry is refused', async () => {
        asAgent();
        homeConfig({ maxConcurrentBuilds: 1 });
        const a = new HeldBuild('a');
        await settle();
        const b = new HeldBuild('b');
        await settle();
        const fix = new HeldBuild('fix', QueuePriority.NORMAL, 'dean/hotfix/fix');
        await settle();

        const idB = await idOf('b');
        await expect(queueText(idB, 'HOTFIX')).rejects.toThrow(`Nothing was reordered: ${idB} is on branch dean/b, and ` +
            'HOTFIX is only for work from a branch containing the exact /hotfix/ segment');
        expect(b.runs()).toBe(0);
        expect(feature.daemon.alerts).toEqual([]);

        const id = await idOf('hotfix/fix');
        const text = await queueText(id.slice(0, 8), 'hotfix');
        expect(feature.machine.terminalPrompts).toEqual([]);
        expect(text).toContain(`Set ${id} to HOTFIX. It is admitted on the next decision`);
        expect(fix.runs()).toBe(1);
        expect((await section('Waiting'))[0]).toMatch(/branch=dean\/a .*pre-empted 1x/);
        const alert = feature.daemon.alerts[0].message;
        expect(alert).toContain(`with \`pnpm wp-build-queue --priority ${id.slice(0, 8)} HOTFIX\``);
        expect(alert).toContain('attested=agent');
        expect(alert).toContain('To make room it pre-empted 1 build(s), the newest first: repo-a branch=dean/a');

        await fix.end();
        await settle();
        await a.end();
        await settle();
        await b.end();
    });
});
