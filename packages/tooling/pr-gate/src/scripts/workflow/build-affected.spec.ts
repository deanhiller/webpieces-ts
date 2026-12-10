import { ScriptedShellRun, specTempDirs } from '@webpieces/tooling-testkit';
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { PrGateFeature } from '../../__tests__/feature-harness';
import { BranchIdentity } from '@webpieces/repo-workflow-core';
import { CliExitError } from '@webpieces/rules-config';
import { toError } from '@webpieces/tooling-common/to-error';
import { BuildAffected, BuildGateOptions, QUEUE_PLACE_FIFO } from './build-affected';
import { BuildGateLog, REVIEW_STAGE } from './build-gate-log';
import { GateLogFile } from './gate-log-file';
import { StageOutputLog } from './stage-output-log';
import { RepoConfigFixture } from './repo-config-testkit';
import { WorkTicket } from './work-ticket';
import { QueuePriority } from '../buildd/build-daemon-protocol';

const dirs: string[] = [];
let written = '';
let feature: PrGateFeature;
/**
 * The throwaway HOME this test's ledger writes `.webpieces/builds.log` under — the mock machine's, which the
 * REAL `BuildsLog` (and the in-process build daemon every build now goes through, #1495) both use, so no
 * spec ever appends a row to the developer's own `~/.webpieces/builds.log`.
 */
let ledgerHome = '';

beforeEach(async () => {
    feature = await PrGateFeature.create();
    ledgerHome = feature.machine.homeDir();
});

afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
    written = '';
});

/**
 * A checkout on `dean/gate` carrying THIS repo's own webpieces.config.json (see RepoConfigFixture), with
 * `buildCommand` swapped for `command`. Using the real config means the spec faces the same validator
 * the tool really faces. The branch is read from `.git/HEAD` on disk; git's short sha and the build
 * command itself are SCRIPTED (#1381) — `run` is what the build writes into its log and how it ends.
 */
function repoWithBuild(command: string, run: ScriptedShellRun = feature.processes.exited(0)): string {
    const dir = specTempDirs.makeReal('wp-buildgate-');
    dirs.push(dir);
    const fixture = new RepoConfigFixture();
    const config = fixture.load();
    // webpieces-disable no-any-unknown -- narrowing one nested section
    const commands = config['commands'] as Record<string, Record<string, unknown>>;
    commands['pr-gate']['buildCommand'] = command;
    fixture.writeTo(dir, config);
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/dean/gate\n');
    feature.git.respond(['-C', dir, 'rev-parse', '--short', 'HEAD'], feature.git.ok('abc1234\n'));
    feature.processes.respondToShell(command, run);
    return dir;
}

/** The one DONE row the gate wrote to this test's machine ledger. */
function doneRow(): string[] {
    const rows = fs.readFileSync(path.join(ledgerHome, '.webpieces', 'builds.log'), 'utf8').split('\n');
    const done = rows.filter((row: string): boolean => row.startsWith('DONE-'));
    expect(done).toHaveLength(1);
    return done[0].split('\t');
}

function buildLog(): BuildGateLog {
    return feature.container.get(BuildGateLog);
}

function gate(): BuildAffected {
    return feature.container.get(BuildAffected);
}

function opts(): BuildGateOptions {
    return new BuildGateOptions('🛠️  Build gate', 'pnpm wp-review-upsert-pr', 'Build failed — nothing was briefed.', REVIEW_STAGE, QUEUE_PLACE_FIFO,
        new WorkTicket('gh', '1491'), QueuePriority.NORMAL);
}

/** Swallow the gate's own stdout so the suite output stays readable, and keep what it wrote. */
async function captureStdout(body: () => Promise<void>): Promise<void> {
    const real = process.stdout.write.bind(process.stdout);
    // webpieces-disable no-any-unknown -- matching node's overloaded write signature for a test double
    process.stdout.write = ((chunk: string): boolean => {
        written += chunk;
        return true;
    }) as typeof process.stdout.write;
    // webpieces-disable no-unmanaged-exceptions -- chokepoint: stdout MUST be restored even when the gate throws
    // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
    try {
        await body();
    } finally {
        process.stdout.write = real;
    }
}

async function runExpectingFailure(affected: BuildAffected, dir: string): Promise<CliExitError> {
    let caught: CliExitError | null = null;
    await captureStdout(async (): Promise<void> => {
        // webpieces-disable no-unmanaged-exceptions -- chokepoint: the CliExitError IS the assertion subject
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            await affected.runBuildGate(dir, opts());
        } catch (err: unknown) {
            const error = toError(err);
            caught = error as CliExitError;
        }
    });
    if (caught === null) throw new Error('the build gate was expected to fail and did not');
    return caught;
}

/**
 * ══ CAPTURING IS NOT OPTIONAL ══════════════════════════════════════════════════════════════════════
 *
 * It used to be, behind `experimental.buildGateLogCapture` in the machine-local
 * `~/.webpieces/config.json` — a file essentially nobody has, so essentially every build streamed to
 * the terminal and every failure said "run this command again yourself". Both halves of that were the
 * problem: the flood is why agents piped these commands (and a pipe withholds every byte until exit,
 * so the 600s watchdog killed the build), and the rebuild instruction is the single most expensive
 * thing an agent can be told.
 *
 * There is now ONE path. Every build the gate runs writes its full output to a file, prints a
 * heartbeat, and hands back a pointer. These cases pin that there is no second behaviour to select.
 */
describe('the build gate always captures, whatever is on the machine', () => {
    it('on FAILURE hands back the pointer at the log, and the log holds the real output', async () => {
        const dir = repoWithBuild('echo TS2554-somewhere 1>&2; exit 4', feature.processes.exited(4, 'TS2554-somewhere\n'));
        const err = await runExpectingFailure(gate(), dir);
        expect(err.exitCode).toBe(4);

        const logPath = await buildLog().existingLogFor(dir, REVIEW_STAGE);
        expect(logPath).not.toBe('');
        expect(fs.readFileSync(logPath, 'utf8')).toContain('TS2554-somewhere');

        expect(err.message).toContain('Build failed — nothing was briefed.');
        expect(err.message).toContain('Build Failed: echo TS2554-somewhere 1>&2; exit 4');
        expect(err.message).toContain(`FullLog : ${logPath}`);
        expect(err.message).toContain('If you do not see failures in that log, report that to the user and stop.');
        // The point of the whole feature: it must NOT tell the agent to build again.
        expect(err.message).not.toContain('Run THIS exact command to reproduce');
    });

    it('names the command to re-run AFTER the fix, which is the stage rather than the build', async () => {
        const dir = repoWithBuild('exit 4', feature.processes.exited(4));
        const err = await runExpectingFailure(gate(), dir);
        expect(err.message).toContain('re-run pnpm wp-review-upsert-pr');
    });

    it('keeps a termination signal in the failure output instead of only reporting generic exit 1', async () => {
        const dir = repoWithBuild('kill -TERM $$', feature.processes.killed('SIGTERM'));
        const err = await runExpectingFailure(gate(), dir);
        expect(err.exitCode).toBe(1);
        expect(err.message).toContain('Build process termination: exit code null; signal SIGTERM; reason signal.');
        expect(fs.readFileSync((await buildLog().existingLogFor(dir, REVIEW_STAGE)), 'utf8')).toContain('Build process termination: exit code null; signal SIGTERM; reason signal.');
    });

    it('on SUCCESS says so and names the log, rather than reprinting the build', async () => {
        const dir = repoWithBuild('echo compiling', feature.processes.exited(0, 'compiling\n'));
        await captureStdout(async (): Promise<void> => {
            await gate().runBuildGate(dir, opts());
        });
        expect(written).toContain('🛠️  Build gate: echo compiling');
        expect(written).toContain('Build success');
        expect(written).toContain(`FullLog : ${(await buildLog().existingLogFor(dir, REVIEW_STAGE))}`);
        // Streaming the build to the console is exactly what made an agent re-run it; it must not happen.
        // The command is ANNOUNCED (`…: echo compiling`), so the test is that no line IS the build's output.
        expect(written.split('\n')).not.toContain('compiling');
        expect(fs.readFileSync((await buildLog().existingLogFor(dir, REVIEW_STAGE)), 'utf8')).toContain('compiling');
    });

    // There is no `alwaysCapture` flag to pass any more, and no home-config key to read: a repo with no
    // `~/.webpieces` anywhere still gets a log. Asserted through the FILE rather than through a getter,
    // because the file is the contract.
    it('writes the log for a repo whose machine has no ~/.webpieces/config.json', async () => {
        const dir = repoWithBuild('echo compiling', feature.processes.exited(0, 'compiling\n'));
        await captureStdout(async (): Promise<void> => {
            await gate().runBuildGate(dir, opts());
        });
        expect((await buildLog().existingLogFor(dir, REVIEW_STAGE))).not.toBe('');
    });
});

/**
 * ══ A FAILED CHECK IS NOT AN INTERRUPT (#1480) ═════════════════════════════════════════════════════
 *
 * Measured: `nx affected` exits 130 — the shell's SIGINT number — on an ordinary red build whenever a
 * failed task leaves a dependent task unrun, and pnpm and sh pass it through. The ledger recorded those as
 * `DONE-FAIL exit=130`, and a reader concluded six builds had been Ctrl-C'd. The row must say which it was.
 */
describe('the machine ledger tells a failed check from an interrupt', () => {
    const NX_RED_SUMMARY =
        ' NX   Running target ci for 3 projects failed\n\n' +
        'Tasks not run because their dependencies failed or --nx-bail=true:\n\n- b:ci\n\n' +
        'Failed tasks:\n\n- a:ci\n';

    /**
     * #1541, the third recurrence: #1480 added `reason=tasks-failed` but every surface still PRINTED 130, and
     * the number won. Now no surface the gate writes may show 130 (or an interruption) for a failed check:
     * the CLI's exit status, the `Build Failed:` banner, the console, the FullLog and the ledger row all read
     * 1. nx's own 130 survives only as the ledger's `rawExit=` diagnostic.
     */
    it('renders nx exiting 130 on a failed task as a FAILED build with code 1 on every surface', async () => {
        const dir = repoWithBuild('pnpm wp-ci', feature.processes.exited(130, NX_RED_SUMMARY));
        const err = await runExpectingFailure(gate(), dir);
        expect(err.exitCode).toBe(1);
        expect(err.message).toContain('Build Failed: pnpm wp-ci');
        expect(err.message).toContain('Build process termination: exit code 1; signal none; reason tasks-failed.');
        const fullLog = fs.readFileSync(await buildLog().existingLogFor(dir, REVIEW_STAGE), 'utf8');
        const row = doneRow();
        expect(row[0]).toBe('DONE-FAIL');
        expect(row).toEqual(expect.arrayContaining(['exit=1', 'rawExit=130', 'reason=tasks-failed']));
        expect(row.some((field: string): boolean => field.startsWith('signal='))).toBe(false);
        // The only 130 anywhere is the explicitly-named diagnostic field.
        const ledgerWithoutDiagnostic = row.filter((field: string): boolean => field !== 'rawExit=130').join('\t');
        for (const surface of [err.message, written, fullLog, ledgerWithoutDiagnostic]) {
            expect(surface).not.toMatch(/\b130\b/);
            expect(surface).not.toMatch(/interrupt|killed|cancel|SIGINT/i);
        }
    });

    it('still records a real SIGINT as interrupted: signal=SIGINT, reason=signal, no rawExit', async () => {
        const dir = repoWithBuild('pnpm wp-ci', feature.processes.killed('SIGINT'));
        const err = await runExpectingFailure(gate(), dir);
        expect(err.exitCode).toBe(1);
        expect(err.message).toContain('Build process termination: exit code null; signal SIGINT; reason signal.');
        const row = doneRow();
        expect(row).toEqual(expect.arrayContaining(['DONE-FAIL', 'exit=null', 'signal=SIGINT', 'reason=signal']));
        expect(row.some((field: string): boolean => field.startsWith('rawExit='))).toBe(false);
    });

    it('does not claim a failed check when the log has no Failed tasks block', async () => {
        const dir = repoWithBuild('pnpm wp-ci', feature.processes.exited(130, 'something exited 130 by itself\n'));
        await runExpectingFailure(gate(), dir);
        expect(doneRow()).toEqual(expect.arrayContaining(['exit=130', 'reason=exit-code']));
    });

    it('writes DONE-SUCCESS with no reason on a green build', async () => {
        const dir = repoWithBuild('pnpm wp-ci', feature.processes.exited(0, 'ok\n'));
        await captureStdout(async (): Promise<void> => {
            await gate().runBuildGate(dir, opts());
        });
        const row = doneRow();
        expect(row[0]).toBe('DONE-SUCCESS');
        expect(row.some((field: string): boolean => field.startsWith('reason='))).toBe(false);
    });
});

describe('BuildGateOptions', () => {
    // No default for `stage`: a default would silently let two stages share one log file.
    it('requires a stage', async () => {
        expect(opts().stage).toBe(REVIEW_STAGE);
    });
});

describe('hotfix build selection', () => {
    it('replaces the configured full gate with affected hotfix-ci', async () => {
        const dir = repoWithBuild('pnpm nx affected --target=ci --base=origin/main');
        const affected = gate();
        const previousOverride = process.env['WEBPIECES_BRANCH'];
        const previousPrBranch = process.env['GITHUB_HEAD_REF'];
        process.env['WEBPIECES_BRANCH'] = 'dean/hotfix/urgent';
        delete process.env['GITHUB_HEAD_REF'];
        expect(affected.resolveBuildCommand(dir)).toContain('--target=hotfix-ci');
        if (previousOverride === undefined) delete process.env['WEBPIECES_BRANCH'];
        else process.env['WEBPIECES_BRANCH'] = previousOverride;
        if (previousPrBranch === undefined) delete process.env['GITHUB_HEAD_REF'];
        else process.env['GITHUB_HEAD_REF'] = previousPrBranch;
    });
});
