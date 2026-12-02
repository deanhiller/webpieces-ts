import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
    BuildQueue, BUILD_QUEUE_FILE, BUILD_QUEUE_STATUS_FILE, BUILD_DETAIL_DIR, QUEUE_PLACE_FIFO,
    QUEUE_PLACE_HOTFIX_FIRST, QUEUE_POLL_MS, QUEUE_STATUS_EVERY_MS, QueuePlace,
} from '@webpieces/rules-config';
import { ShellTerminationDto } from '@webpieces/tooling-common';
import { MockScheduledTask, ScriptedShellRun, specTempDirs } from '@webpieces/tooling-testkit';

import { CapturedOutput, PrGateFeature } from '../../__tests__/feature-harness';
import { BuildAffected, BuildGateOptions } from './build-affected';
import { BUILD_STAGE, FINISH_STAGE, REVIEW_STAGE } from './build-gate-log';
import { RepoConfigFixture } from './repo-config-testkit';
import { BuildQueueCommand } from '../commands/build-queue-command';

/**
 * ══ THE MACHINE-WIDE BUILD QUEUE (#1474) ════════════════════════════════════════════════════════════
 *
 * Feature tests of the ONE function every build on the machine goes through, `BuildAffected`, resolved
 * from the shipped container with only the edges mocked: the build command (a promise the TEST settles,
 * so a build is "running" for exactly as long as the scenario needs), the clock (the queue's poll is a
 * scheduled task the test runs), and the machine (a throwaway HOME and a process table the test edits —
 * a killed build is a pid it marks dead). No process is started and no real time passes.
 *
 * Several builds run concurrently IN THIS PROCESS. That is faithful: the queue identifies a build by its
 * ledger id, and coordinates only through `~/.webpieces/build-queue.json` on disk — never memory.
 */

let feature: PrGateFeature;
let output: CapturedOutput;

beforeEach(async () => {
    feature = await PrGateFeature.create();
    output = CapturedOutput.start();
});

afterEach(() => {
    output.stop();
});

/** One build the test controls: the command it runs, and the hand that ends it. Data plus one action. */
class HeldBuild {
    private finish: (run: ScriptedShellRun) => void = (): void => undefined;
    readonly done: Promise<void>;
    error: Error | null = null;

    constructor(readonly name: string, readonly dir: string, gateRun: (dir: string) => Promise<void>) {
        const started = new Promise<ScriptedShellRun>((resolve: (run: ScriptedShellRun) => void): void => {
            this.finish = resolve;
        });
        feature.processes.respondToShell(`build-${name}`, (): Promise<ScriptedShellRun> => started);
        this.done = gateRun(dir).catch((err: Error): void => {
            this.error = err;
        });
    }

    /** End the build: it exits 0 and the gate releases its slot. */
    async end(): Promise<void> {
        this.finish(new ScriptedShellRun(`${this.name} built\n`, new ShellTerminationDto(0, null, null)));
        await this.done;
    }

    started(): boolean {
        return feature.processes.shellCalls.some((c): boolean => c.args[0] === `build-${this.name}`);
    }
}

function home(): string {
    return feature.machine.homeDir();
}

function dotWebpieces(...parts: string[]): string {
    return path.join(home(), '.webpieces', ...parts);
}

/** Opt this machine into the queue — `experimental.maxConcurrentBuilds` present in ~/.webpieces/config.json. */
function optIn(max: number): void {
    fs.mkdirSync(dotWebpieces(), { recursive: true });
    fs.writeFileSync(dotWebpieces('config.json'), JSON.stringify({ experimental: { maxConcurrentBuilds: max } }));
}

/** A checkout whose `commands.pr-gate.buildCommand` is `build-<name>`, on branch `dean/<name>`. */
function repo(name: string): string {
    const dir = specTempDirs.makeReal(`wp-queue-${name}-`);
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

function gate(): BuildAffected {
    return feature.container.get(BuildAffected);
}

function opts(place: QueuePlace, stage: string = REVIEW_STAGE): BuildGateOptions {
    return new BuildGateOptions('🛠️  Build gate', 'pnpm wp-review-upsert-pr', 'Build failed.', stage, place);
}

/** Start a build through the gate in a fresh repo; it runs until the test calls `end()`. */
function build(name: string, place: QueuePlace = QUEUE_PLACE_FIFO, stage: string = REVIEW_STAGE): HeldBuild {
    return new HeldBuild(name, repo(name), (dir: string): Promise<void> => gate().runBuildGate(dir, opts(place, stage)));
}

/** Let every promise that can make progress make it. Not a sleep: no time passes, the event loop drains. */
async function settle(): Promise<void> {
    for (let i = 0; i < 50; i += 1) await new Promise<void>((resolve: () => void): void => void setImmediate(resolve));
}

/** The queue's pending poll tasks, in the order the waiting builds scheduled them. */
function polls(): MockScheduledTask[] {
    return feature.timer.getScheduledTasks().filter((t: MockScheduledTask): boolean => t.task.description === 'build-queue poll');
}

async function runPolls(): Promise<void> {
    for (const task of polls()) task.run();
    await settle();
}

function ledger(): string[] {
    const file = dotWebpieces('builds.log');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter((l: string): boolean => l !== '') : [];
}

function rowsFor(kind: string): string[] {
    return ledger().filter((l: string): boolean => l.startsWith(`${kind}\t`));
}

function field(row: string, name: string): string {
    const part = row.split('\t').find((p: string): boolean => p.startsWith(`${name}=`));
    return part === undefined ? '' : part.slice(name.length + 1);
}

describe('the queue is opt-in: an absent key is exactly the behaviour before the queue existed', () => {
    it('touches no queue file, writes no QUEUED row, and never waits', async () => {
        const a = build('a');
        await settle();
        expect(a.started()).toBe(true);
        await a.end();
        expect(a.error).toBeNull();

        expect(fs.existsSync(dotWebpieces(BUILD_QUEUE_FILE))).toBe(false);
        expect(fs.existsSync(dotWebpieces(BUILD_QUEUE_STATUS_FILE))).toBe(false);
        expect(fs.existsSync(dotWebpieces(BUILD_DETAIL_DIR))).toBe(false);
        expect(rowsFor('QUEUED')).toEqual([]);
        expect(field(rowsFor('START')[0], 'waited')).toBe('');
        expect(field(rowsFor('DONE-SUCCESS')[0], 'total')).toBe('');
        expect(polls()).toEqual([]);
        expect(output.stdout).not.toContain('Build queue');
    });

    it('a config file without the key is the same as no file', async () => {
        fs.mkdirSync(dotWebpieces(), { recursive: true });
        fs.writeFileSync(dotWebpieces('config.json'), JSON.stringify({ experimental: { 'orphan-dir-sweep': false } }));
        const a = build('a');
        await settle();
        await a.end();
        expect(fs.existsSync(dotWebpieces(BUILD_QUEUE_FILE))).toBe(false);
        expect(rowsFor('QUEUED')).toEqual([]);
    });
});

describe('a light queue costs nothing', () => {
    it('a build in an empty queue starts at once, with no poll scheduled', async () => {
        optIn(2);
        const a = build('a');
        await settle();
        expect(a.started()).toBe(true);
        expect(polls()).toEqual([]);
        await a.end();
        expect(a.error).toBeNull();

        expect(output.stdout).toContain('Build queue: slot acquired after 0m 00s');
        const queued = rowsFor('QUEUED')[0];
        expect(field(queued, 'position')).toBe('0');
        const id = field(queued, 'id');
        expect(field(rowsFor('START')[0], 'id')).toBe(id);
        expect(field(rowsFor('START')[0], 'waited')).toBe('0');
        expect(field(rowsFor('DONE-SUCCESS')[0], 'id')).toBe(id);
        expect(field(rowsFor('DONE-SUCCESS')[0], 'total')).not.toBe('');
        // The detail file the QUEUED row names exists, and points at the build's own log.
        expect(fs.readFileSync(field(queued, 'detail'), 'utf8')).toContain('Build output:');
    });

    it('releases the slot when the build ends, so the queue file is empty again', async () => {
        optIn(1);
        const a = build('a');
        await settle();
        await a.end();
        const state = JSON.parse(fs.readFileSync(dotWebpieces(BUILD_QUEUE_FILE), 'utf8')) as { running: unknown[]; waiting: unknown[] };
        expect(state.running).toEqual([]);
        expect(state.waiting).toEqual([]);
    });
});

describe('a full machine waits — it never refuses', () => {
    it('the (N+1)th build waits for a slot, then runs', async () => {
        optIn(2);
        const a = build('a');
        const b = build('b');
        await settle();
        const c = build('c');
        await settle();
        expect([a.started(), b.started(), c.started()]).toEqual([true, true, false]);
        expect(polls().map((t: MockScheduledTask): number => t.delayMs)).toEqual([QUEUE_POLL_MS]);
        expect(output.stdout).toContain('Build queue: queued at position 1 of 1');

        // Still full: a poll changes nothing.
        await runPolls();
        expect(c.started()).toBe(false);

        await a.end();
        await runPolls();
        expect(c.started()).toBe(true);
        await b.end();
        await c.end();
        expect(c.error).toBeNull();

        const cId = field(rowsFor('QUEUED').find((r: string): boolean => field(r, 'position') === '1') ?? '', 'id');
        const cStart = rowsFor('START').find((r: string): boolean => field(r, 'id') === cId) ?? '';
        expect(field(cStart, 'waited')).not.toBe('');
        expect(output.stdout).toContain('slot acquired after');
        // build.log names the queue, so the wait is never read as build time.
        const logs = fs.readdirSync(path.join(c.dir, '.webpieces', 'logs')).filter((n: string): boolean => n.endsWith('.log'));
        const log = logs.map((n: string): string => fs.readFileSync(path.join(c.dir, '.webpieces', 'logs', n), 'utf8')).join('');
        expect(log).toContain('queued at position 1 of 1; slot acquired after');
    });

    it('the QUEUED row names the builds it is waiting behind', async () => {
        optIn(1);
        const a = build('a');
        await settle();
        const b = build('b');
        await settle();
        const aId = field(rowsFor('QUEUED')[0], 'id');
        expect(field(rowsFor('QUEUED')[1], 'ahead')).toBe(aId);
        expect(field(rowsFor('QUEUED')[1], 'length')).toBe('1');
        await a.end();
        await runPolls();
        await b.end();
    });
});

describe('a killed build never wedges the queue', () => {
    it('an entry whose pid is dead is dropped by the next build to hold the lock', async () => {
        optIn(1);
        fs.mkdirSync(dotWebpieces(), { recursive: true });
        fs.writeFileSync(dotWebpieces(BUILD_QUEUE_FILE), JSON.stringify({
            max: 1,
            running: [{ id: 'ghost', pid: 999, by: 'build', repo: '/elsewhere', tree: 'primary', branch: 'x', hotfix: false, enqueuedMs: 0, startedMs: 0, detail: '' }],
            waiting: [],
        }));
        const a = build('a');
        await settle();
        // The ghost is still alive, so `a` waits behind it…
        expect(a.started()).toBe(false);

        // …until its process dies without ever releasing: the next poll recovers the slot.
        feature.machine.kill(999);
        await runPolls();
        expect(a.started()).toBe(true);
        await a.end();
        expect(fs.readFileSync(dotWebpieces(BUILD_QUEUE_FILE), 'utf8')).not.toContain('ghost');
    });
});

describe('order', () => {
    it('is FIFO, whichever waiter happens to poll first', async () => {
        optIn(1);
        const a = build('a');
        await settle();
        const b = build('b');
        await settle();
        const c = build('c');
        await settle();
        await a.end();

        // c's poll runs FIRST — and still c does not jump b.
        const [bPoll, cPoll] = polls();
        cPoll.run();
        await settle();
        expect([b.started(), c.started()]).toEqual([false, false]);
        bPoll.run();
        await settle();
        expect([b.started(), c.started()]).toEqual([true, false]);

        await b.end();
        await runPolls();
        expect(c.started()).toBe(true);
        await c.end();
    });

    it('a hotfix that arrives LAST starts NEXT — and never interrupts the running build', async () => {
        optIn(1);
        const a = build('a');
        await settle();
        const b = build('b');
        const c = build('c');
        await settle();
        const h = build('hotfix', QUEUE_PLACE_HOTFIX_FIRST, FINISH_STAGE);
        await settle();
        expect(output.stdout).toContain('queued at position 1 of 3');
        await runPolls();
        expect(h.started()).toBe(false); // a is still running; nothing is pre-empted

        await a.end();
        await runPolls();
        expect([h.started(), b.started(), c.started()]).toEqual([true, false, false]);

        await h.end();
        await runPolls();
        expect([b.started(), c.started()]).toEqual([true, false]);
        await b.end();
        await runPolls();
        await c.end();
        expect(c.error).toBeNull();
    });

    it('several hotfixes go first-in-first-out among themselves', async () => {
        optIn(1);
        const a = build('a');
        await settle();
        const b = build('b');
        const h1 = build('h1', QUEUE_PLACE_HOTFIX_FIRST, FINISH_STAGE);
        const h2 = build('h2', QUEUE_PLACE_HOTFIX_FIRST, FINISH_STAGE);
        await settle();
        await a.end();
        await runPolls();
        expect([h1.started(), h2.started(), b.started()]).toEqual([true, false, false]);
        await h1.end();
        await runPolls();
        expect([h2.started(), b.started()]).toEqual([true, false]);
        await h2.end();
        await runPolls();
        await b.end();
    });
});

describe('what a waiting build shows people and agents', () => {
    it('prints a status line every ~30s and keeps the status file current', async () => {
        optIn(1);
        feature.timer.setNow(1_000_000);
        const a = build('a', QUEUE_PLACE_FIFO, BUILD_STAGE);
        await settle();
        const b = build('b', QUEUE_PLACE_FIFO, BUILD_STAGE);
        await settle();

        const status = fs.readFileSync(dotWebpieces(BUILD_QUEUE_STATUS_FILE), 'utf8');
        expect(status).toContain('## Running (1)');
        expect(status).toContain('branch=dean/a');
        expect(status).toContain('## Queued (1)');
        expect(status).toContain('branch=dean/b');

        const before = output.stdout.length;
        feature.timer.setNow(1_000_000 + QUEUE_STATUS_EVERY_MS);
        await runPolls();
        const line = output.stdout.slice(before);
        expect(line).toContain('⏳ Build queue: position 1 of 1 waiting, 1 of 1 slots busy');
        expect(line).toContain('ahead:');
        expect(line).toContain('branch=dean/a stage=build running for');
        expect(line).toContain('keep waiting on this same command');
        // .claude/rules/never-tell-an-ai-to-end-its-turn.md — over the string actually emitted.
        expect(/\bend(?:ing|s)? (?:your|the|its) turn\b/i.test(output.stdout)).toBe(false);

        // The same view, read-only, is what `wp-build-queue` prints.
        expect(feature.container.get(BuildQueue).render(home(), 1)).toContain('branch=dean/b stage=build waiting for');

        await a.end();
        await runPolls();
        await b.end();
    });

    it('estimates the wait from the median took= of recent DONE rows for the same repo and stage', async () => {
        optIn(1);
        const a = build('a');
        await settle();
        const b = build('b');
        await settle();
        const queue = feature.container.get(BuildQueue);
        expect(queue.render(home(), 1)).toContain('estimated start unknown');
        // Three finished review builds of b's repo, 60s / 120s / 600s: median 120s, position 1 of max 1.
        const bRepo = field(rowsFor('QUEUED')[1], 'repo');
        for (const took of [60_000, 600_000, 120_000]) {
            fs.appendFileSync(dotWebpieces('builds.log'), `DONE-SUCCESS\tid=x${String(took)}\tby=${REVIEW_STAGE}\trepo=${bRepo}\ttook=${String(took)}\n`);
        }
        expect(queue.render(home(), 1)).toContain('estimated start in ~2m 00s');
        await a.end();
        await runPolls();
        await b.end();
    });
});

describe('pnpm wp-build-queue — read-only, from any session', () => {
    function queueView(): string {
        let text = '';
        void feature.container.get(BuildQueueCommand).run((chunk: string): void => {
            text += chunk;
        });
        return text;
    }

    it('with the queue OFF, says so, lists the ledger, and creates no queue file', async () => {
        const a = build('a');
        await settle();
        const text = queueView();
        expect(text).toContain('build queue is OFF');
        expect(text).toContain('branch=dean/a stage=review');
        await a.end();
        expect(fs.existsSync(dotWebpieces(BUILD_QUEUE_FILE))).toBe(false);
        expect(fs.existsSync(dotWebpieces(BUILD_QUEUE_STATUS_FILE))).toBe(false);
    });

    it('with the queue ON, prints running then queued builds and the status file, writing nothing', async () => {
        optIn(1);
        const a = build('a');
        await settle();
        const b = build('b');
        await settle();
        const queueFile = fs.readFileSync(dotWebpieces(BUILD_QUEUE_FILE), 'utf8');
        const text = queueView();
        expect(text.indexOf('branch=dean/a')).toBeLessThan(text.indexOf('branch=dean/b'));
        expect(text).toContain('## Queued (1)');
        expect(text).toContain(dotWebpieces(BUILD_QUEUE_STATUS_FILE));
        expect(fs.readFileSync(dotWebpieces(BUILD_QUEUE_FILE), 'utf8')).toBe(queueFile);
        await a.end();
        await runPolls();
        await b.end();
    });
});
