import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
    BUILD_MEMORY_FILE, BUILD_MEMORY_WINDOW, BUILD_QUEUE_FILE, BUILD_QUEUE_STATUS_FILE, QUEUE_PLACE_FIFO,
    RSS_SAMPLE_EVERY_MS,
} from '@webpieces/rules-config';
import {
    DotWebpieces, MEMORY_PRESSURE_NORMAL, MemorySampleDto, ShellTerminationDto,
} from '@webpieces/tooling-common';
import { MockScheduledTask, ScriptedShellRun, specTempDirs } from '@webpieces/tooling-testkit';

import { CapturedOutput, PrGateFeature } from '../../__tests__/feature-harness';
import { BuildAffected, BuildGateOptions } from './build-affected';
import { BUILD_STAGE, REVIEW_STAGE } from './build-gate-log';
import { RepoConfigFixture } from './repo-config-testkit';
import { BuildQueueCommand, BuildQueueOptions } from '../commands/build-queue-command';
import { WorkTicket } from './work-ticket';

/**
 * ══ THE BUILD QUEUE'S LIVE LIMITS AND MEMORY PROFILES (#1482) ══════════════════════════════════════
 *
 * Feature tests through `BuildAffected`, the one function every build goes through, resolved from the
 * shipped container with only the edges mocked — the same harness as `build-queue.spec.ts`: the build
 * command is a promise the TEST settles, the clock's tasks run when the test says, the machine is a
 * throwaway HOME, and memory — the whole machine's AND one build's process tree — reads what the test set.
 */

let feature: PrGateFeature;
let output: CapturedOutput;
/** The pid every build in this process runs as (MockMachineApi's default). */
const PID = 4242;

beforeEach(async () => {
    feature = await PrGateFeature.create();
    output = CapturedOutput.start();
});

afterEach(() => {
    output.stop();
});

/** One build the test controls: it runs until the test calls `end()`. */
class HeldBuild {
    private finish: (run: ScriptedShellRun) => void = (): void => undefined;
    readonly done: Promise<void>;
    error: Error | null = null;

    constructor(readonly name: string, readonly dir: string) {
        const started = new Promise<ScriptedShellRun>((resolve: (run: ScriptedShellRun) => void): void => {
            this.finish = resolve;
        });
        feature.processes.respondToShell(`build-${name}`, (): Promise<ScriptedShellRun> => started);
        this.done = feature.container.get(BuildAffected).runBuildGate(dir, new BuildGateOptions(
            '🛠️  Build gate', 'pnpm wp-review-upsert-pr', 'Build failed.', REVIEW_STAGE, QUEUE_PLACE_FIFO,
            new WorkTicket('gh', '1491'),
        )).catch((err: Error): void => {
            this.error = err;
        });
    }

    async end(): Promise<void> {
        this.finish(new ScriptedShellRun(`${this.name} built\n`, new ShellTerminationDto(0, null, null)));
        await this.done;
    }

    started(): boolean {
        return feature.processes.shellCalls.some((c): boolean => c.args[0] === `build-${this.name}`);
    }
}

function dotWebpieces(...parts: string[]): string {
    return path.join(feature.machine.homeDir(), '.webpieces', ...parts);
}

let configEdits = 0;

/**
 * Write `~/.webpieces/config.json`'s `experimental` section. A human's edit lands seconds after the last
 * one; here it lands microseconds later, so the file's mtime is moved on the way a later save moves it.
 */
function writeConfig(experimental: Record<string, number>): void {
    fs.mkdirSync(dotWebpieces(), { recursive: true });
    const file = dotWebpieces('config.json');
    fs.writeFileSync(file, JSON.stringify({ experimental }));
    configEdits += 1;
    const later = new Date(Date.now() + configEdits * 1_000);
    fs.utimesSync(file, later, later);
}

function memoryReads(availableMb: number): void {
    feature.memory.set(new MemorySampleDto(16_384, availableMb, 0, 2_048, MEMORY_PRESSURE_NORMAL));
}

/** A checkout whose `commands.pr-gate.buildCommand` is `build-<name>`, on branch `dean/<name>`. */
function repo(name: string): string {
    const dir = specTempDirs.makeReal(`wp-live-${name}-`);
    const fixture = new RepoConfigFixture();
    const config = fixture.load();
    // webpieces-disable no-any-unknown -- narrowing one nested section
    const commands = config['commands'] as Record<string, Record<string, unknown>>;
    commands['pr-gate']['buildCommand'] = `build-${name}`;
    fixture.writeTo(dir, config);
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.git', 'HEAD'), `ref: refs/heads/dean/${name}\n`);
    feature.git.respond(['-C', dir, 'rev-parse', '--short', 'HEAD'], feature.git.ok('abc1234\n'));
    return dir;
}

/** The key a repo's builds are profiled under — the ledger's `repo=`, its primary checkout. */
function repoKey(dir: string): string {
    return feature.container.get(DotWebpieces).primaryRoot(dir);
}

/** `~/.webpieces/build-memory.json` as earlier builds on this machine would have left it. */
function profilesAre(profiles: [string, string, number[]][]): void {
    fs.mkdirSync(dotWebpieces(), { recursive: true });
    fs.writeFileSync(dotWebpieces(BUILD_MEMORY_FILE), JSON.stringify({
        profiles: profiles.map(([repo, stage, peaksMb]: [string, string, number[]]) => ({ repo, stage, peaksMb })),
    }));
}

function profileFile(): { profiles: { repo: string; stage: string; peaksMb: number[] }[] } {
    return JSON.parse(fs.readFileSync(dotWebpieces(BUILD_MEMORY_FILE), 'utf8')) as
        { profiles: { repo: string; stage: string; peaksMb: number[] }[] };
}

async function settle(): Promise<void> {
    for (let i = 0; i < 50; i += 1) await new Promise<void>((resolve: () => void): void => void setImmediate(resolve));
}

function tasks(description: string): MockScheduledTask[] {
    return feature.timer.getScheduledTasks().filter((t: MockScheduledTask): boolean => t.task.description === description);
}

async function runPolls(): Promise<void> {
    for (const task of tasks('build-queue poll')) task.run();
    await settle();
}

/** One ~10s tick of every running build's own process-tree sampler, with its tree reading `rssMb`. */
async function treeSampledAt(rssMb: number): Promise<void> {
    feature.memory.setProcessTreeRss(PID, rssMb);
    for (const task of tasks('build-queue rss sample')) task.run();
    await settle();
}

function rowsFor(kind: string): string[] {
    const file = dotWebpieces('builds.log');
    const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n') : [];
    return lines.filter((l: string): boolean => l.startsWith(`${kind}\t`));
}

function field(row: string, name: string): string {
    const part = row.split('\t').find((p: string): boolean => p.startsWith(`${name}=`));
    return part === undefined ? '' : part.slice(name.length + 1);
}

async function queueCommandText(): Promise<string> {
    let text = '';
    await feature.container.get(BuildQueueCommand).run(new BuildQueueOptions(false, ''), (chunk: string): void => {
        text += chunk;
    });
    return text;
}

describe('waiting builds re-read the limits on every poll (#1482 part 1)', () => {
    it('a build queued at max=1 starts on its next poll once the config says max=2 — no build finished', async () => {
        writeConfig({ maxConcurrentBuilds: 1 });
        const a = new HeldBuild('a', repo('a'));
        await settle();
        const b = new HeldBuild('b', repo('b'));
        await settle();
        await runPolls();
        expect([a.started(), b.started()]).toEqual([true, false]);

        writeConfig({ maxConcurrentBuilds: 2 });
        await runPolls();
        expect(b.started()).toBe(true);
        expect(rowsFor('DONE-SUCCESS')).toEqual([]);

        // The change is visible: on the waiter's console, in its detail file, and in the status file.
        const said = 'Build queue: ~/.webpieces/config.json changed while this build waited — ' +
            'experimental.maxConcurrentBuilds 1 → 2. Applied from this poll on.';
        expect(output.stdout).toContain(said);
        expect(fs.readFileSync(field(rowsFor('QUEUED')[1], 'detail'), 'utf8')).toContain(said);
        expect(fs.readFileSync(dotWebpieces(BUILD_QUEUE_STATUS_FILE), 'utf8')).toContain('Slots: 2 of 2 busy');
        await a.end();
        await b.end();
        expect(b.error).toBeNull();
    });

    it('a lowered limit holds the next waiter, and a guard turned on mid-wait applies to it', async () => {
        writeConfig({ maxConcurrentBuilds: 1 });
        const a = new HeldBuild('a', repo('a'));
        await settle();
        const b = new HeldBuild('b', repo('b'));
        await settle();

        memoryReads(1_000);
        writeConfig({ maxConcurrentBuilds: 2, buildQueueMemoryGuard: 4_096 });
        await runPolls();
        expect(b.started()).toBe(false);
        expect(output.stdout).toContain(
            'experimental.maxConcurrentBuilds 1 → 2, experimental.buildQueueMemoryGuard OFF → 4096 MB');
        expect(field(rowsFor('HOLD')[0], 'reason')).toContain('not above the 4.0 GB guard');

        // Guard OFF again, and the ceiling back down to 1: the free slot is gone, so it still waits…
        writeConfig({ maxConcurrentBuilds: 1 });
        await runPolls();
        expect(b.started()).toBe(false);
        // …until the running build ends.
        await a.end();
        await runPolls();
        expect(b.started()).toBe(true);
        await b.end();
    });
});

describe('each build\'s memory peak, and the per-repo+stage profile (#1482 part 2)', () => {
    it('samples its own process tree every 10s, writes only the peak at DONE, and ages old peaks out', async () => {
        writeConfig({ maxConcurrentBuilds: 2 });
        const dir = repo('a');
        // Twenty earlier review builds of this repo: one huge 9000 MB branch, then nineteen of 1000 MB.
        profilesAre([[repoKey(dir), REVIEW_STAGE, [9_000, ...Array<number>(BUILD_MEMORY_WINDOW - 1).fill(1_000)]]]);
        const a = new HeldBuild('a', dir);
        await settle();
        expect(tasks('build-queue rss sample').map((t: MockScheduledTask): number => t.delayMs))
            .toEqual([RSS_SAMPLE_EVERY_MS]);

        await treeSampledAt(700);
        await treeSampledAt(1_500);
        await treeSampledAt(900);
        // Only the LATEST reading is published, in the running build's queue entry; and the view shows it.
        const queue = JSON.parse(fs.readFileSync(dotWebpieces(BUILD_QUEUE_FILE), 'utf8')) as { running: { rssMb: number }[] };
        expect(queue.running.map((e: { rssMb: number }): number => e.rssMb)).toEqual([900]);
        expect(await queueCommandText()).toContain('memory 0.9 GB now of 8.8 GB expected');

        await a.end();
        expect(field(rowsFor('DONE-SUCCESS')[0], 'peakMb')).toBe('1500');
        expect(tasks('build-queue rss sample')).toEqual([]);

        // The window keeps the last 20: the 9000 MB peak aged out, so the expectation came down to 1500.
        expect(profileFile().profiles).toEqual([{
            repo: repoKey(dir), stage: REVIEW_STAGE, peaksMb: [...Array<number>(BUILD_MEMORY_WINDOW - 1).fill(1_000), 1_500],
        }]);
        // Raw samples are not persisted anywhere — not the profile, not the queue file.
        const persisted = fs.readFileSync(dotWebpieces(BUILD_MEMORY_FILE), 'utf8') +
            fs.readFileSync(dotWebpieces(BUILD_QUEUE_FILE), 'utf8');
        expect(persisted).not.toMatch(/\b700\b/);
        expect(persisted).not.toMatch(/\b900\b/);
        expect(await queueCommandText()).toContain(`| ${repoKey(dir)} | ${REVIEW_STAGE} | 20 | 1.5 GB | 1.5 GB |`);
    });

    it('holds a second build when a just-started build\'s projected growth would breach the floor', async () => {
        writeConfig({ maxConcurrentBuilds: 2, buildQueueMemoryGuard: 2_048 });
        const dirA = repo('a');
        const dirB = repo('b');
        profilesAre([[repoKey(dirA), REVIEW_STAGE, [6_000]], [repoKey(dirB), REVIEW_STAGE, [1_000]]]);
        memoryReads(8_000);
        const a = new HeldBuild('a', dirA);
        await settle();
        await treeSampledAt(500);

        // 8 GB available is far above the 2 GB floor — but a has 5.5 GB still to grow, and b needs 1 GB.
        const b = new HeldBuild('b', dirB);
        await settle();
        expect([a.started(), b.started()]).toEqual([true, false]);
        expect(field(rowsFor('HOLD')[0], 'reason')).toBe(
            'projected 1.5 GB available (7.8 GB now − 5.4 GB still expected by running builds − 1.0 GB this ' +
            'build\'s expected peak) not above the 2.0 GB guard');

        // a reaches its expected peak and the machine shows it: nothing left to grow, so b fits.
        memoryReads(3_500);
        await treeSampledAt(6_000);
        await runPolls();
        expect(b.started()).toBe(true);
        await a.end();
        await b.end();
        expect(b.error).toBeNull();
    });

    it('an unknown repo/stage is expected to be as big as the largest known profile', async () => {
        writeConfig({ maxConcurrentBuilds: 2, buildQueueMemoryGuard: 2_048 });
        const dirA = repo('a');
        profilesAre([[repoKey(dirA), REVIEW_STAGE, [3_000, 6_000]], ['/elsewhere/other-repo', BUILD_STAGE, [4_000]]]);
        memoryReads(7_000);
        const a = new HeldBuild('a', dirA);
        await settle();
        await treeSampledAt(6_000);

        // b's repo has no history: it is expected at 6000 MB, the largest profile, so 7 GB does not fit it.
        const b = new HeldBuild('b', repo('b'));
        await settle();
        expect(b.started()).toBe(false);
        expect(field(rowsFor('HOLD')[0], 'reason')).toContain('− 5.9 GB this build\'s expected peak');
        expect(fs.readFileSync(field(rowsFor('QUEUED')[1], 'detail'), 'utf8')).toContain(
            'Expected peak memory: 6000 MB (no history for this repo and stage, so the largest known profile).');
        expect(await queueCommandText()).toContain('expected memory 5.9 GB');
        await a.end();
        await runPolls();
        await b.end();
    });
});
