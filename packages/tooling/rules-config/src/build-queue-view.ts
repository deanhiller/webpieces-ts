import { injectable, bindingScopeValues } from 'inversify';

import { BuildsLog, RunningBuild } from './builds-log';
import { QueueEntry } from './build-queue-file';
import { BUILD_MEMORY_FILE, BuildMemoryProfiles } from './build-memory-profiles';

/** How many recent DONE rows of the same repo and stage the wait estimate takes the median of. */
export const ETA_SAMPLE_SIZE = 20;

/**
 * Everything one view of the queue shows, as of `nowMs`. Data-only.
 *
 * `outside` are builds the LEDGER says are live but the queue does not hold — a `wp-build --force`, or a
 * build from a repo pinned to a release older than the queue. They occupy CPU all the same, so they count
 * against the slots and are shown, marked as outside the queue.
 */
export class BuildQueueSnapshot {
    nowMs: number;
    max: number;
    running: QueueEntry[];
    outside: RunningBuild[];
    waiting: QueueEntry[];

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(nowMs: number, max: number, running: QueueEntry[], outside: RunningBuild[], waiting: QueueEntry[]) {
        this.nowMs = nowMs;
        this.max = max;
        this.running = running;
        this.outside = outside;
        this.waiting = waiting;
    }

    busy(): number {
        return this.running.length + this.outside.length;
    }
}

/**
 * The words the queue shows people and agents: the status file, `pnpm wp-build-queue`, and the line a
 * waiting build prints every ~30s. ONE renderer for all three, so the file an agent watches and the
 * command it runs can never describe the queue differently.
 *
 * EVERY WAIT MESSAGE IS HELD TO `.claude/rules/never-tell-an-ai-to-end-its-turn.md`: it names the efficient
 * option (keep waiting in the same call — the build starts by itself), names the wasteful one (re-running
 * the command, starting another build, polling the queue every few seconds), and says nothing else about
 * what an agent should do with its turn.
 */
@injectable(bindingScopeValues.Singleton)
export class BuildQueueView {
    constructor(
        private readonly buildsLog: BuildsLog,
        private readonly profiles: BuildMemoryProfiles,
    ) {}

    /** `1m 05s` — minutes and seconds, the unit a build wait is measured in. */
    duration(ms: number): string {
        const total = Math.max(0, Math.round(ms / 1000));
        const minutes = Math.floor(total / 60);
        const seconds = total % 60;
        return `${String(minutes)}m ${String(seconds).padStart(2, '0')}s`;
    }

    /**
     * The estimated wait for the build at 1-based `position` among the waiters: the median `took=` of the
     * recent DONE rows for the same repo and stage, times `position / max`. Null when the ledger has no
     * finished build of that repo and stage yet — an honest "unknown" beats an invented number.
     */
    estimateMs(entry: QueueEntry, position: number, max: number, homeDir: string): number | null {
        const took = this.buildsLog.recentTookMs(entry.repo, entry.by, ETA_SAMPLE_SIZE, homeDir)
            .sort((a: number, b: number): number => a - b);
        if (took.length === 0) return null;
        const mid = Math.floor(took.length / 2);
        const median = took.length % 2 === 1 ? took[mid] : Math.round((took[mid - 1] + took[mid]) / 2);
        return Math.round((median * position) / Math.max(1, max));
    }

    /**
     * The full view: running builds with their queue wait and build time as separate figures, then the queued
     * ones in start order with how long each has waited and an ETA.
     */
    render(snapshot: BuildQueueSnapshot, homeDir: string): string {
        const lines: string[] = [
            `# webpieces build queue — as of ${new Date(snapshot.nowMs).toISOString()}`,
            '',
            `Slots: ${String(snapshot.busy())} of ${String(snapshot.max)} busy ` +
                '(experimental.maxConcurrentBuilds in ~/.webpieces/config.json).',
            '',
            `## Running (${String(snapshot.busy())})`,
        ];
        for (const entry of snapshot.running) lines.push(`- ${this.describeRunning(entry, snapshot.nowMs)}`);
        for (const build of snapshot.outside) lines.push(`- ${this.describeOutside(build, snapshot.nowMs)}`);
        if (snapshot.busy() === 0) lines.push('- (none)');
        lines.push('', `## Queued (${String(snapshot.waiting.length)}) — in the order they will start`);
        snapshot.waiting.forEach((entry: QueueEntry, i: number): void => {
            lines.push(`${String(i + 1)}. ${this.describeWaiting(entry, i + 1, snapshot, homeDir)}`);
        });
        if (snapshot.waiting.length === 0) lines.push('- (none) — a new build starts at once while a slot is free.');
        lines.push('', `## Memory profiles by repo and stage (~/.webpieces/${BUILD_MEMORY_FILE}) — the max of each ` +
            'one\'s recent peaks is what a build of it is expected to take; an unknown one is expected to take the largest');
        return `${lines.join('\n')}\n${this.profiles.table(homeDir)}`;
    }

    /**
     * The line a waiting build prints every ~30s, into the gate output and its own detail file: where it
     * is, who is ahead of it, the estimate, and the one instruction — keep waiting in this same call.
     * `holdReason` is non-empty while the memory guard (#1477) is leaving a free slot untaken, and leads the
     * line so the wait is never mistaken for a full pool.
     */
    // eslint-disable-next-line @typescript-eslint/max-params
    waitingLine(
        snapshot: BuildQueueSnapshot, me: QueueEntry, statusPath: string, homeDir: string, holdReason: string,
    ): string {
        const index = snapshot.waiting.findIndex((e: QueueEntry): boolean => e.id === me.id);
        const position = index + 1;
        const eta = this.estimateMs(me, position, snapshot.max, homeDir);
        const ahead: string[] = [
            ...snapshot.running.map((e: QueueEntry): string => this.describeRunning(e, snapshot.nowMs)),
            ...snapshot.outside.map((b: RunningBuild): string => this.describeOutside(b, snapshot.nowMs)),
            ...snapshot.waiting.slice(0, Math.max(0, index))
                .map((e: QueueEntry): string => this.describeQueued(e, snapshot.nowMs)),
        ];
        return [
            ...(holdReason === '' ? [] : [`⏳ Build queue: slot free but holding: ${holdReason}.`]),
            `⏳ Build queue: position ${String(position)} of ${String(snapshot.waiting.length)} waiting, ` +
                `${String(snapshot.busy())} of ${String(snapshot.max)} slots busy — queued ` +
                `${this.duration(snapshot.nowMs - me.enqueuedMs)}, estimated start ${this.eta(eta)}.`,
            ...ahead.map((line: string): string => `   ahead: ${line}`),
            `   ${this.keepWaiting(statusPath)}`,
        ].join('\n');
    }

    /** The instruction every wait message ends with — see the class docblock for why it says exactly this. */
    keepWaiting(statusPath: string): string {
        return 'This build starts by itself when a slot frees: keep waiting on this same command. Do not ' +
            're-run it, start another build, or poll the queue every few seconds — the queue is ' +
            `${statusPath} and \`pnpm wp-build-queue\` prints it.`;
    }

    private eta(ms: number | null): string {
        return ms === null
            ? 'unknown (no finished build of this repo and stage in the ledger yet)'
            : `in ~${this.duration(ms)}`;
    }

    // A running build shows its queue WAIT and its BUILD time as two numbers (#1483): a 28-minute wait
    // beside a 1-minute build and a 30-minute CPU-starved build are different problems, and one figure hid which.
    private describeRunning(entry: QueueEntry, nowMs: number): string {
        return `${this.where(entry.repo, entry.tree, entry.branch, entry.by, entry.ticket)} running — waited ` +
            `${this.duration(entry.startedMs - entry.enqueuedMs)}, building ${this.duration(nowMs - entry.startedMs)}` +
            `${entry.hotfix ? ' [HOTFIX]' : ''} id=${entry.id} ` +
            `memory ${this.profiles.gb(entry.rssMb)} now of ${this.profiles.gb(entry.expectedPeakMb)} expected`;
    }

    // Outside the queue there was no wait to report — only the build time.
    private describeOutside(build: RunningBuild, nowMs: number): string {
        return `${this.where(build.repo, build.tree, build.branch, build.by, build.ticket)} running — building ` +
            `${this.duration(nowMs - build.startedMs)} (outside the queue) id=${build.id}`;
    }

    private describeQueued(entry: QueueEntry, nowMs: number): string {
        return `${this.where(entry.repo, entry.tree, entry.branch, entry.by, entry.ticket)} queued — waiting ` +
            `${this.duration(nowMs - entry.enqueuedMs)}${entry.hotfix ? ' [HOTFIX]' : ''} id=${entry.id} ` +
            `expected memory ${this.profiles.gb(entry.expectedPeakMb)}`;
    }

    private describeWaiting(entry: QueueEntry, position: number, snapshot: BuildQueueSnapshot, homeDir: string): string {
        return `${this.describeQueued(entry, snapshot.nowMs)}, estimated start ` +
            this.eta(this.estimateMs(entry, position, snapshot.max, homeDir));
    }

    // eslint-disable-next-line @typescript-eslint/max-params
    private where(repo: string, tree: string, branch: string, by: string, ticket: string): string {
        return `${repo} [tree=${tree || 'primary'}] branch=${branch || '?'} ticket=${ticket || '?'} stage=${by}`;
    }
}
