import * as fs from 'fs';
import * as path from 'path';
import { injectable, bindingScopeValues } from 'inversify';

import { AtomicFile, MachineApi } from '@webpieces/tooling-common';
import { toError } from '@webpieces/tooling-common/to-error';
import { HOME_CONFIG_DIR } from './home-config';

/**
 * `~/.webpieces/build-queue.json` — the ONE machine-wide build queue (#1474), and its lock.
 *
 * ─── IT LIVES ON DISK, NEVER IN MEMORY ────────────────────────────────────────────────────────────────
 * Every `wp-*` command is its own process, usually in a different repo or worktree, so a queue held in one
 * process's memory would coordinate nothing. Every read-modify-write of this file happens under
 * `build-queue.json.lock`, taken with the same O_CREAT|O_EXCL mechanism as `builds.log.lock` and
 * `MainSyncLockService` (a pid + started payload, a dead holder reclaimed, a re-read to confirm the lock on
 * disk is ours). The critical section is a read, a few array operations and an atomic rename — no build,
 * no network — so the lock is held for milliseconds.
 *
 * ─── IT CAN NEVER WEDGE THE MACHINE ───────────────────────────────────────────────────────────────────
 * Every entry carries the pid of the `wp-*` process it belongs to, and whoever next holds the lock drops
 * every entry whose pid is gone (`BuildQueue.prune`) — so a build or waiter killed with SIGKILL frees its
 * place on the next poll of anybody else. A lock whose holder is dead, or that is older than
 * `STALE_LOCK_MS`, is reclaimed. A queue file that does not parse is treated as empty and overwritten.
 *
 * Written ONLY while `experimental.maxConcurrentBuilds` is set in `~/.webpieces/config.json`. A machine that
 * never opted in never reads, creates or touches this file — see `HomeConfig.buildQueue`.
 */
export const BUILD_QUEUE_FILE = 'build-queue.json';
export const BUILD_QUEUE_LOCK_FILE = 'build-queue.json.lock';

const LOCK_RETRY_MS = 25;
const LOCK_ATTEMPTS = 400;
/** A lock held longer than this is a corpse whatever its pid says — the critical section is milliseconds. */
const STALE_LOCK_MS = 30_000;

/** `QueueState.lastMemSwapUsedMb` before any MEM row: no baseline, so swap cannot read as "rising". */
export const NO_SWAP_BASELINE = -1;

/** One build in the queue file — running (holding a slot) or waiting for one. Data-only. */
export class QueueEntry {
    id: string;
    pid: number;
    /** The stage that started it — `build` | `review` | `finish` | `dev-build` …, the ledger's `by=`. */
    by: string;
    repo: string;
    tree: string;
    branch: string;
    /** The ticket the build is for (#1491): `gh-1491`, `none`, or '' from a release older than it. */
    ticket: string;
    /** A `wp-upsert-hotfix-pr` build: it waits ahead of every non-hotfix build (#1474, decided). */
    hotfix: boolean;
    enqueuedMs: number;
    /** When it took its slot; 0 while it is still waiting. */
    startedMs: number;
    /** Its detail file, `~/.webpieces/logs/builds/<startedAt>-<id>.log`. */
    detail: string;
    /**
     * What this build is expected to peak at (MB), from its repo+stage profile in `build-memory.json`
     * (#1482) — or, for a repo and stage with no history yet, the largest known profile. 0 when no profile
     * exists at all. Fixed when the build joins the queue.
     */
    expectedPeakMb: number;
    /**
     * Its own process tree's resident memory (MB) at the latest ~10s sample, 0 until the first one. Only the
     * LATEST value is kept here — it is what another build's admission needs; no history of samples is.
     */
    rssMb: number;

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        id: string, pid: number, by: string, repo: string, tree: string, branch: string, ticket: string,
        hotfix: boolean, enqueuedMs: number, startedMs: number, detail: string, expectedPeakMb: number,
        rssMb: number,
    ) {
        this.ticket = ticket;
        this.expectedPeakMb = expectedPeakMb;
        this.rssMb = rssMb;
        this.id = id;
        this.pid = pid;
        this.by = by;
        this.repo = repo;
        this.tree = tree;
        this.branch = branch;
        this.hotfix = hotfix;
        this.enqueuedMs = enqueuedMs;
        this.startedMs = startedMs;
        this.detail = detail;
    }
}

/** The whole queue file. `waiting` is in START ORDER: hotfixes first (FIFO among them), then FIFO. */
export class QueueState {
    /** The slot count the last writer was configured with — for readers that have no config of their own. */
    max: number;
    running: QueueEntry[];
    waiting: QueueEntry[];
    /**
     * When the last periodic MEM row was CLAIMED (#1477), machine-wide. Whoever holds the lock and finds it
     * `MEM_SAMPLE_EVERY_MS` old stamps it and samples — so N waiting builds still write ONE row a minute.
     */
    lastMemSampleMs: number;
    /** Swap in use (MB) at the last MEM row, or -1 before any — the baseline "swap is rising" is measured from. */
    lastMemSwapUsedMb: number;

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        max: number, running: QueueEntry[], waiting: QueueEntry[], lastMemSampleMs: number, lastMemSwapUsedMb: number,
    ) {
        this.max = max;
        this.running = running;
        this.waiting = waiting;
        this.lastMemSampleMs = lastMemSampleMs;
        this.lastMemSwapUsedMb = lastMemSwapUsedMb;
    }
}

/** Reads, writes and locks the queue file. Never decides anything — that is `BuildQueue`. */
@injectable(bindingScopeValues.Singleton)
export class BuildQueueFile {
    constructor(
        private readonly machine: MachineApi,
        private readonly atomic: AtomicFile,
    ) {}

    queuePath(homeDir: string): string {
        return path.join(homeDir, HOME_CONFIG_DIR, BUILD_QUEUE_FILE);
    }

    lockPath(homeDir: string): string {
        return path.join(homeDir, HOME_CONFIG_DIR, BUILD_QUEUE_LOCK_FILE);
    }

    /** True once any queued build has ever run on this machine — `wp-build-queue` reads nothing before that. */
    exists(homeDir: string): boolean {
        return fs.existsSync(this.queuePath(homeDir));
    }

    /** The queue as it is on disk; an absent or unparseable file is an EMPTY queue (it is overwritten next). */
    read(homeDir: string, max: number): QueueState {
        const text = this.readTextOrEmpty(this.queuePath(homeDir));
        if (text === '') return new QueueState(max, [], [], 0, NO_SWAP_BASELINE);
        // webpieces-disable no-any-unknown -- the document is written by other processes and is unvalidated
        let raw: unknown;
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            raw = JSON.parse(text);
            // webpieces-disable catch-must-propagate -- a torn or hand-edited queue file must not stop a build; it is rebuilt from live entries
        } catch (err: unknown) {
            const error = toError(err);
            void error;
            return new QueueState(max, [], [], 0, NO_SWAP_BASELINE);
        }
        // webpieces-disable no-any-unknown -- narrowing the parsed document field by field below
        const doc = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
        const baseline = doc['lastMemSwapUsedMb'];
        return new QueueState(
            max, this.entries(doc['running']), this.entries(doc['waiting']), this.num(doc['lastMemSampleMs']),
            typeof baseline === 'number' && Number.isFinite(baseline) ? baseline : NO_SWAP_BASELINE);
    }

    write(homeDir: string, state: QueueState): void {
        this.atomic.writeJsonAtomic(this.queuePath(homeDir), state);
    }

    /**
     * Run `body` holding the queue lock. When the lock cannot be had at all (it is held, alive and fresh
     * for the whole retry window) `body` runs anyway: a lost update costs one poll's accuracy, whereas a
     * build that cannot proceed because a lock file is stuck is exactly the wedge this design forbids.
     */
    withLock<T>(homeDir: string, body: () => T): T {
        const held = this.acquire(homeDir);
        // webpieces-disable no-unmanaged-exceptions -- chokepoint: the lock MUST be released whatever body does
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            return body();
        } finally {
            if (held) this.release(homeDir);
        }
    }

    // webpieces-disable no-any-unknown -- one parsed array of entries, each narrowed field by field
    private entries(value: unknown): QueueEntry[] {
        if (!Array.isArray(value)) return [];
        const out: QueueEntry[] = [];
        for (const item of value) {
            if (typeof item !== 'object' || item === null) continue;
            // webpieces-disable no-any-unknown -- narrowed to a non-null object one line above
            const e = item as Record<string, unknown>;
            if (typeof e['id'] !== 'string' || typeof e['pid'] !== 'number') continue;
            out.push(new QueueEntry(
                e['id'], e['pid'], this.str(e['by']), this.str(e['repo']), this.str(e['tree']),
                this.str(e['branch']), this.str(e['ticket']), e['hotfix'] === true, this.num(e['enqueuedMs']), this.num(e['startedMs']),
                this.str(e['detail']), this.num(e['expectedPeakMb']), this.num(e['rssMb']),
            ));
        }
        return out;
    }

    // webpieces-disable no-any-unknown -- a field of the unvalidated document
    private str(value: unknown): string {
        return typeof value === 'string' ? value : '';
    }

    // webpieces-disable no-any-unknown -- a field of the unvalidated document
    private num(value: unknown): number {
        return typeof value === 'number' && Number.isFinite(value) ? value : 0;
    }

    private acquire(homeDir: string): boolean {
        const lock = this.lockPath(homeDir);
        fs.mkdirSync(path.dirname(lock), { recursive: true });
        const payload = `{"pid":${String(this.machine.pid())},"started":${String(Date.now())}}\n`;
        for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
            if (this.createExclusive(lock, payload)) return true;
            if (this.isCorpse(lock)) {
                this.unlinkQuietly(lock);
                if (this.createExclusive(lock, payload) && this.holderPid(lock) === this.machine.pid()) return true;
            }
            this.sleep(LOCK_RETRY_MS);
        }
        return false;
    }

    private release(homeDir: string): void {
        const lock = this.lockPath(homeDir);
        if (this.holderPid(lock) === this.machine.pid()) this.unlinkQuietly(lock);
    }

    // A lock nobody can be holding: unreadable, pid-less, a dead pid, or older than any critical section.
    private isCorpse(lock: string): boolean {
        const text = this.readTextOrEmpty(lock);
        const pid = this.holderPid(lock);
        if (pid <= 0 || !this.machine.isAlive(pid)) return true;
        const started = /"started"\s*:\s*(\d+)/.exec(text);
        return started !== null && Date.now() - Number.parseInt(started[1], 10) > STALE_LOCK_MS;
    }

    private holderPid(lock: string): number {
        const match = /"pid"\s*:\s*(\d+)/.exec(this.readTextOrEmpty(lock));
        return match === null ? 0 : Number.parseInt(match[1], 10);
    }

    private createExclusive(file: string, payload: string): boolean {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            fs.writeFileSync(file, payload, { flag: 'wx' });
            return true;
            // webpieces-disable catch-must-propagate -- EEXIST is the ordinary "somebody else holds it" answer
        } catch (err: unknown) {
            const error = toError(err);
            void error;
            return false;
        }
    }

    private unlinkQuietly(file: string): void {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            fs.unlinkSync(file);
            // webpieces-disable catch-must-propagate -- a concurrent reclaimer may have removed it first, which is the same outcome
        } catch (err: unknown) {
            const error = toError(err);
            void error;
        }
    }

    private readTextOrEmpty(file: string): string {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
            // webpieces-disable catch-must-propagate -- a file removed between the check and the read is an absent file
        } catch (err: unknown) {
            const error = toError(err);
            void error;
            return '';
        }
    }

    // Blocking, like BuildsLog's: the lock sits on a synchronous read-modify-write. Reached only while
    // another process holds the lock, which is milliseconds.
    private sleep(ms: number): void {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    }
}
