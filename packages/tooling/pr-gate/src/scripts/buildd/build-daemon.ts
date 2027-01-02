import * as fs from 'fs';
import * as path from 'path';
import { injectable } from 'inversify';
import {
    AbandonedBuild, BuildMemoryDto, BuildMemoryMarkOrder, BuildsLog, DEFAULT_KILL_MARK_FRACTION, DEFAULT_MAX_CONCURRENT_BUILDS,
    DEFAULT_REFUSE_MARK_FRACTION, DEFAULT_RESUME_MARK_FRACTION, DEFAULT_KIND_PRIORITY, HOME_CONFIG_DIR, HomeConfig, HomeConfigService,
    MemoryReading,
} from '@webpieces/rules-config';
import {
    AtomicFile, MachineApi, MemoryProbeApi, MemorySampleDto, ProcessRowDto, ScheduledTaskDto, TaskDto, TimerApi,
} from '@webpieces/tooling-common';
import { toError } from '@webpieces/tooling-common/to-error';
import { BranchIdentity } from '@webpieces/repo-workflow-core';

import { BuildDaemonHostApi, DaemonConnection, DaemonServer } from './build-daemon-host-api';
import { BuildDaemonLock } from './build-daemon-lock';
import {
    BAND_KILLING, BuildDaemonPolicy, DaemonEntry, DaemonLimits, EmergencyAdmission, HotfixAdmission,
} from './build-daemon-policy';
import {
    AcquireMessage, AdmitMessage, BUILD_QUEUE_STATUS_FILE, BUILDD_LOG_FILE, BUILDD_PROTOCOL, BUILDD_SOCKET_FILE,
    DaemonMessage, HelloMessage, PreemptMessage, PrioritizeMessage, RejectMessage, ReleaseMessage, ReleaseVersion, StatusMessage,
    QueuePriority, QueuePriorityReader, TakeoverMessage, UpgradeAdvice, WaitMessage, WORK_KIND_DEPLOY,
} from './build-daemon-protocol';
import { BuildDaemonView, DaemonSnapshot } from './build-daemon-view';
import { AdmittedRoot, ProcessForest, ProcessTreeDto } from './process-forest';

/** The ONE memory sampler's cadence (#1495). */
export const DAEMON_TICK_MS = 10_000;
/** The daemon exits after this long with nothing running or waiting. */
export const DAEMON_IDLE_EXIT_MS = 30 * 60_000;
/** At most one desktop alert this often. */
export const DAEMON_ALERT_EVERY_MS = 30 * 60_000;
/** At most one pre-emption per this many ticks, so the last one's freed memory shows in a reading first. */
export const PREEMPT_EVERY_TICKS = 2;
/** How long a newer daemon waits for an older one to hand over before it gives up. */
export const TAKEOVER_TIMEOUT_MS = 10_000;
const MB_PER_GB = 1024;

/**
 * `wp-buildd` — THE machine-wide build daemon (#1495). It DECIDES, it never RUNS: every build stays a child
 * of the `wp-*` command that asked for it, so restarting or upgrading the daemon never kills a build.
 *
 *   • EXACTLY ONE: `BuildDaemonLock` on start; a second starter sees a live holder and exits — unless it is
 *     NEWER, in which case it asks the holder to hand over (`takeover`) and takes the lock and socket.
 *   • STATELESS: everything it knows, its clients told it. A client that loses the daemon reconnects and
 *     re-announces "running since T" or "waiting since T", so a crash or an upgrade loses nothing.
 *   • ONE SAMPLER: every `DAEMON_TICK_MS`, one memory reading and one process table — every running build's
 *     tree memory from it — and ONE `MEM` row in `~/.webpieces/builds.log` while anything runs or waits.
 *   • SLOTS AND KINDS (#1504): `max` counts slots — a deploy occupies 2. Only a BUILD is ever pre-empted.
 *   • BUILDS ARE NEVER REFUSED (#1508): they wait for memory and slots, nothing else. A NORMAL DEPLOY joining while
 *     used memory is at or above the deploy admit mark gets `reject` — the next deploy carries its changes too.
 *     A NORMAL deploy already WAITING is held to the same mark on every decision (#1539), so lowering
 *     `deployAdmitMarkGb` rejects the waiting ones too, within one tick. Terraform always queues.
 *   • PRIORITY LEVELS (#1508): HIGH waits at the front of the line; EMERGENCY is admitted at once past the band
 *     and the slots, is never pre-empted, and raises a desktop alert naming who escalated it and what it bypassed.
 *     HOTFIX (#1584, `/hotfix/` branches only) is admitted at once past the band; when its slots are not free the
 *     newest running builds are pre-empted (requeued at the FRONT) to make room. It is never pre-empted itself, and
 *     raises a desktop alert naming who asked for it (agent or human) and which builds it stopped.
 *   • THE POLICY is `BuildDaemonPolicy`'s three used-memory marks (#1511): refuse (builds wait), resume (after a
 *     refusal, admit again once memory cools to it) and kill (pre-empt the newest build and raise the desktop
 *     alert). The daemon holds the one piece of state the policy needs — whether it is COOLING since a refusal.
 *     The status view and the desktop alert render through `BuildDaemonView`.
 *   • A CLIENT GONE MID-BUILD (#1506): when an admitted client's connection closes while its build still runs,
 *     the daemon frees the slot AND writes the build's `DONE-FAIL reason=client-gone` row — a killed process
 *     group never writes its own — unless a DONE row already pairs it.
 *   • IDLE EXIT after `DAEMON_IDLE_EXIT_MS` with nothing running or waiting.
 */
@injectable()
export class BuildDaemon {
    private readonly policy = new BuildDaemonPolicy();
    private readonly view = new BuildDaemonView();
    private readonly forest = new ProcessForest();
    /** (#1578) The last tick's process table, grouped into trees — admitted builds, unadmitted builds, the rest. */
    private trees: ProcessTreeDto[] = [];
    private readonly versions = new ReleaseVersion();
    private readonly branches = new BranchIdentity();
    private readonly entries = new Map<string, DaemonEntry>();
    private readonly connections = new Set<DaemonConnection>();
    private version = '';
    private home = '';
    private server: DaemonServer | null = null;
    private tickTask: ScheduledTaskDto | null = null;
    private sample: MemorySampleDto | null = null;
    private processes: ProcessRowDto[] | null = null;
    private holdReason = '';
    /** (#1511) True from the moment used memory reached the refuse mark until it cooled to the resume mark. */
    private cooling = false;
    /** (#1511) The build pre-empted on the CURRENT tick, for the alert; null when none was. */
    private stoppedThisTick: DaemonEntry | null = null;
    private lastMarksProblem = '';
    private ticks = 0;
    private lastPreemptTick = Number.NEGATIVE_INFINITY;
    private lastAlertMs = Number.NEGATIVE_INFINITY;
    private lastBusyMs = 0;
    private lastConfig: HomeConfig | null = null;
    private stopping = false;
    private stopped: (reason: string) => void = (): void => undefined;

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        private readonly host: BuildDaemonHostApi,
        private readonly lock: BuildDaemonLock,
        private readonly machine: MachineApi,
        private readonly timer: TimerApi,
        private readonly memory: MemoryProbeApi,
        private readonly homeConfig: HomeConfigService,
        private readonly buildsLog: BuildsLog,
        private readonly atomic: AtomicFile,
    ) {}

    socketPath(home: string): string {
        return path.join(home, HOME_CONFIG_DIR, BUILDD_SOCKET_FILE);
    }

    statusPath(home: string): string {
        return path.join(home, HOME_CONFIG_DIR, BUILD_QUEUE_STATUS_FILE);
    }

    logPath(home: string): string {
        return path.join(home, HOME_CONFIG_DIR, BUILDD_LOG_FILE);
    }

    /** Run as the daemon of `version` until it stops; resolves with why it stopped. */
    async run(version: string): Promise<string> {
        this.version = version;
        this.home = this.machine.homeDir();
        const refused = await this.takeLock();
        if (refused !== '') {
            this.log(refused);
            return refused;
        }
        const done = new Promise<string>((resolve: (reason: string) => void): void => {
            this.stopped = resolve;
        });
        await this.sampleNow();
        this.lastBusyMs = this.timer.now();
        this.server = await this.host.listen(this.socketPath(this.home), (c: DaemonConnection): void => this.accept(c));
        this.log(`started: wp-buildd ${version || '(from source)'} pid ${String(this.machine.pid())}`);
        this.writeStatus();
        this.scheduleTick();
        return done;
    }

    // ─── ONE DAEMON ───────────────────────────────────────────────────────────────────────────────────

    // '' once the lock is ours; else why this daemon does not run.
    private async takeLock(): Promise<string> {
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const holder = this.lock.acquire(this.home, this.version, this.timer.now());
            if (holder === null) return '';
            if (!this.versions.isNewer(this.version, holder.version)) {
                return `not started: wp-buildd ${holder.version || '(from source)'} (pid ${String(holder.pid)}) ` +
                    'already runs and is not older than this one';
            }
            const handedOver = await this.askToHandOver(holder.version);
            if (!handedOver) return `not started: wp-buildd ${holder.version} did not hand over to ${this.version}`;
        }
        return 'not started: the lock was not free after the older daemon handed over';
    }

    // Ask the running (older) daemon to hand over, and wait until it has closed its end.
    private async askToHandOver(olderVersion: string): Promise<boolean> {
        const connection = await this.host.connect(this.socketPath(this.home));
        if (connection === null) return false;
        this.log(`taking over from wp-buildd ${olderVersion}`);
        return new Promise<boolean>((resolve: (ok: boolean) => void): void => {
            let accepted = false;
            const deadline = this.timer.scheduleHoldingProcess(TAKEOVER_TIMEOUT_MS, new TaskDto(
                'buildd takeover deadline', (): void => resolve(false)));
            connection.onMessage((m: DaemonMessage): void => {
                if (m instanceof TakeoverMessage) accepted = m.accepted;
            });
            connection.onClose((): void => {
                deadline.cancel();
                resolve(accepted);
            });
            connection.send(new TakeoverMessage(this.version, false));
        });
    }

    private stop(reason: string): void {
        this.stopping = true;
        this.tickTask?.cancel();
        for (const connection of [...this.connections]) connection.close();
        this.server?.close();
        this.lock.release(this.home, this.version);
        this.log(`stopped: ${reason}`);
        this.stopped(reason);
    }

    // ─── MESSAGES ─────────────────────────────────────────────────────────────────────────────────────

    private accept(connection: DaemonConnection): void {
        this.connections.add(connection);
        connection.onMessage((m: DaemonMessage): void => this.handle(connection, m));
        connection.onClose((): void => this.drop(connection));
    }

    private handle(connection: DaemonConnection, m: DaemonMessage): void {
        if (m instanceof HelloMessage) {
            const advice = this.versions.isNewer(this.version, m.version) ? new UpgradeAdvice(this.version) : null;
            connection.send(new HelloMessage(BUILDD_PROTOCOL, this.version, advice));
        } else if (m instanceof AcquireMessage) {
            this.acquire(connection, m);
        } else if (m instanceof ReleaseMessage) {
            const entry = this.entries.get(m.id);
            this.entries.delete(m.id);
            connection.send(new ReleaseMessage(m.id, entry === undefined ? 0 : entry.peakMb));
            if (entry !== undefined) this.log(`release ${m.id} (peak ${String(entry.peakMb)} MB)`);
            this.reconcile();
        } else if (m instanceof StatusMessage) {
            connection.send(new StatusMessage(this.view.render(this.snapshot())));
        } else if (m instanceof PrioritizeMessage) {
            connection.send(this.prioritize(m));
        } else if (m instanceof TakeoverMessage) {
            const accepted = this.versions.isNewer(m.version, this.version);
            connection.send(new TakeoverMessage(this.version, accepted));
            if (accepted) this.stop(`taken over by wp-buildd ${m.version}`);
        }
    }

    private acquire(connection: DaemonConnection, m: AcquireMessage): void {
        const entry = new DaemonEntry(m, connection);
        // (#1584) The client refuses a HOTFIX off a `/hotfix/` branch before it joins; one that arrives anyway (a
        // client that skipped the check) is read as NORMAL, so HOTFIX can never become every build's default.
        if (entry.level === QueuePriority.HOTFIX && !this.branches.isHotfix(m.branch)) {
            this.log(`acquire ${m.id}: HOTFIX from branch ${m.branch || '?'}, which has no /hotfix/ segment — read as NORMAL`);
            entry.level = QueuePriority.NORMAL;
            entry.attested = '';
        }
        const known = this.entries.get(m.id);
        const refusal = known === undefined ? this.deployRefusal(entry) : '';
        if (refusal !== '') {
            connection.send(new RejectMessage(m.id, refusal));
            this.log(`reject ${m.id} ${m.repo} stage=${m.stage}: ${refusal}`);
            return;
        }
        if (known !== undefined) {
            entry.lastMb = known.lastMb;
            entry.peakMb = known.peakMb;
            entry.observedMb = known.observedMb;
        }
        this.entries.set(m.id, entry);
        this.lastBusyMs = this.timer.now();
        this.log(`acquire ${m.id} ${m.repo} stage=${m.stage} kind=${entry.kind} weight=${String(entry.weight)} ` +
            `priority=${entry.level}${entry.attested === '' ? '' : ` attested=${entry.attested}`}` +
            `${m.running ? ' (re-announced, running)' : ''}`);
        if (entry.running()) connection.send(new AdmitMessage(m.id));
        this.reconcile();
    }

    // (#1508) Why a FIRST join is rejected, or ''. Only a NORMAL deploy from a client that understands `reject` —
    // never a build or terraform run, never a re-announce, never HIGH or EMERGENCY — and only while used memory is
    // at or above the deploy admit mark.
    private deployRefusal(entry: DaemonEntry): string {
        const m = entry.announced;
        if (!m.rejectable || m.running || entry.kind !== WORK_KIND_DEPLOY || entry.level !== QueuePriority.NORMAL) return '';
        return this.policy.deployRejection(this.usedMb(), this.limits());
    }

    // (#1539) Every WAITING entry a first join would be rejected for now — a NORMAL deploy from a client that
    // understands `reject`, at or above the deploy admit mark as ~/.webpieces/config.json says it NOW — gets the same
    // `reject` and leaves the line. Running work, HIGH and EMERGENCY, builds and terraform are never touched.
    private rejectWaitingDeploys(): void {
        for (const entry of this.waiting()) {
            const refusal = this.deployRefusal(entry);
            if (refusal === '') continue;
            this.entries.delete(entry.id);
            entry.connection.send(new RejectMessage(entry.id, refusal));
            this.log(`reject-while-waiting ${entry.id} ${entry.announced.repo} stage=${entry.announced.stage}: ${refusal}`);
        }
    }

    // (#1508) Re-level ONE waiting entry by hand. The entry re-levelled is never running — EMERGENCY admits on the
    // next decision; (#1584) HOTFIX admits on the next decision too, pre-empting running builds for its slots, and
    // only for an entry whose own branch carries the `/hotfix/` segment.
    private prioritize(m: PrioritizeMessage): PrioritizeMessage {
        const level = new QueuePriorityReader().parse(m.level);
        if (level === null) {
            return new PrioritizeMessage(m.id, '', `no priority level was given — pass ${QueuePriority.NORMAL}, ` +
                `${QueuePriority.HIGH}, ${QueuePriority.HOTFIX} or ${QueuePriority.EMERGENCY} (a numeric priority or ` +
                '--first is no longer understood)', '');
        }
        const matches = [...this.entries.values()].filter((e: DaemonEntry): boolean => m.id !== '' && e.id.startsWith(m.id));
        if (matches.length === 0) return new PrioritizeMessage(m.id, '', `no build or deploy with id ${m.id} is in line`, '');
        if (matches.length > 1) {
            return new PrioritizeMessage(m.id, '',
                `${m.id} matches ${String(matches.length)} entries (${matches.map((e: DaemonEntry): string => e.id).join(', ')})`,
                '');
        }
        const entry = matches[0];
        if (entry.running()) {
            return new PrioritizeMessage(entry.id, entry.level, `${entry.id} is already running — a priority level only ` +
                'orders the WAITING line, and nothing running is ever stopped for it', entry.attested);
        }
        if (level === QueuePriority.HOTFIX && !this.branches.isHotfix(entry.announced.branch)) {
            return new PrioritizeMessage(entry.id, entry.level, `${entry.id} is on branch ` +
                `${entry.announced.branch || '?'}, and ${QueuePriority.HOTFIX} is only for work from a branch containing ` +
                `the exact /hotfix/ segment — ${QueuePriority.HIGH} puts it at the front of the line instead`, entry.attested);
        }
        entry.level = level;
        entry.attested = m.attested;
        entry.levelSetByHand = true;
        this.log(`prioritize ${entry.id} → ${level}${m.attested === '' ? '' : ` attested=${m.attested}`}`);
        this.reconcile();
        return new PrioritizeMessage(entry.id, level, '', entry.attested);
    }

    // A client's connection closed: its process is gone (or restarting), so is its build's claim.
    private drop(connection: DaemonConnection): void {
        this.connections.delete(connection);
        for (const entry of [...this.entries.values()]) {
            if (entry.connection !== connection) continue;
            this.entries.delete(entry.id);
            this.log(`drop ${entry.id}: its client went away`);
            // A daemon that is stopping closed this connection itself; that client lives on and reconnects.
            if (entry.running() && !this.stopping) this.writeClientGone(entry);
        }
        this.reconcile();
    }

    // (#1506) The client died mid-build without its DONE row — the ledger gets one from the daemon instead.
    private writeClientGone(entry: DaemonEntry): void {
        const now = this.timer.now();
        const closed = this.buildsLog.clientGone(new AbandonedBuild(
            entry.id, entry.announced.pid, entry.announced.enqueuedMs, entry.preemptions > 0, [...this.entries.keys()],
            now, Math.max(0, now - entry.startedMs), entry.peakMb > 0 ? entry.peakMb : null), this.home);
        for (const id of closed) this.log(`client-gone ${id}: wrote its DONE-FAIL reason=client-gone row`);
    }

    // ─── DECISIONS ────────────────────────────────────────────────────────────────────────────────────

    // Admit whoever the band allows, tell every waiter where it stands, and rewrite the status file.
    private reconcile(): void {
        if (this.stopping) return;
        this.rejectWaitingDeploys();
        const limits = this.limits();
        // (#1578) A build tree the daemon did not admit still takes a slot (and its memory is already in "used"),
        // so the daemon never reads "2 running" while ten unqueued builds share the machine.
        const outside = this.unadmittedSlots();
        const decision = this.policy.admit(this.usedMb(), limits, this.cooling, this.runningSlots() + outside, this.waiting(),
            this.running());
        for (const hotfix of decision.hotfixes) {
            for (const victim of hotfix.displaced) this.preemptForHotfix(victim, hotfix.entry);
        }
        for (const entry of decision.admit) {
            entry.admitted = true;
            entry.startedMs = this.timer.now();
            entry.connection.send(new AdmitMessage(entry.id));
            this.log(`admit ${entry.id}`);
        }
        for (const emergency of decision.emergencies) this.alertEmergency(emergency);
        for (const hotfix of decision.hotfixes) this.alertHotfix(hotfix);
        this.holdReason = decision.holdReason === '' || outside === 0 ? decision.holdReason
            : `${decision.holdReason} (${String(outside)} slot(s) held by builds the daemon did not admit — see the status file)`;
        const waiting = this.waiting();
        waiting.forEach((entry: DaemonEntry, index: number): void => {
            const wait = new WaitMessage(entry.id, index + 1, waiting.length, this.holdReason);
            const key = JSON.stringify(wait);
            if (key === entry.lastWaitSent) return;
            entry.lastWaitSent = key;
            entry.connection.send(wait);
        });
        this.writeStatus();
    }

    private tick(): void {
        void this.sampleNow().then((): void => {
            this.ticks += 1;
            this.stoppedThisTick = null;
            this.measureBuilds();
            this.considerPreempting();
            this.reconcile();
            if (this.entries.size > 0) this.writeMemRow();
            if (this.entries.size > 0) this.lastBusyMs = this.timer.now();
            if (this.timer.now() - this.lastBusyMs >= DAEMON_IDLE_EXIT_MS) {
                this.stop(`idle for ${String(DAEMON_IDLE_EXIT_MS / 60_000)} minutes`);
                return;
            }
            this.considerAlert();
            this.scheduleTick();
        }, (err: Error): void => {
            this.log(`tick failed: ${toError(err).message}`);
            this.scheduleTick();
        });
    }

    private scheduleTick(): void {
        this.tickTask = this.timer.schedule(DAEMON_TICK_MS, new TaskDto('buildd tick', (): void => this.tick()));
    }

    private considerPreempting(): void {
        if (this.ticks - this.lastPreemptTick < PREEMPT_EVERY_TICKS) return;
        const decision = this.policy.preempt(this.usedMb(), this.limits(), this.running());
        const victim = decision.victim;
        if (victim === null) return;
        this.lastPreemptTick = this.ticks;
        victim.observedMb = Math.max(victim.peakMb, victim.lastMb);
        victim.preemptions += 1;
        victim.admitted = false;
        this.stoppedThisTick = victim;
        const reason = `used memory ${this.policy.gb(this.usedMb() ?? 0)} reached the ` +
            `${this.policy.mark(this.limits().killMb)} kill mark; this was the most recently started build`;
        victim.connection.send(new PreemptMessage(victim.id, reason));
        this.log(`preempt ${victim.id} (${String(victim.observedMb)} MB, preemption ${String(victim.preemptions)})`);
    }

    // (#1584) Stop one running build to make room for a HOTFIX: the same stop as at the kill mark — it is requeued at
    // the FRONT (pre-empted), its observed size remembered, and it re-runs by itself once admitted again.
    private preemptForHotfix(victim: DaemonEntry, hotfix: DaemonEntry): void {
        victim.observedMb = Math.max(victim.peakMb, victim.lastMb);
        victim.preemptions += 1;
        victim.admitted = false;
        const a = hotfix.announced;
        const reason = `a HOTFIX ${hotfix.kind} (${path.basename(a.repo)} branch=${a.branch || '?'}, id ${hotfix.id}) needed ` +
            'its slots; this was the most recently started build';
        victim.connection.send(new PreemptMessage(victim.id, reason));
        this.log(`preempt ${victim.id} for HOTFIX ${hotfix.id} (${String(victim.observedMb)} MB, preemption ` +
            `${String(victim.preemptions)})`);
    }

    // (#1511) The desktop alert: ONLY at the kill mark — a build merely waiting below it is no reason to interrupt
    // a person — at most once per DAEMON_ALERT_EVERY_MS. It says which build it stopped, or why it could not stop
    // one (the memory is held by something no pre-emption can free).
    private considerAlert(): void {
        const limits = this.limits();
        const used = this.usedMb();
        if (this.policy.band(used, limits, this.cooling) !== BAND_KILLING) return;
        if (this.timer.now() - this.lastAlertMs < DAEMON_ALERT_EVERY_MS) return;
        const action = this.alertAction(used ?? 0, limits);
        this.lastAlertMs = this.timer.now();
        this.host.alert('webpieces build daemon', this.view.alertText(this.snapshot(), action));
        this.log(`alert: ${action}`);
    }

    // (#1508) Every EMERGENCY admission tells the human at once — the guard rails were bypassed on purpose.
    private alertEmergency(emergency: EmergencyAdmission): void {
        this.host.alert('webpieces build daemon — EMERGENCY', this.view.emergencyAlertText(this.snapshot(), emergency));
        this.log(`emergency ${emergency.entry.id}: admitted past ${emergency.bypassed}`);
    }

    // (#1584) Every HOTFIX admission tells the human at once — who asked for it, and which builds it stopped.
    private alertHotfix(hotfix: HotfixAdmission): void {
        this.host.alert('webpieces build daemon — HOTFIX', this.view.hotfixAlertText(this.snapshot(), hotfix));
        this.log(`hotfix ${hotfix.entry.id}: admitted past ${hotfix.bypassed}; pre-empted ` +
            `${hotfix.displaced.map((e: DaemonEntry): string => e.id).join(', ') || 'nothing'}`);
    }

    private alertAction(usedMb: number, limits: DaemonLimits): string {
        const reached = `Memory reached ${this.policy.gb(usedMb)}, past the ${this.policy.mark(limits.killMb)} kill mark`;
        const stopped = this.stoppedThisTick;
        if (stopped !== null) {
            const a = stopped.announced;
            return `${reached}, so we are stopping builds: stopped the newest build, ${path.basename(a.repo)} ` +
                `branch=${a.branch || '?'} stage=${a.stage} (id ${stopped.id}). It re-runs by itself, first in line`;
        }
        const blocked = this.policy.preempt(usedMb, limits, this.running()).blockedReason;
        const outside = this.unadmittedMb();
        const held = outside === 0 ? '' : `; builds the daemon did not admit hold ${this.policy.gb(outside)}, and it never stops those`;
        if (blocked !== '') return `${reached}, but no build can be stopped: ${blocked}${held}`;
        return `${reached}, so we are stopping builds, the newest first, one every ` +
            `${String((PREEMPT_EVERY_TICKS * DAEMON_TICK_MS) / 1000)} seconds`;
    }

    // ─── MEMORY ───────────────────────────────────────────────────────────────────────────────────────

    private async sampleNow(): Promise<void> {
        this.sample = await this.memory.sample();
        this.processes = await this.memory.processes();
        // (#1578) Grouped into trees at every reading — on start too, so the first admission already counts the
        // builds the daemon did not admit.
        this.trees = this.forest.trees(this.processes,
            this.running().map((e: DaemonEntry): AdmittedRoot => new AdmittedRoot(e.announced.pid, e.id)));
        this.cooling = this.policy.nextCooling(this.usedMb(), this.limits(), this.cooling);
    }

    // Every running build's process tree, summed from the ONE process table this tick read.
    private measureBuilds(): void {
        const running = this.running();
        // Each build's OWN subtree sum, measured per build: two builds never share a tree in practice, and
        // summing per entry keeps one build's figure independent of how the others were attributed.
        for (const entry of running) {
            const mb = this.forest.subtreeMb(this.processes, entry.announced.pid);
            entry.lastMb = mb;
            entry.peakMb = Math.max(entry.peakMb, mb);
        }
    }

    // (#1578) The memory held by build trees the daemon did not admit.
    private unadmittedMb(): number {
        return this.trees.filter((t: ProcessTreeDto): boolean => t.unadmittedBuild)
            .reduce((sum: number, t: ProcessTreeDto): number => sum + t.mb, 0);
    }

    // (#1578) The slots taken by build trees the daemon did not admit. Counted, shown — NEVER pre-empted.
    private unadmittedSlots(): number {
        return this.trees.filter((t: ProcessTreeDto): boolean => t.countsTowardSlots()).length;
    }

    private usedMb(): number | null {
        return this.sample === null ? null : this.sample.totalMb - this.sample.availableMb;
    }

    private writeMemRow(): void {
        const limits = this.limits();
        const builds = this.running().map((e: DaemonEntry): BuildMemoryDto => new BuildMemoryDto(e.id, e.lastMb));
        this.buildsLog.memory(new MemoryReading(
            this.timer.now(), this.sample, this.policy.band(this.usedMb(), limits, this.cooling), limits.refuseMb,
            limits.resumeMb, limits.killMb, builds, this.waiting().length, limits.max), this.home);
    }

    // ─── STATE ────────────────────────────────────────────────────────────────────────────────────────

    // The limits as ~/.webpieces/config.json says them NOW; a file that stops parsing keeps the last good one.
    private limits(): DaemonLimits {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            this.lastConfig = this.homeConfig.load(this.home);
            // webpieces-disable catch-must-propagate -- a half-saved edit must not stop the daemon; the next wp-* command reports the file
        } catch (err: unknown) {
            const error = toError(err);
            this.log(`config not readable, keeping the last good limits: ${error.message}`);
        }
        const config = this.lastConfig;
        const totalMb = this.sample === null ? 64 * MB_PER_GB : this.sample.totalMb;
        const marks = [
            this.markMb(config?.buildMemoryRefuseMarkGb ?? null, totalMb, DEFAULT_REFUSE_MARK_FRACTION),
            this.markMb(config?.buildMemoryResumeMarkGb ?? null, totalMb, DEFAULT_RESUME_MARK_FRACTION),
            this.markMb(config?.buildMemoryKillMarkGb ?? null, totalMb, DEFAULT_KILL_MARK_FRACTION),
        ];
        // (#1511) The file's marks are checked against each other on load; only here are they checked against RAM
        // (and against a RAM-derived default for a mark the file omits). Out of order → the RAM defaults, said so.
        const problem = new BuildMemoryMarkOrder().problem(marks[1] / MB_PER_GB, marks[0] / MB_PER_GB, marks[2] / MB_PER_GB,
            totalMb / MB_PER_GB);
        const used = problem === '' ? marks : [
            this.markMb(null, totalMb, DEFAULT_REFUSE_MARK_FRACTION), this.markMb(null, totalMb, DEFAULT_RESUME_MARK_FRACTION),
            this.markMb(null, totalMb, DEFAULT_KILL_MARK_FRACTION)];
        // (#1508) The deploy admit mark defaults to the RESOLVED resume mark, and must sit at or below the refuse mark.
        const configured = config?.deployAdmitMarkGb ?? null;
        const deployMb = configured === null ? used[1] : Math.round(configured * MB_PER_GB);
        const deployProblem = new BuildMemoryMarkOrder().deployProblem(deployMb / MB_PER_GB, used[0] / MB_PER_GB);
        const allProblems = [problem, deployProblem].filter((p: string): boolean => p !== '').join('; ');
        if (allProblems !== '' && allProblems !== this.lastMarksProblem) {
            this.log(`config marks ignored (the RAM defaults, and the resume mark for deploys, are used): ${allProblems}`);
        }
        this.lastMarksProblem = allProblems;
        return new DaemonLimits(config?.maxConcurrentBuilds ?? DEFAULT_MAX_CONCURRENT_BUILDS, used[0], used[1], used[2],
            deployProblem === '' ? deployMb : used[1], allProblems);
    }

    // A mark in MB: the configured GB, or `fraction` of this machine's RAM when the file does not name it.
    private markMb(gb: number | null, totalMb: number, fraction: number): number {
        return gb === null ? Math.round(totalMb * fraction) : Math.round(gb * MB_PER_GB);
    }

    // The slots everything running occupies (#1504) — a deploy counts 2.
    private runningSlots(): number {
        return this.running().reduce((sum: number, e: DaemonEntry): number => sum + e.weight, 0);
    }

    private running(): DaemonEntry[] {
        return [...this.entries.values()].filter((e: DaemonEntry): boolean => e.running());
    }

    // The waiting line, lowest `effectivePriority` first, FIFO among equals (#1495, #1504, #1508). Precedence,
    // highest first: EMERGENCY and HOTFIX, HIGH, pre-empted builds (requeued at the FRONT), hotfixes, `kindPriority`,
    // then `priorityRepos` within a kind. Order never bypasses the memory marks; only EMERGENCY and HOTFIX admission do.
    private waiting(): DaemonEntry[] {
        const priority = this.lastConfig?.priorityRepos ?? [];
        const kinds = this.lastConfig?.kindPriority ?? DEFAULT_KIND_PRIORITY;
        for (const e of this.entries.values()) {
            e.priority = this.isPriority(e.announced.repo, priority);
            e.effectivePriority = this.lanePriority(e, kinds);
        }
        return [...this.entries.values()]
            .filter((e: DaemonEntry): boolean => !e.running())
            .sort((a: DaemonEntry, b: DaemonEntry): number =>
                a.effectivePriority - b.effectivePriority || a.announced.enqueuedMs - b.announced.enqueuedMs);
    }

    // -1 EMERGENCY and (#1584) HOTFIX, 0 HIGH (#1508), 1 pre-empted, 2 hotfix, then 10 per `kindPriority` place (an unlisted kind
    // after every listed one), and +5 within a kind for a repo NOT in `priorityRepos`: with the default, build
    // 10/15, terraform 20/25, deploy 30/35.
    private lanePriority(e: DaemonEntry, kinds: readonly string[]): number {
        if (e.admittedAtOnce()) return -1;
        if (e.level === QueuePriority.HIGH) return 0;
        if (e.preemptions > 0) return 1;
        if (e.announced.hotfix) return 2;
        const place = kinds.indexOf(e.kind);
        return 10 * ((place === -1 ? kinds.length : place) + 1) + (e.priority ? 0 : 5);
    }

    // `repo` is the build's MAIN repo root, so a worktree of a priority repo matches too.
    private isPriority(repo: string, priority: readonly string[]): boolean {
        return priority.some((p: string): boolean =>
            (path.isAbsolute(p) ? path.resolve(p) === path.resolve(repo) : path.basename(repo) === p));
    }

    private snapshot(): DaemonSnapshot {
        const limits = this.limits();
        return new DaemonSnapshot(
            this.timer.now(), this.version, this.machine.pid(), this.sample, this.policy.band(this.usedMb(), limits, this.cooling),
            this.policy.bandSentence(this.usedMb(), limits, this.cooling), limits, this.running(), this.waiting(), this.holdReason,
            this.view.topProcesses(this.trees, this.running()), this.view.unadmittedBuilds(this.trees));
    }

    private writeStatus(): void {
        this.atomic.writeAtomic(this.statusPath(this.home), this.view.render(this.snapshot()));
    }

    private log(line: string): void {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            fs.mkdirSync(path.dirname(this.logPath(this.home)), { recursive: true });
            fs.appendFileSync(this.logPath(this.home), `${new Date(this.timer.now()).toISOString()} ${line}\n`);
            // webpieces-disable catch-must-propagate -- the daemon's own log may never stop it deciding
        } catch (err: unknown) {
            const error = toError(err);
            void error;
        }
    }
}
