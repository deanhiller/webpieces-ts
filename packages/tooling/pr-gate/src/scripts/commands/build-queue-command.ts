import { BuildQueue, BuildsLog, HomeConfigService, RunningBuild } from '@webpieces/rules-config';
import { MachineApi, TimerApi } from '@webpieces/tooling-common';
import { injectable, bindingScopeValues } from 'inversify';

/**
 * `wp-build-queue` — "where am I in the machine-wide build queue?" (#1474). READ-ONLY: it prints the
 * running builds with their age, then the queued ones in start order with an estimated start, and it
 * writes nothing — not the queue file, not the status file, not a ledger row. That is what lets it run in
 * every branch state (every `wp-*` bin is on the guards' skip list) and from any session at any time.
 *
 * With the queue OFF (no `experimental.maxConcurrentBuilds` in `~/.webpieces/config.json`) it says so and
 * lists the ledger's live builds instead — and still touches no queue file.
 */
@injectable(bindingScopeValues.Singleton)
export class BuildQueueCommand {
    constructor(
        private readonly queue: BuildQueue,
        private readonly buildsLog: BuildsLog,
        private readonly homeConfig: HomeConfigService,
        private readonly machine: MachineApi,
        private readonly timer: TimerApi,
    ) {}

    run(write: (text: string) => void): Promise<void> {
        const home = this.machine.homeDir();
        const config = this.homeConfig.load(home);
        if (config.buildQueue) {
            write(this.queue.render(home, config.maxConcurrentBuilds));
            write(`\nStatus file (rewritten on every change): ${this.queue.statusPath(home)}\n`);
            return Promise.resolve();
        }
        write(
            'The machine-wide build queue is OFF on this machine: `experimental.maxConcurrentBuilds` is not ' +
                'set in ~/.webpieces/config.json, so builds start at once and only `pnpm wp-build` checks the ' +
                `limit (${String(config.maxConcurrentBuilds)}). Setting the key turns the queue on.\n\n` +
                'Live builds (from ~/.webpieces/builds.log):\n',
        );
        const live = this.buildsLog.running(home);
        if (live.length === 0) write('  (none)\n');
        const now = this.timer.now();
        for (const build of live) write(`  • ${this.describe(build, now)}\n`);
        return Promise.resolve();
    }

    private describe(build: RunningBuild, now: number): string {
        const seconds = Math.max(0, Math.round((now - build.startedMs) / 1000));
        return `${build.repo} [tree=${build.tree || 'primary'}] branch=${build.branch || '?'} stage=${build.by} ` +
            `pid=${String(build.pid)} running for ${String(seconds)}s`;
    }
}
