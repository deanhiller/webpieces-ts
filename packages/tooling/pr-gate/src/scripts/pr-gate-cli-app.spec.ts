import 'reflect-metadata';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RepoRootFinder } from '@webpieces/rules-config';

import { PrGateApp } from './pr-gate-app';
import { PrGateContainer } from './pr-gate-container';
import { BuildAffected } from './workflow/build-affected';
import { PrGateCliApp } from './pr-gate-cli-app';
import {
    PrGateCliExit,
    PrGateCliInvocation,
    PrGateCliOutput,
    PrGateCliStdin,
} from './pr-gate-cli-invocation';

class CannedStdin extends PrGateCliStdin {
    constructor(private readonly bytes: string = '{"status":"green"}') {
        super();
    }
    override read(): string {
        return this.bytes;
    }
}

class CapturedOutput extends PrGateCliOutput {
    bytes: string = '';
    override write(bytes: string): void {
        this.bytes += bytes;
    }
}

class RecordedExit extends PrGateCliExit {
    code: number | null = null;
    override exit(code: number): void {
        this.code = code;
    }
}

class RunResult {
    constructor(
        readonly stdout: CapturedOutput,
        readonly stderr: CapturedOutput,
        readonly exit: RecordedExit,
    ) {}
}

class CliFeatureDriver {
    async run(
        binName: string,
        argv: string[] = [],
        stdin: string = '{"status":"green"}',
    ): Promise<RunResult> {
        const stdout = new CapturedOutput();
        const stderr = new CapturedOutput();
        const exit = new RecordedExit();
        const container = new PrGateContainer().create();
        await container
            .get(PrGateCliApp)
            .run(
                new PrGateCliInvocation(
                    binName,
                    argv,
                    '/fixture/repo',
                    new CannedStdin(stdin),
                    stdout,
                    stderr,
                    exit,
                ),
            );
        return new RunResult(stdout, stderr, exit);
    }
}

const driver = new CliFeatureDriver();

afterEach(() => vi.restoreAllMocks());

describe('PrGateCliApp — published command boundary', () => {
    const noArgCommands = [
        ['wp-start-upsert-pr', 'startUpsertPr'],
        ['wp-start-update', 'startUpdate'],
        ['wp-finish-update', 'finishUpdate'],
        ['wp-sync-main', 'syncMain'],
        ['wp-check-pr', 'checkPr'],
        ['wp-await-reviews', 'awaitReviews'],
    ] as const;

    // Every command that BUILDS takes the ticket it builds for (#1491).
    const ticketCommands = [
        ['wp-finish-upsert-pr', 'finishUpsertPr'],
        ['wp-human-post-pr', 'humanPostPr'],
        ['wp-upsert-hotfix-pr', 'upsertHotfixPr'],
        ['wp-review-upsert-pr', 'reviewUpsertPr'],
    ] as const;

    it.each(ticketCommands)(
        'routes %s <tracker> <number> to PrGateApp.%s with the sanitized ticket',
        async (binName: string, method: keyof PrGateApp): Promise<void> => {
            const call = vi.spyOn(PrGateApp.prototype, method).mockResolvedValue(undefined);
            const result = await driver.run(binName, ['GH', '1491']);
            expect(result.exit.code).toBeNull();
            expect(call.mock.calls[0][0]).toMatchObject({ tracker: 'gh', id: '1491', label: 'gh-1491' });
        },
    );

    it.each([...ticketCommands, ['wp-build', 'build'], ['wp-build-push-dev', 'buildPushDev']] as const)(
        '%s with no ticket refuses BEFORE anything runs, naming the exact lines to type',
        async (binName: string, method: keyof PrGateApp): Promise<void> => {
            const call = vi.spyOn(PrGateApp.prototype, method).mockResolvedValue(undefined);
            const result = await driver.run(binName);
            expect(call).not.toHaveBeenCalled();
            expect(result.exit.code).toBe(1);
            expect(result.stderr.bytes).toContain(`pnpm ${binName} gh 1491`);
            expect(result.stderr.bytes).toContain(`pnpm ${binName} linear ONE-5705`);
            expect(result.stderr.bytes).toContain(`pnpm ${binName} none`);
            expect(result.stderr.bytes).toContain('Fix Option 1');
        },
    );

    it('accepts any tracker token, and `none` alone; refuses a lone tracker, `none` with a number, and a third arg',
        async (): Promise<void> => {
            const call = vi.spyOn(PrGateApp.prototype, 'reviewUpsertPr').mockResolvedValue(undefined);
            expect((await driver.run('wp-review-upsert-pr', ['sentry', 'LANG-6D'])).exit.code).toBeNull();
            expect(call.mock.calls[0][0]).toMatchObject({ label: 'sentry-lang-6d', args: 'sentry lang-6d' });
            expect((await driver.run('wp-review-upsert-pr', ['none'])).exit.code).toBeNull();
            expect(call.mock.calls[1][0]).toMatchObject({ tracker: 'none', label: 'none' });
            expect((await driver.run('wp-review-upsert-pr', ['gh'])).exit.code).toBe(1);
            expect((await driver.run('wp-review-upsert-pr', ['none', '12'])).exit.code).toBe(1);
            expect((await driver.run('wp-review-upsert-pr', ['gh', '1', 'extra'])).exit.code).toBe(2);
            expect(call).toHaveBeenCalledTimes(2);
        });

    it('shows the ticket arguments in --help', async (): Promise<void> => {
        const result = await driver.run('wp-review-upsert-pr', ['--help']);
        expect(result.stdout.bytes).toContain('Usage:  pnpm wp-review-upsert-pr <tracker> <number>');
        expect(result.exit.code).toBe(0);
    });

    it.each(noArgCommands)(
        'routes %s through the real container to PrGateApp.%s',
        async (binName: string, method: keyof PrGateApp): Promise<void> => {
            const call = vi.spyOn(PrGateApp.prototype, method).mockResolvedValue(undefined);
            const result = await driver.run(binName);
            expect(call).toHaveBeenCalledOnce();
            expect(result.exit.code).toBeNull();
        },
    );

    it('routes recovery dry-run and apply flags through the published command boundary', async (): Promise<void> => {
        const call = vi.spyOn(PrGateApp.prototype, 'recoverReview').mockResolvedValue(undefined);
        const result = await driver.run('wp-recover-review', ['--from', '/original/dean-feature', '--pr', '42', '--apply']);
        expect(result.exit.code).toBeNull();
        expect(call.mock.calls[0][0]).toMatchObject({ source: '/original/dean-feature', pr: '42', apply: true, cwd: '/fixture/repo' });
        await driver.run('wp-recover-review', ['--from', '/original/dean-feature', '--pr', '42']);
        expect(call.mock.calls[1][0].apply).toBe(false);
    });

    it('routes wp-start-push-dev to PrGateApp.startPushDev, with no flags', async (): Promise<void> => {
        const call = vi.spyOn(PrGateApp.prototype, 'startPushDev').mockResolvedValue(undefined);
        const result = await driver.run('wp-start-push-dev');
        expect(call).toHaveBeenCalledOnce();
        expect(result.exit.code).toBeNull();
    });

    it('parses wp-build --priority HIGH, and NORMAL when it is absent (#1508)', async (): Promise<void> => {
        const call = vi.spyOn(PrGateApp.prototype, 'build').mockResolvedValue(undefined);
        await driver.run('wp-build', ['linear', 'ONE-5705', '--priority', 'high']);
        expect(call.mock.calls[0][0].priority).toBe('HIGH');
        expect(call.mock.calls[0][0].ticket.label).toBe('linear-one-5705');
        await driver.run('wp-build', ['linear', 'ONE-5705']);
        expect(call.mock.calls[1][0].priority).toBe('NORMAL');
    });

    it('passes everything after -- to wp-build as the scoped command, verbatim (#1577)', async (): Promise<void> => {
        const call = vi.spyOn(PrGateApp.prototype, 'build').mockResolvedValue(undefined);
        const result = await driver.run('wp-build', ['gh', '1577', '--', 'nx', 'run', 'a:ci', '--help']);
        expect(result.exit.code).toBeNull();
        expect(call.mock.calls[0][0].scopedCommand).toEqual(['nx', 'run', 'a:ci', '--help']);
        await driver.run('wp-build', ['gh', '1577']);
        expect(call.mock.calls[1][0].scopedCommand).toEqual([]);
    });

    it('refuses a misspelled --priority, and the deleted --force, without building (#1508)', async (): Promise<void> => {
        const call = vi.spyOn(PrGateApp.prototype, 'build').mockResolvedValue(undefined);
        const typo = await driver.run('wp-build', ['gh', '1508', '--priority', 'URGENT']);
        expect(typo.exit.code).toBe(1);
        expect(typo.stderr.bytes).toContain('`--priority` takes NORMAL, HIGH, HOTFIX or EMERGENCY, not "URGENT"');
        const force = await driver.run('wp-build', ['gh', '1508', '--force']);
        expect(force.exit.code).not.toBeNull();
        expect(call).not.toHaveBeenCalled();
    });

    it('drives wp-build through the real application and replaces only the build-process boundary', async (): Promise<void> => {
        vi.spyOn(RepoRootFinder.prototype, 'resolveRepoRoot').mockReturnValue('/fixture/repo');
        const build = vi
            .spyOn(BuildAffected.prototype, 'runBuildGate')
            .mockResolvedValue(undefined);

        const result = await driver.run('wp-build', ['gh', '1491']);

        expect(build).toHaveBeenCalledOnce();
        expect(build.mock.calls[0][0]).toBe('/fixture/repo');
        expect(build.mock.calls[0][1]).toMatchObject({
            rerunCommand: 'pnpm wp-build gh 1491',
            stage: 'build',
            priority: 'NORMAL',
        });
        expect(result.exit.code).toBeNull();
    });

    it('parses cleanup selections without touching process argv', async (): Promise<void> => {
        const call = vi.spyOn(PrGateApp.prototype, 'cleanup').mockResolvedValue(undefined);
        await driver.run('wp-cleanup', [
            '--report',
            '--delete-branches=1,3',
            '--delete-worktrees=none',
        ]);
        const options = call.mock.calls[0][0];
        expect(options.report).toBe(true);
        expect(options.branches.numbers).toEqual([1, 3]);
        expect(options.worktrees.mode).toBe('none');
    });

    it('parses wp-land-pr --pr', async (): Promise<void> => {
        const call = vi.spyOn(PrGateApp.prototype, 'landPr').mockResolvedValue(undefined);
        await driver.run('wp-land-pr', ['--pr', '123']);
        expect(call.mock.calls[0][0].prNumber).toBe('123');
    });

    it('parses every wp-finish-push-dev flag', async (): Promise<void> => {
        const call = vi.spyOn(PrGateApp.prototype, 'finishPushDev').mockResolvedValue(undefined);
        await driver.run('wp-finish-push-dev', ['--list', '--remove']);
        expect(call.mock.calls[0][0]).toMatchObject({ list: true, remove: true });
    });

    it('parses wp-build-push-dev --abort', async (): Promise<void> => {
        const call = vi.spyOn(PrGateApp.prototype, 'buildPushDev').mockResolvedValue(undefined);
        await driver.run('wp-build-push-dev', ['--abort', 'gh', '1491']);
        expect(call.mock.calls[0][0]?.abort).toBe(true);
        expect(call.mock.calls[0][0]?.ticket.label).toBe('gh-1491');
    });

    it('rejects the flags the old single-command publish had, rather than ignoring them', async (): Promise<void> => {
        const call = vi.spyOn(PrGateApp.prototype, 'finishPushDev').mockResolvedValue(undefined);
        const result = await driver.run('wp-finish-push-dev', ['--resolve']);
        expect(call).not.toHaveBeenCalled();
        expect(result.exit.code).toBe(2);
    });

    it('no longer knows the deleted wp-push-dev / wp-build-dev bins', async (): Promise<void> => {
        expect((await driver.run('wp-push-dev')).stderr.bytes).toContain('Unknown PR-gate command: wp-push-dev');
        expect((await driver.run('wp-build-dev')).stderr.bytes).toContain('Unknown PR-gate command: wp-build-dev');
    });

    it('parses wp-await-checks --pr', async (): Promise<void> => {
        const call = vi.spyOn(PrGateApp.prototype, 'awaitChecks').mockResolvedValue(undefined);
        await driver.run('wp-await-checks', ['--pr', '456']);
        expect(call.mock.calls[0][0].prNumber).toBe('456');
    });

    it('routes wp-build-queue to PrGateApp.buildQueue, writing to the invocation stdout', async (): Promise<void> => {
        const call = vi.spyOn(PrGateApp.prototype, 'buildQueue').mockImplementation(
            (_options: unknown, write: (text: string) => void): Promise<void> => {
                write('queue view\n');
                return Promise.resolve();
            },
        );
        const result = await driver.run('wp-build-queue');
        expect(call).toHaveBeenCalledOnce();
        expect(call.mock.calls[0][0]).toMatchObject({ releaseGiven: false });
        expect(result.exit.code).toBeNull();
        expect(result.stdout.bytes).toContain('queue view');
    });

    it('routes wp-build-queue --release <id> with the id', async (): Promise<void> => {
        const call = vi.spyOn(PrGateApp.prototype, 'buildQueue').mockResolvedValue(undefined);
        await driver.run('wp-build-queue', ['--release', 'f6a6159d']);
        expect(call.mock.calls[0][0]).toMatchObject({ releaseGiven: true, release: 'f6a6159d' });
    });

    it('passes injected stdin and cwd to wp-write-review', async (): Promise<void> => {
        const call = vi.spyOn(PrGateApp.prototype, 'writeReview').mockResolvedValue(undefined);
        await driver.run('wp-write-review', ['--checklist', 'required'], '{"id":"required"}');
        expect(call.mock.calls[0][0]).toMatchObject({
            checklistId: 'required',
            json: '{"id":"required"}',
            cwd: '/fixture/repo',
        });
    });

    it('passes injected stdin and cwd to wp-write-review-fixes', async (): Promise<void> => {
        const call = vi.spyOn(PrGateApp.prototype, 'writeReviewFixes').mockResolvedValue(undefined);
        await driver.run('wp-write-review-fixes', [], '{"fixes":[]}');
        expect(call.mock.calls[0][0]).toMatchObject({ json: '{"fixes":[]}', cwd: '/fixture/repo' });
    });

    it('renders help to stdout and exits zero before dispatch', async (): Promise<void> => {
        const call = vi.spyOn(PrGateApp.prototype, 'startUpdate').mockResolvedValue(undefined);
        const result = await driver.run('/installed/bin/wp-start-update', ['--help']);
        expect(call).not.toHaveBeenCalled();
        expect(result.stdout.bytes).toContain('Usage:  pnpm wp-start-update');
        expect(result.exit.code).toBe(0);
    });

    it('renders unknown commands to stderr with exit two', async (): Promise<void> => {
        const result = await driver.run('wp-does-not-exist');
        expect(result.stderr.bytes).toContain('Unknown PR-gate command');
        expect(result.exit.code).toBe(2);
    });
});
