import {
    BuildQueue, BuildQueueMemory, BuildQueueView, BuildsLog, HomeConfigService, Option, RELEASE_ALREADY_DONE,
    RELEASE_AMBIGUOUS, RELEASE_NOT_WRITTEN, RELEASE_UNKNOWN, RELEASE_WRITTEN, ReleaseOutcome, RuleFailError, RunningBuild,
} from '@webpieces/rules-config';
import { MachineApi, TimerApi } from '@webpieces/tooling-common';
import { injectable, bindingScopeValues } from 'inversify';

/** The rule name a refused `--release` is reported under, so it is greppable from a transcript. */
export const BUILD_QUEUE_RELEASE = 'build-queue-release';

/** What `wp-build-queue` was asked to do. Data-only. `release` is the id after `--release`, or '' for none. */
export class BuildQueueOptions {
    release: string;
    releaseGiven: boolean;

    constructor(releaseGiven: boolean, release: string) {
        this.releaseGiven = releaseGiven;
        this.release = release;
    }
}

/**
 * `wp-build-queue` — "where am I in the machine-wide build queue?" (#1474). READ-ONLY: it prints the
 * running builds with their age, then the queued ones in start order with an estimated start, and it
 * writes nothing — not the queue file, not the status file, not a ledger row. That is what lets it run in
 * every branch state (every `wp-*` bin is on the guards' skip list) and from any session at any time.
 *
 * With the queue ON it ends with a MEMORY section (#1477): the machine's memory now, whether the memory
 * guard is on, and the recent MEM rows grouped by how many builds were running — the table
 * `maxConcurrentBuilds` is tuned with. Reading memory writes nothing either.
 *
 * With the queue OFF (no `experimental.maxConcurrentBuilds` in `~/.webpieces/config.json`) it says so and
 * lists the ledger's live builds instead — and still touches no queue file.
 *
 * `--release <id>` (#1483) is the ONE writing form: it closes a build that died without its DONE row (a
 * SIGKILL, a closed terminal) by writing that row — `DONE-FAIL exit=137` — so its slot is free again, and
 * rewrites the status file. It refuses, writing nothing, for a build that is genuinely still running.
 */
@injectable(bindingScopeValues.Singleton)
export class BuildQueueCommand {
    constructor(
        private readonly queue: BuildQueue,
        private readonly buildsLog: BuildsLog,
        private readonly homeConfig: HomeConfigService,
        private readonly machine: MachineApi,
        private readonly timer: TimerApi,
        private readonly memory: BuildQueueMemory,
        private readonly view: BuildQueueView,
    ) {}

    async run(options: BuildQueueOptions, write: (text: string) => void): Promise<void> {
        const home = this.machine.homeDir();
        const config = this.homeConfig.load(home);
        if (options.releaseGiven) {
            this.release(options.release.trim(), home, write);
            if (config.buildQueue) this.queue.refreshStatus(home, config.maxConcurrentBuilds);
            write(`\n`);
        }
        if (config.buildQueue) {
            write(this.queue.render(home));
            write(`\nStatus file (rewritten on every change): ${this.queue.statusPath(home)}\n`);
            write(await this.memorySection(home, config.buildQueueMemoryGuardMb));
            return;
        }
        write(
            'The machine-wide build queue is OFF on this machine: `experimental.maxConcurrentBuilds` is not ' +
                'set in ~/.webpieces/config.json, so builds start at once and only `pnpm wp-build <tracker> <number>` checks the ' +
                `limit (${String(config.maxConcurrentBuilds)}). Setting the key turns the queue on.\n\n` +
                'Live builds (from ~/.webpieces/builds.log):\n',
        );
        const live = this.buildsLog.running(home);
        if (live.length === 0) write('  (none)\n');
        const now = this.timer.now();
        for (const build of live) write(`  • ${this.describe(build, now)}\n`);
    }

    private async memorySection(home: string, guardMb: number | null): Promise<string> {
        const guard = guardMb === null
            ? 'OFF — memory is logged, never decides (set `experimental.buildQueueMemoryGuard` to a minimum ' +
                'available MB to hold a free slot while the machine swaps).'
            : `ON — a free slot is held under memory pressure, while swap keeps rising, or when the projected ` +
                `available memory (available now − what running builds are still expected to grow by − the new ` +
                `build's expected peak) would not stay above ${String(guardMb)} MB (never while nothing runs).`;
        return `\n## Memory\n` +
            `Now: ${this.memory.describe(await this.memory.sample())}\n` +
            `Memory guard: ${guard}\n\n` +
            `### Memory by concurrency (MEM rows in ~/.webpieces/builds.log; \`grep MEM\` for the raw rows)\n` +
            this.memory.byConcurrency(this.buildsLog.memoryRows(home));
    }

    private describe(build: RunningBuild, now: number): string {
        return `${build.repo} [tree=${build.tree || 'primary'}] branch=${build.branch || '?'} ticket=${build.ticket || '?'} stage=${build.by} ` +
            `pid=${String(build.pid)} building ${this.view.duration(now - build.startedMs)} id=${build.id}`;
    }

    // Write the DONE-FAIL row, or throw why not. Every refusal writes NOTHING.
    private release(id: string, home: string, write: (text: string) => void): void {
        const outcome = this.buildsLog.release(id, home);
        if (outcome.kind === RELEASE_WRITTEN) {
            write(`Released ${outcome.id}: wrote DONE-FAIL (exit=137, took ${this.view.duration(outcome.tookMs)}) ` +
                `to ${this.buildsLog.logPath(home)}. Its slot is free.\n`);
            return;
        }
        throw this.refusal(outcome, id, home);
    }

    private refusal(outcome: ReleaseOutcome, id: string, home: string): RuleFailError {
        const list = new Option('Run `pnpm wp-build-queue` with no arguments to see every build and its id.');
        if (id === '') {
            return new RuleFailError(BUILD_QUEUE_RELEASE, '`--release` needs the id of the build to release.',
                undefined, undefined, [list]);
        }
        if (outcome.kind === RELEASE_UNKNOWN) {
            return new RuleFailError(BUILD_QUEUE_RELEASE,
                `No build with id ${id} has a START row in ${this.buildsLog.logPath(home)} — nothing was written.`,
                undefined, undefined, [list]);
        }
        if (outcome.kind === RELEASE_AMBIGUOUS) {
            return new RuleFailError(BUILD_QUEUE_RELEASE,
                `${id} matches ${String(outcome.matches.length)} builds (${outcome.matches.join(', ')}) — nothing ` +
                    'was written.', undefined, undefined, [new Option('Pass more of the id, or the whole id.', true)]);
        }
        if (outcome.kind === RELEASE_NOT_WRITTEN) {
            return new RuleFailError(BUILD_QUEUE_RELEASE,
                `Could not write the DONE-FAIL row for ${outcome.id} to ${this.buildsLog.logPath(home)} — it is not ` +
                    'in the ledger after the append, so the slot is still counted.',
                undefined, undefined, [new Option(
                    `Check that ${this.buildsLog.logPath(home)} is writable and the disk has room, then run the ` +
                        'same --release again.', true)]);
        }
        if (outcome.kind === RELEASE_ALREADY_DONE) {
            return new RuleFailError(BUILD_QUEUE_RELEASE,
                `Build ${outcome.id} already has its DONE row — it holds no slot, so there is nothing to release.`,
                undefined, undefined, [list]);
        }
        const build = outcome.build;
        const where = build === null ? '' : ` (${this.describe(build, this.timer.now())})`;
        return new RuleFailError(BUILD_QUEUE_RELEASE,
            `Build ${outcome.id} is still running${where}: its pid is alive and was started before its START ` +
                'row, so it is that build. Releasing it would let another build start beside it — nothing was written.',
            undefined, undefined, [
                new Option('Let it finish: its DONE row frees the slot by itself.', true),
                new Option(`If it is really stuck, stop that process (pid ${build === null ? '?' : String(build.pid)}); ` +
                    'its slot frees on the next queue poll, with no --release needed.'),
            ]);
    }
}
