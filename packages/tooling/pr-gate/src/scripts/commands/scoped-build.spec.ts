import 'reflect-metadata';
import { checkoutLayout, specTempDirs } from '@webpieces/tooling-testkit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { Option, RuleFailError } from '@webpieces/rules-config';

import { CapturedOutput, PrGateFeature } from '../../__tests__/feature-harness';
import { RepoConfigFixture } from '../workflow/repo-config-testkit';
import { BuildCommand, BuildOptions } from './build-command';
import { WorkTicket } from '../workflow/work-ticket';
import { QueuePriority } from '../buildd/build-daemon-protocol';

/**
 * #1577, as an agent meets it: `pnpm wp-build <tracker> <number> -- <nx or vitest command>` runs THAT command,
 * verbatim, through the same gate as every wp-build — the build daemon, the process name, and the same
 * `build.log` (previous run kept as `.bak`). A `nx affected` with no `--base` gets the configured build's
 * fork point. Driven through the shipped container with only the edges scripted (git, the build shell, HOME).
 */
const FORK_POINT = 'f0f0f0f0cafe';

let tmp = '';
let repo = '';
let feature: PrGateFeature;
let output: CapturedOutput | null = null;

function configure(buildCommand: string): void {
    const fixture = new RepoConfigFixture();
    const config = fixture.load();
    // webpieces-disable no-any-unknown -- narrowing one nested section of the opaque config document
    const commands = config['commands'] as Record<string, Record<string, unknown>>;
    commands['pr-gate']['buildCommand'] = buildCommand;
    fixture.writeTo(repo, config);
}

beforeEach(async () => {
    tmp = specTempDirs.makeReal('wp-scoped-build-');
    repo = path.join(tmp, 'primary');
    fs.mkdirSync(repo, { recursive: true });
    checkoutLayout.primary(repo, 'dean/feature');
    configure('node scripts/x.ts && pnpm wp-ci --base=$(git merge-base origin/main HEAD)');
    feature = await PrGateFeature.create();
    feature.git.respond(['-C', repo, 'rev-parse', '--short', 'HEAD'], feature.git.ok('abc1234\n'));
    feature.git.respond(['merge-base', 'origin/main', 'HEAD'], feature.git.ok(`${FORK_POINT}\n`));
    vi.spyOn(process, 'cwd').mockReturnValue(repo);
});

afterEach(() => {
    if (output !== null) output.stop();
    output = null;
    vi.restoreAllMocks();
    fs.rmSync(tmp, { recursive: true, force: true });
});

function wpBuild(...scoped: string[]): Promise<void> {
    const captured = CapturedOutput.start();
    output = captured;
    return feature.container.get(BuildCommand)
        .run(new BuildOptions(QueuePriority.NORMAL, new WorkTicket('gh', '1577'), scoped))
        .finally((): void => captured.stop());
}

// webpieces-disable no-any-unknown -- whatever the build threw, narrowed by the assertions below
async function thrown(...scoped: string[]): Promise<unknown> {
    // webpieces-disable no-any-unknown -- a rejection value is unknown by definition
    return wpBuild(...scoped).then((): null => null, (e: unknown): unknown => e);
}

async function refused(...scoped: string[]): Promise<RuleFailError> {
    const err = await thrown(...scoped);
    expect(err).toBeInstanceOf(RuleFailError);
    return err as RuleFailError;
}

const buildLog = (): string => path.join(repo, '.webpieces', 'logs', 'build.log');

describe('wp-build -- <command> runs the command verbatim through the gate', () => {
    it('runs nx run <project>:ci as typed, into the usual build.log, keeping the previous run as .bak', async () => {
        feature.processes.respondToShell('nx run lang-angular:ci', () => feature.processes.exited(0, 'scoped ok\n'));
        fs.mkdirSync(path.dirname(buildLog()), { recursive: true });
        fs.writeFileSync(buildLog(), 'the previous full build\n');

        await wpBuild('nx', 'run', 'lang-angular:ci');

        expect(output?.stdout).toContain('nx run lang-angular:ci');
        expect(output?.stdout).toContain(`FullLog : ${buildLog()}`);
        expect(output?.stdout).not.toContain('webpieces added');
        expect(fs.readFileSync(buildLog(), 'utf8')).toContain('scoped ok');
        expect(fs.readFileSync(`${buildLog()}.bak`, 'utf8')).toContain('the previous full build');
    });

    it('drops a pnpm exec wrapper for the check but still runs every token as typed', async () => {
        feature.processes.respondToShell('pnpm exec vitest run src/a.spec.ts', () => feature.processes.exited(0, 'ok\n'));
        await wpBuild('pnpm', 'exec', 'vitest', 'run', 'src/a.spec.ts');
        expect(fs.readFileSync(buildLog(), 'utf8')).toContain('ok');
    });

    it('quotes a token with spaces so the shell runs it as the one argument it was', async () => {
        feature.processes.respondToShell("vitest run src/a.spec.ts -t 'a test name'", () => feature.processes.exited(0, 'quoted\n'));
        await wpBuild('vitest', 'run', 'src/a.spec.ts', '-t', 'a test name');
        expect(fs.readFileSync(buildLog(), 'utf8')).toContain('quoted');
    });

    it('fails like any wp-build, naming the scoped command to re-run', async () => {
        feature.processes.respondToShell('nx run core-util:test', () => feature.processes.exited(1, 'boom\n'));
        const err = await thrown('nx', 'run', 'core-util:test');
        expect(String((err as Error).message)).toContain('pnpm wp-build gh 1577 -- nx run core-util:test');
    });
});

describe('wp-build -- nx affected gets the gate\'s own fork point', () => {
    it('appends the configured --base, expanded, and --head=HEAD, and says it did', async () => {
        const ran = `nx affected -t test --base=${FORK_POINT} --head=HEAD`;
        feature.processes.respondToShell(ran, () => feature.processes.exited(0, 'affected ok\n'));

        await wpBuild('nx', 'affected', '-t', 'test');

        expect(output?.stdout).toContain(ran);
        expect(output?.stdout).toContain(`webpieces added --base=${FORK_POINT} --head=HEAD`);
        expect(output?.stdout).toContain('Do not add a --base yourself');
        expect(fs.readFileSync(buildLog(), 'utf8')).toContain('affected ok');
    });

    it('leaves a nx affected that already names a base exactly as typed', async () => {
        feature.processes.respondToShell('nx affected -t test --base=main', () => feature.processes.exited(0, 'mine\n'));
        await wpBuild('nx', 'affected', '-t', 'test', '--base=main');
        expect(output?.stdout).not.toContain('webpieces added');
    });

    it('refuses, and invents nothing, when the configured build has no --base', async () => {
        configure('pnpm nx run-many -t ci -p a');
        const err = await refused('nx', 'affected', '-t', 'test');
        expect(err.aiMessage).toContain('commands.pr-gate.buildCommand has none to borrow');
        expect(err.aiMessage).toContain('never invents one');
        expect(feature.processes.commandLines().some((l: string): boolean => l.includes('affected'))).toBe(false);
    });
});

describe('wp-build -- accepts only nx and vitest', () => {
    it('refuses any other program before anything runs', async () => {
        const err = await refused('rm', '-rf', 'dist');
        expect(err.aiMessage).toContain('only an nx or vitest command');
        expect(err.fixOptions.map((o: Option): string => o.text).join('\n')).toContain('pnpm wp-build gh 1577 -- nx run <project>:ci');
        expect(feature.processes.commandLines()).toEqual([]);
    });
});
