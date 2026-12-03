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
        ['wp-finish-upsert-pr', 'finishUpsertPr'],
        ['wp-human-post-pr', 'humanPostPr'],
        ['wp-upsert-hotfix-pr', 'upsertHotfixPr'],
        ['wp-start-upsert-pr', 'startUpsertPr'],
        ['wp-start-update', 'startUpdate'],
        ['wp-finish-update', 'finishUpdate'],
        ['wp-sync-main', 'syncMain'],
        ['wp-check-pr', 'checkPr'],
        ['wp-review-upsert-pr', 'reviewUpsertPr'],
        ['wp-await-reviews', 'awaitReviews'],
    ] as const;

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

    it('parses wp-build --force', async (): Promise<void> => {
        const call = vi.spyOn(PrGateApp.prototype, 'build').mockResolvedValue(undefined);
        await driver.run('wp-build', ['--force']);
        expect(call.mock.calls[0][0].force).toBe(true);
    });

    it('drives wp-build through the real application and replaces only the build-process boundary', async (): Promise<void> => {
        vi.spyOn(RepoRootFinder.prototype, 'resolveRepoRoot').mockReturnValue('/fixture/repo');
        const build = vi
            .spyOn(BuildAffected.prototype, 'runBuildGate')
            .mockResolvedValue(undefined);

        const result = await driver.run('wp-build', ['--force']);

        expect(build).toHaveBeenCalledOnce();
        expect(build.mock.calls[0][0]).toBe('/fixture/repo');
        expect(build.mock.calls[0][1]).toMatchObject({
            rerunCommand: 'pnpm wp-build',
            stage: 'build',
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
        await driver.run('wp-build-push-dev', ['--abort']);
        expect(call.mock.calls[0][0]?.abort).toBe(true);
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
