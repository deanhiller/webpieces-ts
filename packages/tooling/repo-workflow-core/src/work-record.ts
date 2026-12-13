import * as fs from 'fs';
import * as path from 'path';
import { injectable, bindingScopeValues } from 'inversify';
import { GitCheckout, GitProcessApi, GitResultDto, InformAiError, TaskDto, TimerApi, gitCheckout } from '@webpieces/tooling-common';

/** The git config section a piece of work is recorded under: `[wpwork "<ticket>"]`. */
export const WORK_SECTION = 'wpwork';
/** The per-branch key naming the ticket a branch works on: `[branch "<b>"] wpTicket = <ticket>`. */
export const BRANCH_TICKET_KEY = 'wpTicket';

/** The phases of a piece of work (#1529). */
export const PHASE_DESIGN = 'DESIGN';
export const PHASE_DESIGN_REVIEW = 'DESIGN_REVIEW';
export const PHASE_IMPLEMENT = 'IMPLEMENT';
export const PHASE_DESIGN_DISABLED = 'DESIGN_DISABLED';
export const PHASE_DESIGN_UX_DISABLED = 'DESIGN_UX_DISABLED';

/** The design file every design phase is about, inside the work's design dir. */
export const DESIGN_FILE = 'design.json';

// git refuses a config write while another writer holds `config.lock`. Two agents starting work at the
// same moment is the normal case for a /full-cycle fan-out, so a lock is retried, never reported first.
const LOCK_ERROR = /could not lock config file/i;
const LOCK_ATTEMPTS = 5;
const LOCK_BASE_DELAY_MS = 100;

/**
 * One piece of work, keyed by TICKET (not branch), as stored in the common `.git/config`. Data-only.
 *
 * Keyed by ticket because every worktree of the repo shares one common config: a helper subagent on a
 * fresh `worktree-agent-*` branch that starts work on the SAME ticket finds this record and JOINS it,
 * instead of starting a second design (#1529).
 */
export class WorkRecord {
    /** `gh-1529` — the sanitized `<tracker>-<number>` label. */
    readonly ticket: string;
    /** DESIGN | DESIGN_REVIEW | IMPLEMENT | DESIGN_DISABLED | DESIGN_UX_DISABLED. */
    readonly phase: string;
    /** `bug` | `feature`. */
    readonly kind: string;
    /** ISO-8601, when the work started. */
    readonly startedAt: string;
    /**
     * The ABSOLUTE `<tree>/.webpieces/design-review/<slug>/` holding this work's design.json and its
     * review files. Recorded once, by the branch that started the work, so every later reader — the phase
     * guard, wp-review-design, wp-write-review --stage design, a joined helper on another branch — names
     * the same directory without re-deriving a slug from whichever branch it happens to stand on.
     */
    readonly designDir: string;
    readonly originalBranch: string;

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(ticket: string, phase: string, kind: string, startedAt: string, designDir: string,
        originalBranch = '',
    ) {
        this.ticket = ticket;
        this.phase = phase;
        this.kind = kind;
        this.startedAt = startedAt;
        this.designDir = designDir;
        this.originalBranch = originalBranch;
    }

    /** `<designDir>/design.json`. */
    designPath(): string {
        return path.join(this.designDir, DESIGN_FILE);
    }

    /**
     * `gh-1529` → `gh 1529`: the `<tracker> <number>` a `wp-*` command takes back. The record is keyed by
     * the sanitized `<tracker>-<number>` label; trackers are one word, so the FIRST dash is the separator
     * (`linear-one-5705` → `linear one-5705`).
     */
    ticketArgs(): string {
        const dash = this.ticket.indexOf('-');
        return dash <= 0 ? this.ticket : `${this.ticket.slice(0, dash)} ${this.ticket.slice(dash + 1)}`;
    }
}

/** One parsed `[section "sub"]` of a git config file: its lowercase variable names → last value. Data-only. */
export class ConfigSection {
    readonly values = new Map<string, string>();
}

/**
 * READS the work record (#1529) with ZERO processes.
 *
 * The phase guard reads it on every edit, and `hook-git-spawn-budget.spec.ts` pins ZERO git processes
 * per hook call, so this never runs `git config`. It parses `<commonDir>/config` straight from the
 * filesystem (GitCheckout's process-wide, zero-spawn location answer). {@link WorkRecordService} writes
 * plain keys only, so the parser needs no `[include]` / `config.worktree` resolution; git itself moves a
 * `branch.<b>` section on `branch -m` and deletes it with `branch -D`, so a reaped branch leaves no
 * stale record.
 *
 * A separate class from the writer because the hook has no GitProcessApi or TimerApi to hand a writer,
 * and must never be able to spawn one.
 */
@injectable(bindingScopeValues.Singleton)
export class WorkRecordReader {
    constructor(private readonly checkout: GitCheckout = gitCheckout) {}

    /** The work recorded for `ticket` in `startDir`'s repository, or null. Zero processes. */
    read(startDir: string, ticket: string): WorkRecord | null {
        const section = this.parse(startDir).get(`${WORK_SECTION}.${ticket}`);
        if (section === undefined) return null;
        const value = (key: string): string => section.values.get(key.toLowerCase()) ?? '';
        if (value('phase') === '') return null;
        return new WorkRecord(
            ticket,
            value('phase'),
            value('kind'),
            value('startedAt'),
            value('designDir'),
            value('originalBranch'),
        );
    }

    /** The ticket `branch` works on, or null when the branch has no record. Zero processes. */
    ticketOfBranch(startDir: string, branch: string): string | null {
        const section = this.parse(startDir).get(`branch.${branch}`);
        const ticket = section?.values.get(BRANCH_TICKET_KEY.toLowerCase());
        return ticket === undefined || ticket === '' ? null : ticket;
    }

    /** The record of the work `branch` belongs to, or null when the branch (or its ticket) has none. */
    forBranch(startDir: string, branch: string): WorkRecord | null {
        const ticket = this.ticketOfBranch(startDir, branch);
        return ticket === null ? null : this.read(startDir, ticket);
    }

    // `<commonDir>/config`, parsed into `section.subsection` (subsection case kept, as git does) → values.
    private parse(startDir: string): Map<string, ConfigSection> {
        const sections = new Map<string, ConfigSection>();
        const commonDir = this.checkout.facts(startDir).commonDir;
        if (commonDir === null) return sections;
        const file = path.join(commonDir, 'config');
        if (!fs.existsSync(file)) return sections;
        let current: ConfigSection | null = null;
        for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
            const line = raw.trim();
            if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
            const header = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]$/.exec(line);
            if (header) {
                const name = header[1].toLowerCase() + (header[2] === undefined ? '' : `.${header[2].replace(/\\(.)/g, '$1')}`);
                current = sections.get(name) ?? new ConfigSection();
                sections.set(name, current);
                continue;
            }
            const entry = /^([A-Za-z][A-Za-z0-9-]*)\s*(?:=\s*(.*))?$/.exec(line);
            if (current !== null && entry) current.values.set(entry[1].toLowerCase(), this.unquote(entry[2] ?? 'true'));
        }
        return sections;
    }

    // A git config value: an optional surrounding quote pair, `\"` / `\\` escapes, a trailing comment.
    private unquote(value: string): string {
        const trimmed = value.trim();
        if (trimmed.startsWith('"')) {
            const end = trimmed.lastIndexOf('"');
            return trimmed.slice(1, end > 0 ? end : undefined).replace(/\\(.)/g, '$1');
        }
        return trimmed.replace(/\s[#;].*$/, '');
    }
}

/**
 * WRITES the work record (#1529) through GitProcessApi — `git config` owns the file's locking and
 * quoting; a `config.lock` held by a concurrent writer is retried with jitter through the injected
 * TimerApi (never a real sleep). Reads go through {@link WorkRecordReader}.
 */
@injectable(bindingScopeValues.Singleton)
export class WorkRecordService {
    constructor(
        private readonly git: GitProcessApi,
        private readonly timer: TimerApi,
    ) {}

    /** Write (or overwrite) every field of `record` into the common config. */
    async write(treeRoot: string, record: WorkRecord): Promise<void> {
        await this.set(treeRoot, this.key(record.ticket, 'phase'), record.phase);
        await this.set(treeRoot, this.key(record.ticket, 'kind'), record.kind);
        await this.set(treeRoot, this.key(record.ticket, 'startedAt'), record.startedAt);
        await this.set(treeRoot, this.key(record.ticket, 'designDir'), record.designDir);
        if (record.originalBranch !== '')
            await this.set(
                treeRoot,
                this.key(record.ticket, 'originalBranch'),
                record.originalBranch,
            );
    }

    /** Move the work for `ticket` to `phase` (wp-review-design / wp-finish-design). */
    async setPhase(treeRoot: string, ticket: string, phase: string): Promise<void> {
        await this.set(treeRoot, this.key(ticket, 'phase'), phase);
    }

    /** Record that `branch` works on `ticket`. */
    async tagBranch(treeRoot: string, branch: string, ticket: string): Promise<void> {
        await this.set(treeRoot, `branch.${branch}.${BRANCH_TICKET_KEY}`, ticket);
    }

    async rememberOriginalBranch(treeRoot: string, branch: string, ticket: string): Promise<void> {
        const record = new WorkRecordReader().read(treeRoot, ticket);
        if (record !== null && record.originalBranch === '')
            await this.set(treeRoot, this.key(ticket, 'originalBranch'), branch);
    }

    private key(ticket: string, field: string): string {
        return `${WORK_SECTION}.${ticket}.${field}`;
    }

    private async set(treeRoot: string, key: string, value: string): Promise<void> {
        for (let attempt = 1; ; attempt++) {
            const result: GitResultDto = await this.git.run(['config', key, value], treeRoot);
            if (result.ok) return;
            if (!LOCK_ERROR.test(result.stderr) || attempt >= LOCK_ATTEMPTS) {
                throw new InformAiError(
                    `git config ${key} failed in ${treeRoot} (attempt ${attempt} of ${LOCK_ATTEMPTS}): ` +
                    `${result.stderr.trim() || `exit ${result.code}`}. Nothing else about the work record was changed ` +
                    'after this key; re-running the same wp-* command rewrites it.');
            }
            await this.pause(LOCK_BASE_DELAY_MS * attempt + Math.floor(Math.random() * LOCK_BASE_DELAY_MS));
        }
    }

    private pause(delayMs: number): Promise<void> {
        return new Promise<void>((resolve: () => void): void => {
            this.timer.scheduleHoldingProcess(delayMs, new TaskDto('retry a locked git config write', resolve));
        });
    }
}
