import { MemorySampleDto } from '@webpieces/tooling-common';

import * as path from 'path';

import { BuildDaemonPolicy, DaemonEntry, DaemonLimits, EmergencyAdmission, HotfixAdmission } from './build-daemon-policy';
import { QueuePriority } from './build-daemon-protocol';
import { ProcessTreeDto } from './process-forest';

/** How many of the biggest memory users the alert and the status view name. */
export const TOP_PROCESSES = 5;

/** Everything one view of the daemon shows. Data-only. */
export class DaemonSnapshot {
    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        readonly nowMs: number,
        readonly version: string,
        readonly pid: number,
        readonly sample: MemorySampleDto | null,
        readonly band: string,
        /** (#1511) The band in plain words, naming the marks — `BuildDaemonPolicy.bandSentence`. */
        readonly bandSentence: string,
        readonly limits: DaemonLimits,
        readonly running: readonly DaemonEntry[],
        readonly waiting: readonly DaemonEntry[],
        readonly holdReason: string,
        readonly top: readonly string[],
        /** (#1578) One line per build tree the daemon did NOT admit — `NOT admitted: <root command> <GB> <age>`. */
        readonly unadmitted: readonly string[],
    ) {}
}

/**
 * The words the build daemon shows (#1495): `pnpm wp-build-queue`, `~/.webpieces/build-queue.status.md`, and
 * the desktop alert. ONE renderer, so the file an agent watches and the command it runs never disagree.
 */
export class BuildDaemonView {
    private readonly policy = new BuildDaemonPolicy();

    /** `1m 05s`. */
    duration(ms: number): string {
        const total = Math.max(0, Math.round(ms / 1000));
        return `${String(Math.floor(total / 60))}m ${String(total % 60).padStart(2, '0')}s`;
    }

    render(s: DaemonSnapshot): string {
        const lines = [
            `# Build queue — wp-buildd ${s.version || '(from source)'}, pid ${String(s.pid)}`,
            `Updated ${new Date(s.nowMs).toISOString()}.`,
            '',
            `Memory: ${this.memoryLine(s)}`,
            `Band: ${s.band} — ${s.bandSentence}.`,
            `Marks: at ${this.policy.mark(s.limits.refuseMb)} new builds wait (refuse); after that, admission resumes ` +
                `once memory cools to ${this.policy.mark(s.limits.resumeMb)} (resume); at ` +
                `${this.policy.mark(s.limits.killMb)} the newest build is stopped to avoid swapping (kill); a NORMAL ` +
                `deploy is admitted only below ${this.policy.mark(s.limits.deployAdmitMb)} (deploy admit).`,
            ...(s.limits.marksProblem === '' ? [] : [`Marks config ignored: ${s.limits.marksProblem}.`]),
            `Builds: ${String(s.running.length)} running on ${String(this.slots(s.running))} of ` +
                `${String(s.limits.max)} slots, ${String(s.waiting.length)} waiting (a build is never refused; a deploy ` +
                'takes 2 slots and is never pre-empted).',
            '',
            '## Running',
            ...(s.running.length === 0 ? ['- (none)'] : s.running.map((e: DaemonEntry): string => this.runningLine(e, s.nowMs))),
            '',
            '## Waiting',
            ...(s.waiting.length === 0 ? ['- (none)'] : s.waiting.map(
                (e: DaemonEntry, i: number): string => this.waitingLine(e, i + 1, s.nowMs))),
        ];
        if (s.unadmitted.length > 0) {
            lines.push('', '## Builds the daemon did not admit',
                'Started outside `wp-build`, so nothing queued them. Their memory counts toward admission (and each one ' +
                    'younger than 2 h takes a slot), but the daemon NEVER stops them — run builds through ' +
                    '`pnpm wp-build <tracker> <number> -- <command>`.',
                ...s.unadmitted.map((line: string): string => `- ${line}`));
        }
        if (s.waiting.length > 0 && s.holdReason !== '') lines.push('', `Why the next build is not admitted: ${s.holdReason}.`);
        if (s.top.length > 0) lines.push('', `Biggest memory users: ${s.top.join(', ')}.`);
        return `${lines.join('\n')}\n`;
    }

    /**
     * The alert's text (#1511), raised only at the kill mark: the three marks in plain words, what the daemon is
     * doing about it (`action`), used/total, who waits, and what is holding the memory.
     */
    alertText(s: DaemonSnapshot, action: string): string {
        const marks = `You hit ${this.policy.mark(s.limits.refuseMb)} of memory, so new builds are waiting. We start ` +
            `admitting again once memory cools down to ${this.policy.mark(s.limits.resumeMb)}. If memory reaches ` +
            `${this.policy.mark(s.limits.killMb)} we will stop builds to avoid swapping.`;
        const outside = s.unadmitted.length === 0 ? '' : `\n\nBuilds the daemon did not admit (never stopped by it): ${s.unadmitted.join(', ')}.`;
        return `${marks}\n\n${action}.\n\nMemory: ${this.memoryLine(s)}\n${String(s.waiting.length)} build(s) waiting, ` +
            `${String(s.running.length)} running.\n\nBiggest memory users: ${s.top.join(', ') || '(unknown)'}.${outside}`;
    }

    /**
     * (#1508) The alert an EMERGENCY admission raises at once: what was admitted, who escalated it, and which guard
     * rails it went past — so the human knows the daemon did not decide this on its own.
     */
    emergencyAlertText(s: DaemonSnapshot, emergency: EmergencyAdmission): string {
        const e = emergency.entry;
        const a = e.announced;
        const how = e.levelSetByHand
            ? `\`pnpm wp-build-queue --priority ${e.id.slice(0, 8)} EMERGENCY\``
            : `\`--priority EMERGENCY\` on its own \`${a.stage}\` command (pid ${String(a.pid)})`;
        return `EMERGENCY ${e.kind} admitted at once: ${path.basename(a.repo)} branch=${a.branch || '?'} ` +
            `ticket=${a.ticket || '?'} stage=${a.stage} (id ${e.id}) attested=human.\n\nEscalated by a human who typed ` +
            `\`human\` at the "are you a human?" prompt, with ${how}.\n\n` +
            `It bypassed: ${emergency.bypassed}. It is never pre-empted; past the ${this.policy.mark(s.limits.killMb)} ` +
            `kill mark the daemon stops the newest OTHER build instead.\n\nMemory: ${this.memoryLine(s)}`;
    }

    /**
     * (#1584) The alert a HOTFIX admission raises at once: what was admitted, who asked for it (an AI agent or a
     * human — `attested=`), how, which running builds it pre-empted to make room, and what else it went past.
     */
    hotfixAlertText(s: DaemonSnapshot, hotfix: HotfixAdmission): string {
        const e = hotfix.entry;
        const a = e.announced;
        const who = e.attested === '' ? 'unknown' : e.attested;
        const how = e.levelSetByHand
            ? `\`pnpm wp-build-queue --priority ${e.id.slice(0, 8)} HOTFIX\``
            : `\`--priority HOTFIX\` on its own \`${a.stage}\` command (pid ${String(a.pid)})`;
        const stopped = hotfix.displaced.length === 0
            ? 'It stopped nothing: its slots were free.'
            : `To make room it pre-empted ${String(hotfix.displaced.length)} build(s), the newest first: ` +
                `${hotfix.displaced.map((d: DaemonEntry): string => `${path.basename(d.announced.repo)} ` +
                    `branch=${d.announced.branch || '?'} stage=${d.announced.stage} (id ${d.id})`).join('; ')}. ` +
                'Each re-runs by itself, first in line.';
        return `HOTFIX ${e.kind} admitted at once: ${path.basename(a.repo)} branch=${a.branch || '?'} ` +
            `ticket=${a.ticket || '?'} stage=${a.stage} (id ${e.id}) attested=${who}.\n\nRequested by ` +
            `${this.requester(who)}, with ${how}.\n\n` +
            `${stopped}\n\nIt bypassed: ${hotfix.bypassed}. It is never pre-empted itself.\n\nMemory: ${this.memoryLine(s)}`;
    }

    // (#1584) `attested=` in words.
    private requester(attested: string): string {
        if (attested === 'agent') return 'an AI agent (its command ran under an AI harness)';
        if (attested === 'human') return 'a human (no AI harness ran the command)';
        return 'an unknown caller';
    }

    /**
     * The biggest memory users, ONE line per process TREE (#1578, see ProcessForest): an admitted build by its
     * ticket, a build the daemon did not admit marked `NOT admitted:`, anything else by its root command (an
     * app by its name), each with that tree's OWN age once it has run an hour — "nx serve lang-angular 5.0 GB
     * (21 h old)".
     */
    topProcesses(trees: readonly ProcessTreeDto[], running: readonly DaemonEntry[]): string[] {
        const tickets = new Map<string, string>();
        for (const e of running) tickets.set(e.id, e.announced.ticket || e.announced.stage);
        return [...trees]
            .sort((a: ProcessTreeDto, b: ProcessTreeDto): number => b.mb - a.mb)
            .slice(0, TOP_PROCESSES)
            .map((t: ProcessTreeDto): string => {
                if (t.admittedId !== '') return `admitted build ${tickets.get(t.admittedId) ?? t.admittedId} ${this.policy.gb(t.mb)}`;
                return `${t.unadmittedBuild ? 'NOT admitted: ' : ''}${this.nameOf(t.rootCommand)} ${this.policy.gb(t.mb)}${this.age(t)}`;
            });
    }

    /** (#1578) Every build tree the daemon did not admit, biggest first — `NOT admitted: <root command> <GB> <age>`. */
    unadmittedBuilds(trees: readonly ProcessTreeDto[]): string[] {
        return trees
            .filter((t: ProcessTreeDto): boolean => t.unadmittedBuild)
            .sort((a: ProcessTreeDto, b: ProcessTreeDto): number => b.mb - a.mb)
            .map((t: ProcessTreeDto): string =>
                `NOT admitted: ${this.nameOf(t.rootCommand)} ${this.policy.gb(t.mb)} ${this.ageWords(t.ageSec)} old` +
                `${t.countsTowardSlots() ? '' : ' (not taking a slot: older than 2 h)'}`);
    }

    // `7 min`, `3 h`.
    private ageWords(sec: number): string {
        return sec < 3600 ? `${String(Math.floor(sec / 60))} min` : `${String(Math.floor(sec / 3600))} h`;
    }

    private age(t: ProcessTreeDto): string {
        return t.ageSec >= 3600 ? ` (${String(Math.floor(t.ageSec / 3600))} h old)` : '';
    }

    private nameOf(command: string): string {
        const app = /([^/]+)\.app\//.exec(command);
        if (app !== null) return app[1];
        const words = command.split(/\s+/).filter((w: string): boolean => w !== '');
        if (words.length === 0) return '(unknown)';
        words[0] = words[0].split('/').pop() ?? words[0];
        const name = words.slice(0, 5).join(' ');
        return name.length > 72 ? `${name.slice(0, 71)}…` : name;
    }

    private slots(entries: readonly DaemonEntry[]): number {
        return entries.reduce((sum: number, e: DaemonEntry): number => sum + e.weight, 0);
    }

    private memoryLine(s: DaemonSnapshot): string {
        if (s.sample === null) return 'unknown — this OS gave no usable reading, so only the build count decides.';
        const used = s.sample.totalMb - s.sample.availableMb;
        return `used ${this.policy.gb(used)} of ${this.policy.gb(s.sample.totalMb)} (${this.policy.gb(s.sample.availableMb)} ` +
            `reclaimable), swap ${this.policy.gb(s.sample.swapUsedMb)}, ${this.swapLine(s.sample)}, ` +
            `pressure ${s.sample.pressure}.`;
    }

    // (#1527) `swapping out 35 MB/s, in 4 MB/s, compressed 14.8 GB` — `unknown` where the probe could not say.
    private swapLine(sample: MemorySampleDto): string {
        const rate = (mbps: number | null): string => (mbps === null ? 'unknown' : `${String(mbps)} MB/s`);
        const compressed = sample.compressorMb === null ? 'unknown' : this.policy.gb(sample.compressorMb);
        return `swapping out ${rate(sample.swapOutMbps)}, in ${rate(sample.swapInMbps)}, compressed ${compressed}`;
    }

    private who(e: DaemonEntry): string {
        const a = e.announced;
        // Same field order as the ledger listing: branch, ticket (#1491; '?' from a client that sent none), stage.
        return `${a.repo} [tree=${a.tree || 'primary'}] branch=${a.branch || '?'} ticket=${a.ticket || '?'} ` +
            `stage=${a.stage}${a.hotfix && e.level !== QueuePriority.HOTFIX ? ' [HOTFIX]' : ''}${e.priority ? ' [PRIORITY]' : ''}` +
            `${e.level === QueuePriority.NORMAL ? '' : ` [${e.level}]`}`;
    }

    private runningLine(e: DaemonEntry, nowMs: number): string {
        return `- ${this.who(e)} — waited ${this.duration(e.startedMs - e.announced.enqueuedMs)}, building ` +
            `${this.duration(nowMs - e.startedMs)}, memory ${this.policy.gb(e.lastMb)} (peak ${this.policy.gb(e.peakMb)})` +
            `, pre-empted ${String(e.preemptions)}x, ${this.size(e)}, pid ${String(e.announced.pid)}, id ${e.id}`;
    }

    private waitingLine(e: DaemonEntry, position: number, nowMs: number): string {
        const needs = e.preemptions > 0 ? `, pre-empted ${String(e.preemptions)}x (needs ~${this.policy.gb(e.observedMb)})` : '';
        const priority = `priority=${String(e.effectivePriority)}${e.levelSetByHand ? ' (set by hand)' : ''}`;
        return `${String(position)}. ${this.who(e)} — waiting ${this.duration(nowMs - e.announced.enqueuedMs)}${needs}, ` +
            `${priority}, ${this.size(e)}, pid ${String(e.announced.pid)}, id ${e.id}`;
    }

    // `kind=deploy weight=2` (#1504) — the same spelling as the ledger's QUEUED / START rows.
    private size(e: DaemonEntry): string {
        return `kind=${e.kind} weight=${String(e.weight)}`;
    }
}
