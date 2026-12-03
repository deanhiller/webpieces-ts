import { describe, it, expect, vi } from 'vitest';
import { BuildsLog, DEFAULT_MAX_CONCURRENT_BUILDS, HomeConfig, HomeConfigService, QUEUE_PLACE_FIFO, QUEUE_PLACE_SKIP, RepoRootFinder, RunningBuild, RuleFailError } from '@webpieces/rules-config';
import { toError } from '@webpieces/tooling-common/to-error';
import { MockMachineApi } from '@webpieces/tooling-testkit';

import { BuildCommand, BuildOptions, TOO_MANY_CONCURRENT_BUILDS } from './build-command';
import { BuildAffected, BuildGateOptions } from '../workflow/build-affected';
import { BUILD_STAGE, REVIEW_STAGE, FINISH_STAGE } from '../workflow/build-gate-log';
import { WorkTicket } from '../workflow/work-ticket';

/** The command under test plus the doubles it was built from. Data-only, per the codebase convention. */
class Harness {
    command: BuildCommand;
    gate: BuildAffected;
    calls: BuildGateOptions[];

    constructor(command: BuildCommand, gate: BuildAffected, calls: BuildGateOptions[]) {
        this.command = command;
        this.gate = gate;
        this.calls = calls;
    }
}

/**
 * `wp-build` exists because the ONE correct build command lived in `commands.pr-gate.buildCommand` and
 * nothing surfaced it, so repos hand-composed verify chains that drifted into building the world. These
 * tests pin the two properties that stop it becoming another such chain: it goes through the SAME gate
 * the PR flow uses, and it adds nothing of its own.
 */
/** N live builds, as `BuildsLog.running()` would report them. */
function liveBuilds(count: number): RunningBuild[] {
    return Array.from(
        { length: count },
        (_unused: unknown, i: number): RunningBuild =>
            new RunningBuild(
                `id-${String(i)}`,
                'build',
                '/repo',
                'primary',
                '/repo',
                'dean/x',
                999_000 + i,
                Date.now() - 30_000,
                'gh-1491',
            ),
    );
}

function harness(alreadyRunning = 0, buildQueue = false): Harness {
    const calls: BuildGateOptions[] = [];
    // webpieces-disable no-any-unknown -- a test double standing in for the injected collaborator
    const gate = {
        runBuildGate: (_root: string, opts: BuildGateOptions): Promise<void> => {
            calls.push(opts);
            return Promise.resolve();
        },
        runBuildGateStreaming: (_root: string, opts: BuildGateOptions): Promise<void> => {
            calls.push(opts);
            return Promise.resolve();
        },
    } as unknown as BuildAffected;
    // webpieces-disable no-any-unknown -- ditto; only resolveRepoRoot is exercised
    const roots = { resolveRepoRoot: (): string => '/repo' } as unknown as RepoRootFinder;
    // The ledger and the preference file are both stubbed so the suite can never read — or write — the
    // developer's real `~/.webpieces`, and so the refusal threshold is a fact of the test rather than of
    // whatever else the machine happens to be building.
    // webpieces-disable no-any-unknown -- test doubles for the injected collaborators
    const buildsLog = {
        running: (): RunningBuild[] => liveBuilds(alreadyRunning),
    } as unknown as BuildsLog;
    // webpieces-disable no-any-unknown -- ditto
    const homeConfig = {
        load: (): HomeConfig => new HomeConfig(DEFAULT_MAX_CONCURRENT_BUILDS, buildQueue, null),
    } as unknown as HomeConfigService;
    return new Harness(new BuildCommand(gate, roots, buildsLog, homeConfig, new MockMachineApi('/no-home')), gate, calls);
}

/**
 * The ordinary, un-forced invocation. Spelled once, here, because `BuildOptions.force` is REQUIRED —
 * there is no bare `new BuildOptions()` to drift against it.
 */
function unforced(): BuildOptions {
    return new BuildOptions(false, new WorkTicket('gh', '1491'));
}

/** The refusal, caught and typed. Fails loudly if the build was allowed to start. */
function refusal(command: BuildCommand, opts: BuildOptions): RuleFailError {
    let caught: Error | null = null;
    // webpieces-disable no-unmanaged-exceptions -- chokepoint: the refusal IS the assertion subject
    // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
    try {
        void command.run(opts);
    } catch (err: unknown) {
        const error = toError(err);
        caught = error;
    }
    if (caught === null) throw new Error('wp-build was expected to REFUSE and did not');
    expect(caught).toBeInstanceOf(RuleFailError);
    return caught as RuleFailError;
}

describe('wp-build runs the project build through the ONE shared gate', () => {
    /**
     * THE test. Composition is what drifted in the sibling repo's `ci:local`, so wp-build must delegate
     * to BuildAffected.runBuildGate — which resolves `commands.pr-gate.buildCommand`, announces it, runs
     * it, captures its output to a log file and renders the failure — rather than doing any of that itself.
     * A second resolver or a second failure string is a second thing that can drift.
     */
    it('delegates to runBuildGate rather than resolving or spawning anything itself', async () => {
        const h = harness();
        await h.command.run(unforced());
        expect(h.calls.length).toBe(1);
    });

    it('offers a human-terminal form that uses the same gate options and streams its log', async () => {
        const h = harness();
        const streamed = vi.spyOn(h.gate, 'runBuildGateStreaming');
        await h.command.runStreaming(unforced());
        expect(streamed).toHaveBeenCalledOnce();
        expect(h.calls[0].stage).toBe(BUILD_STAGE);
    });

    it('tells the agent to re-run `pnpm wp-build` with the same ticket it just ran', async () => {
        const h = harness();
        await h.command.run(unforced());
        expect(h.calls[0].rerunCommand).toBe('pnpm wp-build gh 1491');
        expect(h.calls[0].ticket.label).toBe('gh-1491');
    });

    /**
     * The log stage id is part of the captured log's FILENAME. Sharing one with stage ② or ③ would let a
     * developer's inner-loop build silently overwrite the log the PR flow is holding for that commit.
     */
    it('captures under its own stage id, never the review or finish one', async () => {
        const h = harness();
        await h.command.run(unforced());
        expect(h.calls[0].stage).toBe(BUILD_STAGE);
        expect(h.calls[0].stage).not.toBe(REVIEW_STAGE);
        expect(h.calls[0].stage).not.toBe(FINISH_STAGE);
    });

    // runBuildGate throws CliExitError on a red build so runMain owns the exit; wp-build must not swallow
    // it and report success, which would make a green terminal meaningless.
    // runBuildGate throws synchronously, before run() ever builds its promise, so the throw surfaces at
    // the call rather than as a rejection — and runMain, which invokes this, handles both alike.
    it('propagates a failing build rather than swallowing it', async () => {
        const h = harness();
        vi.spyOn(h.gate, 'runBuildGate').mockImplementation(
            (): Promise<void> => Promise.reject(new Error('build failed')),
        );
        await expect(h.command.run(unforced())).rejects.toThrow('build failed');
    });
});

/**
 * The back-pressure half. CPU contention between agents building at once was measured at ~3.2x total
 * test time, so the fourth simultaneous build helps nobody — but the REFUSAL is only ever aimed at the
 * ad-hoc `wp-build`. The gate stages have no equivalent check at all: refusing there wedges a PR that
 * has nowhere else to go, which is why the count lives in this command and not in `runBuildGate`.
 */
describe('wp-build refuses to pile onto a machine that is already at its build limit', () => {
    it('runs normally while the machine is under the limit', async () => {
        const h = harness(DEFAULT_MAX_CONCURRENT_BUILDS - 1);
        await h.command.run(unforced());
        expect(h.calls.length).toBe(1);
    });

    it('refuses at the limit, and does NOT start the build', () => {
        const h = harness(DEFAULT_MAX_CONCURRENT_BUILDS);
        expect(refusal(h.command, unforced()).ruleName).toBe(TOO_MANY_CONCURRENT_BUILDS);
        expect(h.calls.length).toBe(0);
    });

    /**
     * The cures are `Option`s, rendered by the framework's `formatFixOptions`. This asserts the TEXT of
     * each, and deliberately NOT a hand-numbered "1." / "2." in the message — numbering cures inside a
     * string literal is an automatic review reject, and this is the test that would go red if somebody
     * moved them back in there.
     */
    it('offers the gate flow first and `--force` LAST, as Options the framework numbers', () => {
        const error = refusal(harness(DEFAULT_MAX_CONCURRENT_BUILDS).command, unforced());
        expect(error.fixOptions.length).toBeGreaterThan(1);
        expect(error.fixOptions[0].preferred).toBe(true);
        expect(error.fixOptions[0].text).toContain('wp-review-upsert-pr');
        const last = error.fixOptions[error.fixOptions.length - 1].text;
        expect(last).toContain('really stuck');
        expect(last).toContain('really really need wp-build');
        expect(last).toContain('pnpm wp-build gh 1491 --force');
        // The cures live in fixOptions, never pre-numbered into the message itself.
        expect(error.aiMessage).not.toContain('Fix Option');
    });

    it('names the builds it found, so the reader can tell which tree to look at', () => {
        const error = refusal(harness(DEFAULT_MAX_CONCURRENT_BUILDS).command, unforced());
        expect(error.aiMessage).toContain('/repo');
        expect(error.aiMessage).toContain('dean/x');
    });

    /**
     * `--force` skips the COUNT CHECK and nothing else — the BuildGateOptions handed to the gate are
     * byte-for-byte the ones an unforced run passes, because `wp-build` runs `buildCommand` verbatim and
     * a flag that changed the command would stop it being the command the PR gate runs. The one field that
     * differs is the queue place (#1474): `--force` means "skip the queue", which is inert while it is off.
     */
    it('--force builds anyway, with the identical gate options apart from skipping the queue', async () => {
        const forced = harness(DEFAULT_MAX_CONCURRENT_BUILDS * 3);
        await forced.command.run(new BuildOptions(true, new WorkTicket('gh', '1491')));
        const normal = harness();
        await normal.command.run(unforced());
        expect(forced.calls.length).toBe(1);
        expect(forced.calls[0].queuePlace).toBe(QUEUE_PLACE_SKIP);
        expect(normal.calls[0].queuePlace).toBe(QUEUE_PLACE_FIFO);
        expect({ ...forced.calls[0], queuePlace: '' }).toEqual({ ...normal.calls[0], queuePlace: '' });
    });
});

/**
 * With `experimental.maxConcurrentBuilds` set, the machine-wide build queue is ON (#1474) and NOTHING
 * refuses: the build goes to the gate, which waits there for a slot. `--force` then means "skip the queue".
 */
describe('wp-build with the machine-wide build queue ON waits instead of refusing', () => {
    it('hands a full machine`s build to the gate to queue, rather than refusing it', async () => {
        const h = harness(DEFAULT_MAX_CONCURRENT_BUILDS * 3, true);
        await h.command.run(unforced());
        expect(h.calls.length).toBe(1);
        expect(h.calls[0].queuePlace).toBe(QUEUE_PLACE_FIFO);
    });

    it('--force skips the queue', async () => {
        const h = harness(DEFAULT_MAX_CONCURRENT_BUILDS * 3, true);
        await h.command.run(new BuildOptions(true, new WorkTicket('gh', '1491')));
        expect(h.calls[0].queuePlace).toBe(QUEUE_PLACE_SKIP);
    });
});
