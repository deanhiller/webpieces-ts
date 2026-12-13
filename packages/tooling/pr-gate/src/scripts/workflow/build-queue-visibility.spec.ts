import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { PID_START_TOLERANCE_MS, RuleFailError } from '@webpieces/rules-config';
import { ShellTerminationDto } from '@webpieces/tooling-common';
import { CheckoutLayout, ScriptedShellRun, specTempDirs } from '@webpieces/tooling-testkit';

import { CapturedOutput, PrGateFeature } from '../../__tests__/feature-harness';
import { BuildAffected, BuildGateOptions, QUEUE_PLACE_FIFO } from './build-affected';
import { BUILD_STAGE, REVIEW_STAGE } from './build-gate-log';
import { MAX_PROCESS_NAME } from '@webpieces/rules-config';
import { RepoConfigFixture } from './repo-config-testkit';
import { BuildQueueCommand, BuildQueueOptions } from '../commands/build-queue-command';
import { WorkTicket } from './work-ticket';
import { QueuePriority } from '../buildd/build-daemon-protocol';

/**
 * ══ BUILD QUEUE VISIBILITY (#1483, on the build daemon since #1495) ═════════════════════════════════
 *
 * Feature tests through the ONE build runner (`BuildAffected`) and `wp-build-queue` (`BuildQueueCommand`),
 * resolved from the shipped container with only the edges mocked: the build command, the clock, the build
 * daemon's socket (an in-memory one, with the REAL daemon running in this process), and the MACHINE — a
 * throwaway HOME, a process table the test edits (dead pids, and when the process holding a pid was
 * STARTED, which is how a recycled pid is staged), and the executable-copy call. No process is started, no file is
 * linked, and no real time passes.
 */

let feature: PrGateFeature;
let output: CapturedOutput;

function namedBin(leaf: string, lib = ''): string {
    const identity = createHash('sha256').update('mock-runtime-v1').update(lib).digest('hex');
    return dotWebpieces('process-names-v2', identity, `wp-${leaf}`, '0', 'bin');
}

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

    constructor(
        readonly name: string,
        readonly dir: string,
        ticket: WorkTicket = new WorkTicket('none', ''),
    ) {
        const started = new Promise<ScriptedShellRun>(
            (resolve: (run: ScriptedShellRun) => void): void => {
                this.finish = resolve;
            },
        );
        feature.processes.respondToShell(`build-${name}`, (): Promise<ScriptedShellRun> => started);
        this.done = feature.container
            .get(BuildAffected)
            .runBuildGate(
                dir,
                new BuildGateOptions(
                    '🛠️  Build gate',
                    'pnpm wp-build',
                    'Build failed.',
                    BUILD_STAGE,
                    QUEUE_PLACE_FIFO,
                    ticket,
                    QueuePriority.NORMAL,
                ),
            )
            .catch((err: Error): void => {
                this.error = err;
            });
    }

    async end(): Promise<void> {
        this.finish(
            new ScriptedShellRun(`${this.name} built\n`, new ShellTerminationDto(0, null, null)),
        );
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
        return feature.processes.shellCalls.findIndex(
            (c): boolean => c.args[0] === `build-${this.name}`,
        );
    }
}

function dotWebpieces(...parts: string[]): string {
    return path.join(feature.machine.homeDir(), '.webpieces', ...parts);
}

function maxBuilds(max: number): void {
    fs.mkdirSync(dotWebpieces(), { recursive: true });
    fs.writeFileSync(dotWebpieces('config.json'), JSON.stringify({ maxConcurrentBuilds: max }));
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
    for (let i = 0; i < 50; i += 1)
        await new Promise<void>((resolve: () => void): void => void setImmediate(resolve));
}

function ledger(): string[] {
    const file = dotWebpieces('builds.log');
    return fs.existsSync(file)
        ? fs
              .readFileSync(file, 'utf8')
              .split('\n')
              .filter((l: string): boolean => l !== '')
        : [];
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
    fs.appendFileSync(
        dotWebpieces('builds.log'),
        `START\tid=${id}\tt=${new Date(ms).toISOString()}\tms=${String(ms)}\tby=review\trepo=/repos/monorepo5\t` +
            `tree=primary\tcwd=/repos/monorepo5\tbranch=dean/old\tpid=${String(pid)}\twp=0.4.1018` +
            `${waitedMs === null ? '' : `\twaited=${String(waitedMs)}`}\n`,
    );
}

async function queueCommand(options: BuildQueueOptions): Promise<string> {
    let text = '';
    await feature.container.get(BuildQueueCommand).run(options, (chunk: string): void => {
        text += chunk;
    });
    return text;
}

async function release(id: string): Promise<string> {
    return queueCommand(new BuildQueueOptions(true, id, false, '', ''));
}

async function refusal(id: string): Promise<RuleFailError> {
    const err = await release(id).then(
        (): null => null,
        (e: unknown): unknown => e,
    );
    expect(err).toBeInstanceOf(RuleFailError);
    return err as RuleFailError;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** `wp-build-queue` with no daemon running lists the LEDGER's live builds — which is where a pid is judged. */
async function ledgerListing(): Promise<string> {
    return queueCommand(new BuildQueueOptions(false, '', false, '', ''));
}

describe('a recycled pid is not a running build', () => {
    it('a START whose pid now names a process started AFTER the row is not listed', async () => {
        startRow('f6a6159d-dead-build', 87927, Date.now() - 6 * DAY_MS);
        // pid 87927 is alive — but the kernel gave it to a node process started a minute ago.
        feature.machine.startedAt(87927, Date.now() - 60_000);
        const text = await ledgerListing();
        expect(text).toContain('No build daemon (wp-buildd) is running');
        expect(text).not.toContain('f6a6159d-dead-build');
    });

    it('a START whose pid was started before the row IS that build, and is listed', async () => {
        const rowMs = Date.now() - 60_000;
        startRow('live-build', 555, rowMs);
        feature.machine.startedAt(555, rowMs - 2_000);
        expect(await ledgerListing()).toContain('id=live-build');
        feature.machine.kill(555);
        expect(await ledgerListing()).not.toContain('id=live-build');
    });

    it('a process started within the tolerance after the row (ps rounds to whole seconds) is still that build', async () => {
        const rowMs = Date.now() - 60_000;
        startRow('rounded', 556, rowMs);
        feature.machine.startedAt(556, rowMs + PID_START_TOLERANCE_MS);
        expect(await ledgerListing()).toContain('id=rounded');
    });

    it('when the OS cannot say when a pid started, an alive pid is live — the behaviour before the fix', async () => {
        startRow('unknown-start', 557, Date.now() - 6 * DAY_MS);
        expect(await ledgerListing()).toContain('id=unknown-start');
    });
});

describe('pnpm wp-build-queue --release <id>', () => {
    it('closes a dead build with DONE-FAIL reason=released and NO exit= (#1508), took/total from its START', async () => {
        const rowMs = Date.now() - 10 * 60_000;
        startRow('0cc58687-dead', 23876, rowMs, 90_000);
        // The ledger cannot tell this one from a live build (no start time) until its pid dies.
        feature.machine.kill(23876);
        const text = await release('0cc58687');
        expect(text).toContain('Released 0cc58687-dead: wrote DONE-FAIL (reason=released');
        const done = rowsFor('DONE-FAIL');
        expect(done).toHaveLength(1);
        expect(field(done[0], 'id')).toBe('0cc58687-dead');
        expect(done[0]).not.toContain('exit=');
        expect(field(done[0], 'by')).toBe('review');
        expect(field(done[0], 'reason')).toBe('released');
        const took = Number(field(done[0], 'took'));
        expect(took).toBeGreaterThanOrEqual(10 * 60_000);
        expect(took).toBeLessThan(11 * 60_000);
        expect(Number(field(done[0], 'total'))).toBe(took + 90_000);
    });

    it('closes a recycled-pid build, a second release says it is already done, and builds still run', async () => {
        maxBuilds(1);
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

    it('says so when the row could not be written', async () => {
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
        await queueCommand(new BuildQueueOptions(false, '', false, '', ''));
        expect(ledger()).toEqual(before);
    });
});

describe('queue WAIT and BUILD time are two numbers', () => {
    it('running builds show waited and building separately; waiting builds show waiting', async () => {
        maxBuilds(1);
        const t0 = 1_800_000_000_000;
        feature.timer.setNow(t0);
        const a = build('a');
        await settle();
        const b = build('b');
        await settle();
        expect(b.started()).toBe(false);
        feature.timer.setNow(t0 + 90_000);
        await a.end();
        await settle();
        expect(b.started()).toBe(true);
        const c = build('c');
        await settle();
        feature.timer.setNow(t0 + 90_000 + 45_000);

        const text = await queueCommand(new BuildQueueOptions(false, '', false, '', ''));
        expect(text).toContain(
            'branch=dean/b ticket=none stage=build — waited 1m 30s, building 0m 45s',
        );
        expect(text).toContain('branch=dean/c ticket=none stage=build — waiting 0m 45s');
        await b.end();
        await settle();
        await c.end();
        expect([a.error, b.error, c.error]).toEqual([null, null, null]);
    });

    it('with no daemon running, a ledger build shows its build time only', async () => {
        startRow('outside', 777, Date.now() - 125_000);
        feature.timer.setNow(Date.now());
        const text = await queueCommand(new BuildQueueOptions(false, '', false, '', ''));
        expect(text).toMatch(/stage=review pid=777 building 2m 0[45]s id=outside/);
    });
});

describe('build processes are named wp-<repo> in Activity Monitor', () => {
    it('runs the build with a node shim first on PATH that execs a independent copy named after the repo', async () => {
        const a = build('a', repo('a', 'monorepo6'));
        await settle();
        const bin = namedBin('monorepo6');
        expect(
            feature.machine.executableCopies.map((l): string => `${l.existing} -> ${l.linkPath}`),
        ).toEqual([`/opt/mock-node/bin/node -> ${path.join(bin, 'wp-monorepo6')}`]);
        const env = a.env();
        expect((env['PATH'] ?? '').split(path.delimiter)[0]).toBe(bin);
        expect(env['PATH']).toContain(process.env['PATH'] ?? '');
        const shim = path.join(bin, 'node');
        expect(fs.readFileSync(shim, 'utf8')).toContain(
            `exec '${path.join(bin, 'wp-monorepo6')}' "$@"`,
        );
        expect(fs.statSync(shim).mode & 0o111).not.toBe(0);
        await a.end();
        expect(a.error).toBeNull();
    });

    it("a linked worktree takes the MAIN repo's name, so every build of one repo shares it", async () => {
        const root = specTempDirs.makeReal('wp-visibility-wt-');
        const primary = path.join(root, 'mealco-internal-monorepo-nx');
        const worktree = path.join(primary, '.claude', 'worktrees', 'agent-1');
        new CheckoutLayout().primaryWithWorktree(primary, worktree, 'dean/wt');
        configure(worktree, 'wt');
        const w = build('wt', worktree);
        await settle();
        expect(path.basename(feature.machine.executableCopies[0].linkPath)).toBe(
            'wp-mealco-internal-monorepo-nx',
        );
        await w.end();
    });

    it('sanitizes the name and holds it to the 32 characters macOS shows', async () => {
        const a = build('a', repo('a', 'my repo (copy) with a very long name'));
        await settle();
        const name = path.basename(feature.machine.executableCopies[0].linkPath);
        expect(name).toBe('wp-my-repo--copy--with-a-very-lo');
        expect(name.length).toBe(MAX_PROCESS_NAME);
        await a.end();
    });

    it('when the link cannot be made, the build runs as plain node and says so once — it never fails', async () => {
        feature.machine.failExecutableCopies('EXDEV: cross-device link not permitted');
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
        feature.processes.respondToShell(
            'build-r',
            new ScriptedShellRun('ok\n', new ShellTerminationDto(0, null, null)),
        );
        await feature.container
            .get(BuildAffected)
            .runBuildGate(
                dir,
                new BuildGateOptions(
                    '🛠️  Build gate',
                    'pnpm wp-review-upsert-pr',
                    'Build failed.',
                    REVIEW_STAGE,
                    QUEUE_PLACE_FIFO,
                    new WorkTicket('none', ''),
                    QueuePriority.NORMAL,
                ),
            );
        expect(
            (feature.processes.shellEnvs[0]['PATH'] ?? '').startsWith(namedBin('monorepo6')),
        ).toBe(true);
    });
});

describe('build processes are named after the TICKET they build for (#1491)', () => {
    const DAY = 24 * 60 * 60 * 1000;

    it('names the processes wp-<tracker>-<number> under ~/.webpieces/bin/<tracker>-<number>/', async () => {
        const a = new HeldBuild('a', repo('a', 'monorepo6'), new WorkTicket('gh', '1491'));
        await settle();
        const bin = namedBin('gh-1491');
        expect(feature.machine.executableCopies.map((l): string => l.linkPath)).toEqual([
            path.join(bin, 'wp-gh-1491'),
        ]);
        expect((a.env()['PATH'] ?? '').split(path.delimiter)[0]).toBe(bin);
        await a.end();
        expect(a.error).toBeNull();
    });

    it('records the ticket on the ledger rows, and wp-build-queue shows it', async () => {
        maxBuilds(1);
        const a = new HeldBuild('a', repo('a', 'monorepo6'), new WorkTicket('linear', 'one-5705'));
        await settle();
        // b WAITS for the build daemon (one slot), so it writes a QUEUED row too — both carry the ticket.
        const b = new HeldBuild('b', repo('b', 'monorepo7'), new WorkTicket('gh', '1491'));
        await settle();
        expect(rowsFor('START').map((row: string): string => field(row, 'ticket'))).toEqual([
            'linear-one-5705',
        ]);
        expect(rowsFor('QUEUED').map((row: string): string => field(row, 'ticket'))).toEqual([
            'gh-1491',
        ]);
        const text = await queueCommand(new BuildQueueOptions(false, '', false, '', ''));
        expect(text).toContain('ticket=linear-one-5705 stage=build — waited');
        expect(text).toContain('ticket=gh-1491 stage=build — waiting');
        await a.end();
        await settle();
        await b.end();
    });

    it('cuts a long ticket name to the 32 characters macOS shows, never ending on a dash', async () => {
        const a = new HeldBuild(
            'a',
            repo('a', 'monorepo6'),
            new WorkTicket('sentry', 'abcdefghijklmnopqrstu-vwxyz'),
        );
        await settle();
        const name = path.basename(feature.machine.executableCopies[0].linkPath);
        expect(name).toBe('wp-sentry-abcdefghijklmnopqrstu');
        expect(name.length).toBeLessThanOrEqual(MAX_PROCESS_NAME);
        await a.end();
    });

    it('reclaims aged inactive entries but retains descendants and unknown inspection (#1556)', async () => {
        const now = Date.now();
        feature.timer.setNow(now - 6 * DAY);
        feature.machine.setPid(100).startedAt(100, now - 10 * DAY);
        const old = new HeldBuild('old', repo('old', 'monorepo6'), new WorkTicket('gh', '1'));
        await settle();
        const oldBin = (old.env()['PATH'] ?? '').split(path.delimiter)[0];
        await old.end();
        feature.machine.kill(100).setPid(200).startedAt(200, now);
        feature.timer.setNow(now);
        // The provisioner exited, but an orphan descendant still executes the immutable old runtime.
        feature.machine.referencesNow(oldBin);
        const live = new HeldBuild('live', repo('live', 'monorepo6'), new WorkTicket('gh', '2'));
        await settle();
        expect(fs.existsSync(path.join(oldBin, 'wp-gh-1'))).toBe(true);
        await live.end();
        feature.machine.referencesNow(null);
        const unknown = new HeldBuild(
            'unknown',
            repo('unknown', 'monorepo6'),
            new WorkTicket('gh', '3'),
        );
        await settle();
        expect(fs.existsSync(path.join(oldBin, 'wp-gh-1'))).toBe(true);
        await unknown.end();
        feature.machine.referencesNow('');
        feature.timer.setNow(now + 5 * DAY);
        const clean = new HeldBuild('clean', repo('clean', 'monorepo6'), new WorkTicket('gh', '4'));
        await settle();
        expect(fs.existsSync(oldBin)).toBe(false);
        await clean.end();
    });

    it('a prune that cannot run never fails the build', async () => {
        const bin = dotWebpieces('bin');
        fs.mkdirSync(path.dirname(bin), { recursive: true });
        fs.writeFileSync(bin, 'bin is a file, so nothing under it can be listed or linked');
        feature.machine.failExecutableCopies('ENOTDIR: not a directory');
        const a = new HeldBuild('a', repo('a', 'monorepo6'), new WorkTicket('gh', '1491'));
        await settle();
        await a.end();
        expect(a.error).toBeNull();
    });
});

describe('a Homebrew (split) node still runs as wp-<leaf> from ~/.webpieces/bin (#1513)', () => {
    // Homebrew's `bin/node` is a symlink into Cellar; the real binary loads `@loader_path/../lib/libnode.*.dylib`.
    const CELLAR = '/opt/homebrew/Cellar/node@22/22.11.0';
    const OTHER_CELLAR = '/opt/homebrew/Cellar/node@20/20.18.0';

    function homebrewNode(): void {
        feature.machine
            .nodeAt('/opt/homebrew/bin/node')
            .resolves('/opt/homebrew/bin/node', `${CELLAR}/bin/node`)
            .dirHolds(`${CELLAR}/lib`, ['libnode.127.dylib', 'node_modules']);
    }

    function notices(): number {
        return output.stdout.split('Build processes will show as `node`').length - 1;
    }

    it('a self-contained node: no lib symlink is made, and the build runs as wp-<leaf>', async () => {
        feature.machine.dirHolds('/opt/mock-node/lib', ['node_modules']);
        const a = new HeldBuild('a', repo('a', 'monorepo6'), new WorkTicket('gh', '1513'));
        await settle();
        expect([...feature.machine.symlinks.keys()]).toEqual([]);
        expect((a.env()['PATH'] ?? '').split(path.delimiter)[0]).toBe(namedBin('gh-1513'));
        await a.end();
        expect(notices()).toBe(0);
    });

    it('links the REAL Cellar binary and points ~/.webpieces/bin/lib at its lib, then runs as wp-<leaf>', async () => {
        homebrewNode();
        const a = new HeldBuild('a', repo('a', 'monorepo6'), new WorkTicket('gh', '1513'));
        await settle();
        const bin = namedBin('gh-1513', `${CELLAR}/lib`);
        expect(
            feature.machine.executableCopies.map((l): string => `${l.existing} -> ${l.linkPath}`),
        ).toEqual([`${CELLAR}/bin/node -> ${path.join(bin, 'wp-gh-1513')}`]);
        expect(Object.fromEntries(feature.machine.symlinks)).toEqual({
            [path.join(path.dirname(namedBin('gh-1513', `${CELLAR}/lib`)), 'lib')]: `${CELLAR}/lib`,
        });
        expect(feature.machine.startChecks).toEqual([path.join(bin, 'wp-gh-1513')]);
        expect((a.env()['PATH'] ?? '').split(path.delimiter)[0]).toBe(bin);
        await a.end();
        expect(a.error).toBeNull();
        expect(notices()).toBe(0);
    });

    it('repoints a lib symlink whose old node is gone (a brew upgrade removed it)', async () => {
        homebrewNode();
        feature.machine.symlinkAt(
            path.join(path.dirname(namedBin('gh-1513', `${CELLAR}/lib`)), 'lib'),
            '/opt/homebrew/Cellar/node@22/22.9.0/lib',
        );
        const a = new HeldBuild('a', repo('a', 'monorepo6'), new WorkTicket('gh', '1513'));
        await settle();
        expect(
            feature.machine.symlinks.get(
                path.join(path.dirname(namedBin('gh-1513', `${CELLAR}/lib`)), 'lib'),
            ),
        ).toBe(`${CELLAR}/lib`);
        expect((a.env()['PATH'] ?? '').split(path.delimiter)[0]).toBe(
            namedBin('gh-1513', `${CELLAR}/lib`),
        );
        await a.end();
        expect(notices()).toBe(0);
    });

    it('a different Homebrew library gets its own immutable namespace', async () => {
        homebrewNode();
        const a = new HeldBuild('a', repo('a', 'monorepo6'), new WorkTicket('gh', '1513'));
        await settle();
        const oldBin = (a.env()['PATH'] ?? '').split(path.delimiter)[0];
        feature.machine
            .nodeAt(`${OTHER_CELLAR}/bin/node`)
            .dirHolds(`${OTHER_CELLAR}/lib`, ['libnode.115.dylib']);
        const b = new HeldBuild('b', repo('b', 'monorepo6'), new WorkTicket('gh', '1513'));
        await settle();
        const newBin = (b.env()['PATH'] ?? '').split(path.delimiter)[0];
        expect(newBin).not.toBe(oldBin);
        expect(feature.machine.symlinks.get(path.join(path.dirname(oldBin), 'lib'))).toBe(
            `${CELLAR}/lib`,
        );
        expect(feature.machine.symlinks.get(path.join(path.dirname(newBin), 'lib'))).toBe(
            `${OTHER_CELLAR}/lib`,
        );
        await a.end();
        await b.end();
    });

    it('the lib symlink cannot be made: plain node, one notice, the build still runs', async () => {
        homebrewNode();
        feature.machine.failSymlinks('EACCES: permission denied');
        const a = new HeldBuild('a', repo('a', 'monorepo6'), new WorkTicket('gh', '1513'));
        await settle();
        expect(a.env()['PATH']).toBe(process.env['PATH']);
        await a.end();
        expect(a.error).toBeNull();
        expect(notices()).toBe(1);
        expect(output.stdout).toContain('EACCES');
    });

    it('the linked node does not start: plain node, one notice, the build still runs', async () => {
        homebrewNode();
        feature.machine.failNodeStarts('dyld[123]: Library not loaded: @rpath/libnode.127.dylib');
        const a = new HeldBuild('a', repo('a', 'monorepo6'), new WorkTicket('gh', '1513'));
        await settle();
        expect(a.env()['PATH']).toBe(process.env['PATH']);
        await a.end();
        expect(a.error).toBeNull();
        expect(notices()).toBe(1);
        expect(output.stdout).toContain('does not start (dyld[123]: Library not loaded');
    });
});
