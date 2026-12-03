import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
    BUILD_QUEUE_STATUS_FILE, PID_START_TOLERANCE_MS, QUEUE_PLACE_FIFO, RuleFailError,
} from '@webpieces/rules-config';
import { ShellTerminationDto } from '@webpieces/tooling-common';
import { CheckoutLayout, MockScheduledTask, ScriptedShellRun, specTempDirs } from '@webpieces/tooling-testkit';

import { CapturedOutput, PrGateFeature } from '../../__tests__/feature-harness';
import { BuildAffected, BuildGateOptions } from './build-affected';
import { BUILD_STAGE, REVIEW_STAGE } from './build-gate-log';
import { MAX_PROCESS_NAME } from '@webpieces/rules-config';
import { RepoConfigFixture } from './repo-config-testkit';
import { BuildQueueCommand, BuildQueueOptions } from '../commands/build-queue-command';
import { WorkTicket } from './work-ticket';

/**
 * ══ BUILD QUEUE VISIBILITY (#1483) ══════════════════════════════════════════════════════════════════
 *
 * Feature tests through the ONE build runner (`BuildAffected`) and `wp-build-queue` (`BuildQueueCommand`),
 * resolved from the shipped container with only the edges mocked: the build command, the clock, and the
 * MACHINE — a throwaway HOME, a process table the test edits (dead pids, and when the process holding a pid
 * was STARTED, which is how a recycled pid is staged), and the hard-link call. No process is started, no
 * file is linked, and no real time passes.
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

/** One build the test controls; it runs until `end()`. */
class HeldBuild {
    private finish: (run: ScriptedShellRun) => void = (): void => undefined;
    readonly done: Promise<void>;
    error: Error | null = null;

    constructor(readonly name: string, readonly dir: string, ticket: WorkTicket = new WorkTicket('none', '')) {
        const started = new Promise<ScriptedShellRun>((resolve: (run: ScriptedShellRun) => void): void => {
            this.finish = resolve;
        });
        feature.processes.respondToShell(`build-${name}`, (): Promise<ScriptedShellRun> => started);
        this.done = feature.container.get(BuildAffected)
            .runBuildGate(dir, new BuildGateOptions('🛠️  Build gate', 'pnpm wp-build', 'Build failed.', BUILD_STAGE,
                QUEUE_PLACE_FIFO, ticket))
            .catch((err: Error): void => {
                this.error = err;
            });
    }

    async end(): Promise<void> {
        this.finish(new ScriptedShellRun(`${this.name} built\n`, new ShellTerminationDto(0, null, null)));
        await this.done;
    }

    started(): boolean {
        return this.shellIndex() !== -1;
    }

    /** The environment the build command was started with. */
    env(): NodeJS.ProcessEnv {
        return feature.processes.shellEnvs[this.shellIndex()];
    }

    private shellIndex(): number {
        return feature.processes.shellCalls.findIndex((c): boolean => c.args[0] === `build-${this.name}`);
    }
}

function dotWebpieces(...parts: string[]): string {
    return path.join(feature.machine.homeDir(), '.webpieces', ...parts);
}

function optIn(max: number): void {
    fs.mkdirSync(dotWebpieces(), { recursive: true });
    fs.writeFileSync(dotWebpieces('config.json'), JSON.stringify({ experimental: { maxConcurrentBuilds: max } }));
}

/** Write this repo's config into `dir` (build command `build-<name>`) and script its short sha. */
function configure(dir: string, name: string): void {
    const fixture = new RepoConfigFixture();
    const config = fixture.load();
    // webpieces-disable no-any-unknown -- narrowing one nested section
    const commands = config['commands'] as Record<string, Record<string, unknown>>;
    commands['pr-gate']['buildCommand'] = `build-${name}`;
    fixture.writeTo(dir, config);
    feature.git.respond(['-C', dir, 'rev-parse', '--short', 'HEAD'], feature.git.ok('abc1234\n'));
}

/** A primary clone named `<base>` (inside a temp dir) on branch `dean/<name>`. */
function repo(name: string, base = `repo-${name}`): string {
    const dir = path.join(specTempDirs.makeReal('wp-visibility-'), base);
    new CheckoutLayout().primary(dir, `dean/${name}`);
    configure(dir, name);
    return dir;
}

function build(name: string, dir: string = repo(name)): HeldBuild {
    return new HeldBuild(name, dir);
}

async function settle(): Promise<void> {
    for (let i = 0; i < 50; i += 1) await new Promise<void>((resolve: () => void): void => void setImmediate(resolve));
}

async function runPolls(): Promise<void> {
    const polls = feature.timer.getScheduledTasks()
        .filter((t: MockScheduledTask): boolean => t.task.description === 'build-queue poll');
    for (const task of polls) task.run();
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

/** A START row for a build some OTHER process wrote at `ms` — the shape the ledger holds for every build. */
function startRow(id: string, pid: number, ms: number, waitedMs: number | null = null): void {
    fs.mkdirSync(dotWebpieces(), { recursive: true });
    fs.appendFileSync(dotWebpieces('builds.log'),
        `START\tid=${id}\tt=${new Date(ms).toISOString()}\tms=${String(ms)}\tby=review\trepo=/repos/monorepo5\t` +
        `tree=primary\tcwd=/repos/monorepo5\tbranch=dean/old\tpid=${String(pid)}\twp=0.4.1018` +
        `${waitedMs === null ? '' : `\twaited=${String(waitedMs)}`}\n`);
}

async function queueCommand(options: BuildQueueOptions): Promise<string> {
    let text = '';
    await feature.container.get(BuildQueueCommand).run(options, (chunk: string): void => {
        text += chunk;
    });
    return text;
}

async function release(id: string): Promise<string> {
    return queueCommand(new BuildQueueOptions(true, id));
}

async function refusal(id: string): Promise<RuleFailError> {
    const err = await release(id).then((): null => null, (e: unknown): unknown => e);
    expect(err).toBeInstanceOf(RuleFailError);
    return err as RuleFailError;
}

const DAY_MS = 24 * 60 * 60 * 1000;

describe('a recycled pid is not a running build', () => {
    it('a START whose pid now names a process started AFTER the row holds no slot', async () => {
        optIn(1);
        const rowMs = Date.now() - 6 * DAY_MS;
        startRow('f6a6159d-dead-build', 87927, rowMs);
        // pid 87927 is alive — but the kernel gave it to a node process started a minute ago.
        feature.machine.startedAt(87927, Date.now() - 60_000);
        const a = build('a');
        await settle();
        expect(a.started()).toBe(true);
        await a.end();
        expect(a.error).toBeNull();
        expect(await queueCommand(new BuildQueueOptions(false, ''))).not.toContain('f6a6159d-dead-build');
    });

    it('a START whose pid was started before the row IS that build, and still holds its slot', async () => {
        optIn(1);
        const rowMs = Date.now() - 60_000;
        startRow('live-build', 555, rowMs);
        feature.machine.startedAt(555, rowMs - 2_000);
        const a = build('a');
        await settle();
        expect(a.started()).toBe(false);
        expect(fs.readFileSync(dotWebpieces(BUILD_QUEUE_STATUS_FILE), 'utf8')).toContain('id=live-build');
        feature.machine.kill(555);
        await runPolls();
        expect(a.started()).toBe(true);
        await a.end();
    });

    it('a process started within the tolerance after the row (ps rounds to whole seconds) is still that build', async () => {
        optIn(1);
        const rowMs = Date.now() - 60_000;
        startRow('rounded', 556, rowMs);
        feature.machine.startedAt(556, rowMs + PID_START_TOLERANCE_MS);
        const a = build('a');
        await settle();
        expect(a.started()).toBe(false);
        feature.machine.kill(556);
        await runPolls();
        await a.end();
    });

    it('when the OS cannot say when a pid started, an alive pid is live — the behaviour before the fix', async () => {
        optIn(1);
        startRow('unknown-start', 557, Date.now() - 6 * DAY_MS);
        const a = build('a');
        await settle();
        expect(a.started()).toBe(false);
        feature.machine.kill(557);
        await runPolls();
        await a.end();
    });

    it('a queue entry whose pid was recycled is dropped like a dead one', async () => {
        optIn(1);
        feature.timer.setNow(Date.now());
        fs.writeFileSync(dotWebpieces('build-queue.json'), JSON.stringify({
            max: 1,
            running: [{
                id: 'ghost', pid: 23876, by: 'build', repo: '/elsewhere', tree: 'primary', branch: 'x',
                hotfix: false, enqueuedMs: Date.now() - DAY_MS, startedMs: Date.now() - DAY_MS, detail: '',
            }],
            waiting: [],
        }));
        feature.machine.startedAt(23876, Date.now() - 60_000);
        const a = build('a');
        await settle();
        expect(a.started()).toBe(true);
        await a.end();
        expect(fs.readFileSync(dotWebpieces('build-queue.json'), 'utf8')).not.toContain('ghost');
    });
});

describe('pnpm wp-build-queue --release <id>', () => {
    it('closes a dead build with DONE-FAIL exit=137, took/total from its START, and refreshes the status file', async () => {
        optIn(2);
        const rowMs = Date.now() - 10 * 60_000;
        startRow('0cc58687-dead', 23876, rowMs, 90_000);
        // The ledger cannot tell this one from a live build (no start time) until its pid dies.
        feature.machine.kill(23876);
        const text = await release('0cc58687');
        expect(text).toContain('Released 0cc58687-dead: wrote DONE-FAIL (exit=137');
        const done = rowsFor('DONE-FAIL');
        expect(done).toHaveLength(1);
        expect(field(done[0], 'id')).toBe('0cc58687-dead');
        expect(field(done[0], 'exit')).toBe('137');
        expect(field(done[0], 'by')).toBe('review');
        expect(field(done[0], 'reason')).toBe('released');
        const took = Number(field(done[0], 'took'));
        expect(took).toBeGreaterThanOrEqual(10 * 60_000);
        expect(took).toBeLessThan(11 * 60_000);
        expect(Number(field(done[0], 'total'))).toBe(took + 90_000);
        expect(fs.readFileSync(dotWebpieces(BUILD_QUEUE_STATUS_FILE), 'utf8')).toContain('Slots: 0 of 2 busy');
    });

    it('frees the slot a recycled-pid build was holding, and a second release says it is already done', async () => {
        optIn(1);
        const rowMs = Date.now() - DAY_MS;
        startRow('stuck', 87927, rowMs);
        feature.machine.startedAt(87927, Date.now() - 1_000);
        await release('stuck');
        expect(rowsFor('DONE-FAIL')).toHaveLength(1);
        const again = await refusal('stuck');
        expect(again.message).toContain('already has its DONE row');
        expect(rowsFor('DONE-FAIL')).toHaveLength(1);
        const a = build('a');
        await settle();
        expect(a.started()).toBe(true);
        await a.end();
    });

    it('REFUSES a build that is genuinely still running, and writes nothing', async () => {
        optIn(1);
        const rowMs = Date.now() - 60_000;
        startRow('running-now', 4321, rowMs);
        feature.machine.startedAt(4321, rowMs - 500);
        const before = ledger();
        const err = await refusal('running-now');
        expect(err.ruleName).toBe('build-queue-release');
        expect(err.message).toContain('is still running');
        expect(err.message).toContain('pid=4321');
        expect(ledger()).toEqual(before);
    });

    it('says clearly when no build has that id, or the prefix matches several', async () => {
        startRow('abc-one', 11, Date.now());
        startRow('abc-two', 12, Date.now());
        feature.machine.kill(11).kill(12);
        expect((await refusal('zzz')).message).toContain('No build with id zzz has a START row');
        const ambiguous = await refusal('abc');
        expect(ambiguous.message).toContain('matches 2 builds (abc-one, abc-two)');
        expect(rowsFor('DONE-FAIL')).toEqual([]);
    });

    it('says so, instead of claiming the slot is free, when the row could not be written', async () => {
        startRow('readonly', 14, Date.now() - 60_000);
        feature.machine.kill(14);
        fs.chmodSync(dotWebpieces('builds.log'), 0o444);
        const err = await refusal('readonly');
        fs.chmodSync(dotWebpieces('builds.log'), 0o644);
        expect(err.message).toContain('Could not write the DONE-FAIL row for readonly');
        expect(rowsFor('DONE-FAIL')).toEqual([]);
    });

    it('with no --release it writes nothing', async () => {
        startRow('quiet', 13, Date.now());
        feature.machine.kill(13);
        const before = ledger();
        await queueCommand(new BuildQueueOptions(false, ''));
        expect(ledger()).toEqual(before);
    });
});

describe('queue WAIT and BUILD time are two numbers', () => {
    it('running builds show waited and building separately; queued builds show waiting', async () => {
        optIn(1);
        const t0 = 1_800_000_000_000;
        feature.timer.setNow(t0);
        const a = build('a');
        await settle();
        const b = build('b');
        await settle();
        feature.timer.setNow(t0 + 90_000);
        await a.end();
        await runPolls();
        expect(b.started()).toBe(true);
        const c = build('c');
        await settle();
        feature.timer.setNow(t0 + 90_000 + 45_000);

        const text = await queueCommand(new BuildQueueOptions(false, ''));
        expect(text).toContain('branch=dean/b ticket=none stage=build running — waited 1m 30s, building 0m 45s');
        expect(text).toContain('branch=dean/c ticket=none stage=build queued — waiting 0m 45s');
        await b.end();
        await runPolls();
        await c.end();
    });

    it('a build outside the queue shows its build time only', async () => {
        optIn(2);
        startRow('outside', 777, Date.now() - 125_000);
        feature.timer.setNow(Date.now());
        const text = await queueCommand(new BuildQueueOptions(false, ''));
        expect(text).toMatch(/stage=review running — building 2m 0[45]s \(outside the queue\) id=outside/);
    });
});

describe('build processes are named wp-<repo> in Activity Monitor', () => {
    it('runs the build with a node shim first on PATH that execs a hard link named after the repo', async () => {
        const a = build('a', repo('a', 'monorepo6'));
        await settle();
        const bin = dotWebpieces('bin', 'monorepo6');
        expect(feature.machine.hardLinks.map((l): string => `${l.existing} -> ${l.linkPath}`))
            .toEqual([`/opt/mock-node/bin/node -> ${path.join(bin, 'wp-monorepo6')}`]);
        const env = a.env();
        expect((env['PATH'] ?? '').split(path.delimiter)[0]).toBe(bin);
        expect(env['PATH']).toContain(process.env['PATH'] ?? '');
        const shim = path.join(bin, 'node');
        expect(fs.readFileSync(shim, 'utf8')).toContain(`exec '${path.join(bin, 'wp-monorepo6')}' "$@"`);
        expect(fs.statSync(shim).mode & 0o111).not.toBe(0);
        await a.end();
        expect(a.error).toBeNull();
    });

    it('a linked worktree takes the MAIN repo\'s name, so every build of one repo shares it', async () => {
        const root = specTempDirs.makeReal('wp-visibility-wt-');
        const primary = path.join(root, 'mealco-internal-monorepo-nx');
        const worktree = path.join(primary, '.claude', 'worktrees', 'agent-1');
        new CheckoutLayout().primaryWithWorktree(primary, worktree, 'dean/wt');
        configure(worktree, 'wt');
        const w = build('wt', worktree);
        await settle();
        expect(path.basename(feature.machine.hardLinks[0].linkPath)).toBe('wp-mealco-internal-monorepo-nx');
        await w.end();
    });

    it('sanitizes the name and holds it to the 32 characters macOS shows', async () => {
        const a = build('a', repo('a', 'my repo (copy) with a very long name'));
        await settle();
        const name = path.basename(feature.machine.hardLinks[0].linkPath);
        expect(name).toBe('wp-my-repo--copy--with-a-very-lo');
        expect(name.length).toBe(MAX_PROCESS_NAME);
        await a.end();
    });

    it('when the link cannot be made, the build runs as plain node and says so once — it never fails', async () => {
        feature.machine.failHardLinks('EXDEV: cross-device link not permitted');
        const a = build('a', repo('a', 'monorepo6'));
        await settle();
        expect(a.env()['PATH']).toBe(process.env['PATH']);
        await a.end();
        expect(a.error).toBeNull();
        const notices = output.stdout.split('Build processes will show as `node`').length - 1;
        expect(notices).toBe(1);
        expect(output.stdout).toContain('EXDEV');
    });

    it('a PR-gate stage build is named the same way', async () => {
        const dir = repo('r', 'monorepo6');
        feature.processes.respondToShell('build-r', new ScriptedShellRun('ok\n', new ShellTerminationDto(0, null, null)));
        await feature.container.get(BuildAffected).runBuildGate(dir,
            new BuildGateOptions('🛠️  Build gate', 'pnpm wp-review-upsert-pr', 'Build failed.', REVIEW_STAGE,
                QUEUE_PLACE_FIFO, new WorkTicket('none', '')));
        expect((feature.processes.shellEnvs[0]['PATH'] ?? '').startsWith(dotWebpieces('bin', 'monorepo6'))).toBe(true);
    });
});

describe('build processes are named after the TICKET they build for (#1491)', () => {
    const DAY = 24 * 60 * 60 * 1000;

    it('names the processes wp-<tracker>-<number> under ~/.webpieces/bin/<tracker>-<number>/', async () => {
        const a = new HeldBuild('a', repo('a', 'monorepo6'), new WorkTicket('gh', '1491'));
        await settle();
        const bin = dotWebpieces('bin', 'gh-1491');
        expect(feature.machine.hardLinks.map((l): string => l.linkPath)).toEqual([path.join(bin, 'wp-gh-1491')]);
        expect((a.env()['PATH'] ?? '').split(path.delimiter)[0]).toBe(bin);
        await a.end();
        expect(a.error).toBeNull();
    });

    it('records the ticket on the ledger rows, and wp-build-queue shows it', async () => {
        optIn(2);
        const a = new HeldBuild('a', repo('a', 'monorepo6'), new WorkTicket('linear', 'one-5705'));
        await settle();
        expect(rowsFor('START').map((row: string): string => field(row, 'ticket'))).toEqual(['linear-one-5705']);
        expect(rowsFor('QUEUED').map((row: string): string => field(row, 'ticket'))).toEqual(['linear-one-5705']);
        const text = await queueCommand(new BuildQueueOptions(false, ''));
        expect(text).toContain('ticket=linear-one-5705 stage=build running');
        await a.end();
    });

    it('cuts a long ticket name to the 32 characters macOS shows, never ending on a dash', async () => {
        const a = new HeldBuild('a', repo('a', 'monorepo6'), new WorkTicket('sentry', 'abcdefghijklmnopqrstu-vwxyz'));
        await settle();
        const name = path.basename(feature.machine.hardLinks[0].linkPath);
        expect(name).toBe('wp-sentry-abcdefghijklmnopqrstu');
        expect(name.length).toBeLessThanOrEqual(MAX_PROCESS_NAME);
        await a.end();
    });

    it('touches the dir in use and removes sibling dirs untouched for more than 4 days', async () => {
        const now = Date.parse('2026-12-03T12:00:00Z');
        feature.timer.setNow(now);
        const stale = dotWebpieces('bin', 'gh-1');
        const recent = dotWebpieces('bin', 'gh-2');
        const inUse = dotWebpieces('bin', 'gh-1491');
        const loose = dotWebpieces('bin', 'a-file');
        for (const dir of [stale, recent, inUse]) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(stale, 'wp-gh-1'), 'old link');
        fs.writeFileSync(loose, 'not a directory');
        fs.utimesSync(stale, new Date(now - 5 * DAY), new Date(now - 5 * DAY));
        fs.utimesSync(recent, new Date(now - 3 * DAY), new Date(now - 3 * DAY));
        fs.utimesSync(inUse, new Date(now - 30 * DAY), new Date(now - 30 * DAY));
        fs.utimesSync(loose, new Date(now - 30 * DAY), new Date(now - 30 * DAY));

        const a = new HeldBuild('a', repo('a', 'monorepo6'), new WorkTicket('gh', '1491'));
        await settle();

        expect(fs.existsSync(stale)).toBe(false);
        expect(fs.existsSync(recent)).toBe(true);
        expect(fs.existsSync(loose)).toBe(true);
        expect(fs.statSync(inUse).mtimeMs).toBe(now);
        await a.end();
        expect(a.error).toBeNull();
    });

    it('a prune that cannot run never fails the build', async () => {
        const bin = dotWebpieces('bin');
        fs.mkdirSync(path.dirname(bin), { recursive: true });
        fs.writeFileSync(bin, 'bin is a file, so nothing under it can be listed or linked');
        feature.machine.failHardLinks('ENOTDIR: not a directory');
        const a = new HeldBuild('a', repo('a', 'monorepo6'), new WorkTicket('gh', '1491'));
        await settle();
        await a.end();
        expect(a.error).toBeNull();
    });
});
