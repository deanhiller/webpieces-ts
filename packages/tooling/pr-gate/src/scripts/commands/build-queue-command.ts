import { BuildQueue, BuildQueueMemory, BuildsLog, HomeConfigService, RunningBuild } from '@webpieces/rules-config';
import { MachineApi, TimerApi } from '@webpieces/tooling-common';
import { injectable, bindingScopeValues } from 'inversify';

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
    ) {}

    async run(write: (text: string) => void): Promise<void> {
        const home = this.machine.homeDir();
        const config = this.homeConfig.load(home);
        if (config.buildQueue) {
            write(this.queue.render(home, config.maxConcurrentBuilds));
            write(`\nStatus file (rewritten on every change): ${this.queue.statusPath(home)}\n`);
            write(await this.memorySection(home, config.buildQueueMemoryGuardMb));
            return;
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
    }

    private async memorySection(home: string, guardMb: number | null): Promise<string> {
        const guard = guardMb === null
            ? 'OFF — memory is logged, never decides (set `experimental.buildQueueMemoryGuard` to a minimum ' +
                'available MB to hold a free slot while the machine swaps).'
            : `ON — a free slot is held under memory pressure, while swap keeps rising, or below ` +
                `${String(guardMb)} MB available (never while nothing runs).`;
        return `\n## Memory\n` +
            `Now: ${this.memory.describe(await this.memory.sample())}\n` +
            `Memory guard: ${guard}\n\n` +
            `### Memory by concurrency (MEM rows in ~/.webpieces/builds.log; \`grep MEM\` for the raw rows)\n` +
            this.memory.byConcurrency(this.buildsLog.memoryRows(home));
    }

    private describe(build: RunningBuild, now: number): string {
        const seconds = Math.max(0, Math.round((now - build.startedMs) / 1000));
        return `${build.repo} [tree=${build.tree || 'primary'}] branch=${build.branch || '?'} stage=${build.by} ` +
            `pid=${String(build.pid)} running for ${String(seconds)}s`;
    }
}
