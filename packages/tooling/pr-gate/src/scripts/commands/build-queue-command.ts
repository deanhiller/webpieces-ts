import {
    BuildsLog, Option, RELEASE_ALREADY_DONE, RELEASE_AMBIGUOUS, RELEASE_NOT_WRITTEN, RELEASE_UNKNOWN, RELEASE_WRITTEN,
    ReleaseOutcome, RuleFailError, RunningBuild,
} from '@webpieces/rules-config';
import { MachineApi, TimerApi } from '@webpieces/tooling-common';
import { injectable, bindingScopeValues } from 'inversify';
import { BuildDaemonClient } from '../buildd/build-daemon-client';
import { BuildDaemonView } from '../buildd/build-daemon-view';

/** The rule name a refused `--release` is reported under, so it is greppable from a transcript. */
export const BUILD_QUEUE_RELEASE = 'build-queue-release';
/** The rule name a refused `--first` / `--priority` is reported under (#1504). */
export const BUILD_QUEUE_PRIORITY = 'build-queue-priority';

/**
 * What `wp-build-queue` was asked to do. Data-only. `release` is the id after `--release`, or '' for none;
 * `first` the id after `--first` (#1504), '' for none; `priority` the `<id>:<n>` after `--priority`, '' for none.
 */
export class BuildQueueOptions {
    release: string;
    releaseGiven: boolean;
    first: string;
    priority: string;

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(releaseGiven: boolean, release: string, first: string, priority: string) {
        this.releaseGiven = releaseGiven;
        this.release = release;
        this.first = first;
        this.priority = priority;
    }
}

/**
 * `wp-build-queue` — "where am I in the machine-wide build line?" (#1495). It asks the build daemon
 * (`wp-buildd`) for its view — running builds with waited/building time and live memory, the waiting line in
 * order with [HOTFIX] / [PRIORITY], the memory band, pre-emption counts and the real hold reason — the same
 * text the daemon keeps in `~/.webpieces/build-queue.status.md`. It never STARTS a daemon: with none running
 * it says so and lists the ledger's live builds instead.
 *
 * `--first <id>` and `--priority <id>:<n>` (#1504) reorder ONE waiting build or deploy by hand — to the very
 * front, or to priority `n` (lower starts sooner). The daemon applies it live; it only changes who starts
 * next and never stops anything running.
 *
 * `--release <id>` (#1483) is the ONE ledger-writing form: it closes a ledger build that died without its DONE row
 * (a SIGKILL, a closed terminal) by writing that row — `DONE-FAIL exit=137`. It refuses, writing nothing, for
 * a build that is genuinely still running. The daemon needs no release: a dead client's connection closes,
 * and that frees its slot by itself.
 */
@injectable(bindingScopeValues.Singleton)
export class BuildQueueCommand {
    private readonly view = new BuildDaemonView();

    constructor(
        private readonly daemon: BuildDaemonClient,
        private readonly buildsLog: BuildsLog,
        private readonly machine: MachineApi,
        private readonly timer: TimerApi,
    ) {}

    async run(options: BuildQueueOptions, write: (text: string) => void): Promise<void> {
        const home = this.machine.homeDir();
        if (options.releaseGiven) {
            this.release(options.release.trim(), home, write);
            write(`\n`);
        }
        if (options.first !== '') await this.prioritize(options.first.trim(), 0, true, write);
        if (options.priority !== '') {
            const match = /^\s*([^:\s]+)\s*:\s*(-?\d+)\s*$/.exec(options.priority);
            if (match === null) {
                throw new RuleFailError(BUILD_QUEUE_PRIORITY,
                    `\`--priority\` takes \`<id>:<n>\` — the id (or a unique prefix) of a waiting build or deploy, ` +
                        `a colon, and a whole number (lower starts sooner) — not ${JSON.stringify(options.priority)}.`,
                    undefined, undefined, [new Option('e.g. `pnpm wp-build-queue --priority 3f2a9c1e:5`', true)]);
            }
            await this.prioritize(match[1], Number.parseInt(match[2], 10), false, write);
        }
        const status = await this.daemon.status();
        if (status !== null) {
            write(status);
            return;
        }
        write(
            'No build daemon (wp-buildd) is running on this machine — the next build starts one. ' +
                'Live builds (from ~/.webpieces/builds.log):\n',
        );
        const live = this.buildsLog.running(home);
        if (live.length === 0) write('  (none)\n');
        const now = this.timer.now();
        for (const build of live) write(`  • ${this.describe(build, now)}\n`);
    }

    // One hand-made reorder (#1504), or throw why nothing changed.
    // eslint-disable-next-line @typescript-eslint/max-params
    private async prioritize(id: string, priority: number, first: boolean, write: (text: string) => void): Promise<void> {
        const reply = await this.daemon.prioritize(id, priority, first);
        const list = new Option('Run `pnpm wp-build-queue` with no arguments to see the waiting line and every id.');
        if (reply === null) {
            throw new RuleFailError(BUILD_QUEUE_PRIORITY,
                'No build daemon (wp-buildd) is running, so nothing is waiting to reorder.', undefined, undefined, [list]);
        }
        if (reply.error !== '') {
            throw new RuleFailError(BUILD_QUEUE_PRIORITY, `Nothing was reordered: ${reply.error}.`, undefined, undefined, [list]);
        }
        write(`${first ? 'Moved' : 'Re-prioritized'} ${reply.id}: priority=${String(reply.priority)}` +
            `${first ? ', first in line' : ''}. Nothing running was stopped.\n\n`);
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
                `to ${this.buildsLog.logPath(home)}.\n`);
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
                    'in the ledger after the append.',
                undefined, undefined, [new Option(
                    `Check that ${this.buildsLog.logPath(home)} is writable and the disk has room, then run the ` +
                        'same --release again.', true)]);
        }
        if (outcome.kind === RELEASE_ALREADY_DONE) {
            return new RuleFailError(BUILD_QUEUE_RELEASE,
                `Build ${outcome.id} already has its DONE row, so there is nothing to release.`,
                undefined, undefined, [list]);
        }
        const build = outcome.build;
        const where = build === null ? '' : ` (${this.describe(build, this.timer.now())})`;
        return new RuleFailError(BUILD_QUEUE_RELEASE,
            `Build ${outcome.id} is still running${where}: its pid is alive and was started before its START ` +
                'row, so it is that build — nothing was written.',
            undefined, undefined, [
                new Option('Let it finish: it writes its own DONE row.', true),
                new Option(`If it is really stuck, stop that process (pid ${build === null ? '?' : String(build.pid)}); ` +
                    'the build daemon frees its slot the moment its connection closes, with no --release needed.'),
            ]);
    }
}
