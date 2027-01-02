import {
    BuildsLog, Option, RELEASE_ALREADY_DONE, RELEASE_AMBIGUOUS, RELEASE_NOT_WRITTEN, RELEASE_UNKNOWN, RELEASE_WRITTEN,
    ReleaseOutcome, RuleFailError, RunningBuild,
} from '@webpieces/rules-config';
import { MachineApi, TimerApi } from '@webpieces/tooling-common';
import { injectable, bindingScopeValues } from 'inversify';
import { BuildDaemonClient } from '../buildd/build-daemon-client';
import { QueuePriority, QueuePriorityReader } from '../buildd/build-daemon-protocol';
import { BuildDaemonView } from '../buildd/build-daemon-view';
import { PriorityEscalation } from '../buildd/priority-escalation';

/** The rule name a refused `--release` is reported under, so it is greppable from a transcript. */
export const BUILD_QUEUE_RELEASE = 'build-queue-release';
/** The rule name a refused `--priority <id> <LEVEL>` is reported under (#1508). */
export const BUILD_QUEUE_PRIORITY = 'build-queue-priority';

/**
 * What `wp-build-queue` was asked to do. Data-only. `release` is the id after `--release`, or '' for none;
 * (#1508) `priorityGiven` whether `--priority` was passed, `priorityId` the id after it and `priorityLevel` the
 * NORMAL | HIGH | HOTFIX | EMERGENCY after that.
 */
export class BuildQueueOptions {
    release: string;
    releaseGiven: boolean;
    priorityGiven: boolean;
    priorityId: string;
    priorityLevel: string;

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(releaseGiven: boolean, release: string, priorityGiven: boolean, priorityId: string, priorityLevel: string) {
        this.releaseGiven = releaseGiven;
        this.release = release;
        this.priorityGiven = priorityGiven;
        this.priorityId = priorityId;
        this.priorityLevel = priorityLevel;
    }
}

/**
 * `wp-build-queue` — "where am I in the machine-wide build line?" (#1495). It asks the build daemon
 * (`wp-buildd`) for its view — running builds with waited/building time and live memory, the waiting line in
 * order with [HOTFIX] / [PRIORITY], the memory band, pre-emption counts and the real hold reason — the same
 * text the daemon keeps in `~/.webpieces/build-queue.status.md`. It never STARTS a daemon: with none running
 * it says so and lists the ledger's live builds instead.
 *
 * `--priority <id> <LEVEL>` (#1508) re-levels ONE waiting build or deploy by hand — NORMAL, HIGH (the front of
 * the line), HOTFIX (#1584: admitted on the next decision past the memory marks, pre-empting the newest running
 * builds when its slots are not free) or EMERGENCY (admitted on the next decision, past the memory marks and the
 * slots). Re-levelling itself never stops anything running. HIGH is open to anyone; HOTFIX is open to anyone for an
 * entry on a `/hotfix/` branch, which the daemon checks against that entry's own branch; EMERGENCY asks "are you a
 * human?" on the terminal first and changes nothing without the exact answer `human` (#1516).
 *
 * `--release <id>` (#1483) is the ONE ledger-writing form: it closes a ledger build that died without its DONE row
 * (a SIGKILL, a closed terminal) by writing that row — `DONE-FAIL reason=released`, with no `exit=` (#1508). It refuses, writing nothing, for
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
        private readonly escalation: PriorityEscalation,
    ) {}

    async run(options: BuildQueueOptions, write: (text: string) => void): Promise<void> {
        const home = this.machine.homeDir();
        if (options.releaseGiven) {
            this.release(options.release.trim(), home, write);
            write(`\n`);
        }
        if (options.priorityGiven) await this.prioritize(options.priorityId.trim(), options.priorityLevel, write);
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

    // One hand-made re-level (#1508), or throw why nothing changed.
    private async prioritize(id: string, levelText: string, write: (text: string) => void): Promise<void> {
        const level = new QueuePriorityReader().parse(levelText);
        if (id === '' || level === null) {
            throw new RuleFailError(BUILD_QUEUE_PRIORITY,
                `\`--priority\` takes \`<id> <LEVEL>\` — the id (or a unique prefix) of a waiting build or deploy, then ` +
                    `${QueuePriority.NORMAL}, ${QueuePriority.HIGH}, ${QueuePriority.HOTFIX} or ${QueuePriority.EMERGENCY} — not ` +
                    `${JSON.stringify(`${id} ${levelText}`.trim())}. Nothing was changed.`,
                undefined, undefined, [new Option('e.g. `pnpm wp-build-queue --priority 3f2a9c1e HIGH`', true)]);
        }
        await this.escalation.confirm(level, `pnpm wp-build-queue --priority ${id} ${level}`,
            `pnpm wp-build-queue --priority ${id} ${QueuePriority.HIGH}`);
        const reply = await this.daemon.prioritize(id, level, this.escalation.attestedFor(level));
        const list = new Option('Run `pnpm wp-build-queue` with no arguments to see the waiting line and every id.');
        if (reply === null) {
            throw new RuleFailError(BUILD_QUEUE_PRIORITY,
                'No build daemon (wp-buildd) is running, so nothing is waiting to reorder.', undefined, undefined, [list]);
        }
        if (reply.error !== '') {
            throw new RuleFailError(BUILD_QUEUE_PRIORITY, `Nothing was reordered: ${reply.error}.`, undefined, undefined, [list]);
        }
        write(level === QueuePriority.HOTFIX
            ? `Set ${reply.id} to ${reply.level}. It is admitted on the next decision; when its slots are not free the ` +
                'newest running builds are pre-empted (requeued first in line).\n\n'
            : `Set ${reply.id} to ${reply.level}. Nothing running was stopped.\n\n`);
    }

    private describe(build: RunningBuild, now: number): string {
        return `${build.repo} [tree=${build.tree || 'primary'}] branch=${build.branch || '?'} ticket=${build.ticket || '?'} stage=${build.by} ` +
            `pid=${String(build.pid)} building ${this.view.duration(now - build.startedMs)} id=${build.id}`;
    }

    // Write the DONE-FAIL row, or throw why not. Every refusal writes NOTHING.
    private release(id: string, home: string, write: (text: string) => void): void {
        const outcome = this.buildsLog.release(id, home);
        if (outcome.kind === RELEASE_WRITTEN) {
            write(`Released ${outcome.id}: wrote DONE-FAIL (reason=released, took ${this.view.duration(outcome.tookMs)}) ` +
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
