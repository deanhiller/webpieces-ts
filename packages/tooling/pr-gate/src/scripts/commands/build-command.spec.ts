import { describe, it, expect, vi } from 'vitest';
import { RepoRootFinder } from '@webpieces/rules-config';

import { BuildCommand, BuildOptions } from './build-command';
import { ScopedBuildCommand } from '../workflow/scoped-build-command';
import { QueuePriority } from '../buildd/build-daemon-protocol';
import { BuildAffected, BuildGateOptions, QUEUE_PLACE_FIFO } from '../workflow/build-affected';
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
function harness(): Harness {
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
    // webpieces-disable no-any-unknown -- ditto; a configured (unscoped) build never reaches the scoped resolver
    const scoped = {} as unknown as ScopedBuildCommand;
    return new Harness(new BuildCommand(gate, roots, scoped), gate, calls);
}

/**
 * The ordinary, un-forced invocation. Spelled once, here, because `BuildOptions.force` is REQUIRED —
 * there is no bare `new BuildOptions()` to drift against it.
 */
function unforced(): BuildOptions {
    return new BuildOptions(QueuePriority.NORMAL, new WorkTicket('gh', '1491'), []);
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
 * NOTHING REFUSES any more (#1495, #1508): every build waits for the machine-wide build daemon to admit it, inside
 * the gate. `--priority` (#1508, replacing `--force`) only says where it stands with the daemon.
 */
describe('wp-build waits for the build daemon instead of refusing', () => {
    it('hands every ordinary build to the gate in the FIFO lane, at NORMAL', async () => {
        const h = harness();
        await h.command.run(unforced());
        expect(h.calls.length).toBe(1);
        expect(h.calls[0].queuePlace).toBe(QUEUE_PLACE_FIFO);
        expect(h.calls[0].priority).toBe(QueuePriority.NORMAL);
    });

    /**
     * `--priority` changes the build's standing with the DAEMON and nothing else — the BuildGateOptions handed to
     * the gate are byte-for-byte the ones a NORMAL run passes, because `wp-build` runs `buildCommand` verbatim and
     * a flag that changed the command would stop it being the command the PR gate runs.
     */
    it('--priority EMERGENCY changes only the priority, with the identical gate options otherwise', async () => {
        const urgent = harness();
        await urgent.command.run(new BuildOptions(QueuePriority.EMERGENCY, new WorkTicket('gh', '1491'), []));
        const normal = harness();
        await normal.command.run(unforced());
        expect(urgent.calls[0].priority).toBe(QueuePriority.EMERGENCY);
        expect({ ...urgent.calls[0], priority: '' }).toEqual({ ...normal.calls[0], priority: '' });
    });
});
