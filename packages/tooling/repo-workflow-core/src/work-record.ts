import * as fs from 'fs';
import * as path from 'path';
import { injectable, bindingScopeValues } from 'inversify';
import { GitCheckout, GitProcessApi, GitResultDto, InformAiError, TaskDto, TimerApi, gitCheckout } from '@webpieces/tooling-common';

/** The git config section a piece of work is recorded under: `[wpwork "<ticket>"]`. */
export const WORK_SECTION = 'wpwork';
/** The per-branch key naming the ticket a branch works on: `[branch "<b>"] wpTicket = <ticket>`. */
export const BRANCH_TICKET_KEY = 'wpTicket';

/** The phases of a piece of work (#1529). PR 1 only ever writes DESIGN and IMPLEMENT. */
export const PHASE_DESIGN = 'DESIGN';
export const PHASE_DESIGN_REVIEW = 'DESIGN_REVIEW';
export const PHASE_IMPLEMENT = 'IMPLEMENT';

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
    /** DESIGN | DESIGN_REVIEW | IMPLEMENT. */
    readonly phase: string;
    /** `bug` | `feature`. */
    readonly kind: string;
    /** ISO-8601, when the work started. */
    readonly startedAt: string;
    /** The tree whose `.webpieces/design-review/<slug>/` holds this work's design. */
    readonly designTree: string;

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(ticket: string, phase: string, kind: string, startedAt: string, designTree: string) {
        this.ticket = ticket;
        this.phase = phase;
        this.kind = kind;
        this.startedAt = startedAt;
        this.designTree = designTree;
    }
}

/** One parsed `[section "sub"]` of a git config file: its lowercase variable names → last value. Data-only. */
export class ConfigSection {
    readonly values = new Map<string, string>();
}

/**
 * Reads and writes the work record (#1529).
 *
 * ─── Reading: ZERO processes ───────────────────────────────────────────────────────────────────────
 * The guard hook will read the phase on every edit, and `hook-git-spawn-budget.spec.ts` pins ZERO git
 * processes per hook call, so the reader never runs `git config`. It parses `<commonDir>/config` straight
 * from the filesystem (GitCheckout's process-wide, zero-spawn location answer). The writer below writes
 * plain keys only, so the parser needs no `[include]` / `config.worktree` resolution; git itself moves a
 * `branch.<b>` section on `branch -m` and deletes it with `branch -D`, so a reaped branch leaves no
 * stale record.
 *
 * ─── Writing: through GitProcessApi ────────────────────────────────────────────────────────────────
 * `git config` owns the file's locking and quoting; a `config.lock` held by a concurrent writer is
 * retried with jitter through the injected TimerApi (never a real sleep).
 */
@injectable(bindingScopeValues.Singleton)
export class WorkRecordService {
    constructor(
        private readonly git: GitProcessApi,
        private readonly timer: TimerApi,
        private readonly checkout: GitCheckout = gitCheckout,
    ) {}

    /** The work recorded for `ticket` in `startDir`'s repository, or null. Zero processes. */
    read(startDir: string, ticket: string): WorkRecord | null {
        const section = this.parse(startDir).get(`${WORK_SECTION}.${ticket}`);
        if (section === undefined) return null;
        const value = (key: string): string => section.values.get(key.toLowerCase()) ?? '';
        if (value('phase') === '') return null;
        return new WorkRecord(ticket, value('phase'), value('kind'), value('startedAt'), value('designTree'));
    }

    /** The ticket `branch` works on, or null when the branch has no record. Zero processes. */
    ticketOfBranch(startDir: string, branch: string): string | null {
        const section = this.parse(startDir).get(`branch.${branch}`);
        const ticket = section?.values.get(BRANCH_TICKET_KEY.toLowerCase());
        return ticket === undefined || ticket === '' ? null : ticket;
    }

    /** Write (or overwrite) every field of `record` into the common config. */
    async write(treeRoot: string, record: WorkRecord): Promise<void> {
        const key = (field: string): string => `${WORK_SECTION}.${record.ticket}.${field}`;
        await this.set(treeRoot, key('phase'), record.phase);
        await this.set(treeRoot, key('kind'), record.kind);
        await this.set(treeRoot, key('startedAt'), record.startedAt);
        await this.set(treeRoot, key('designTree'), record.designTree);
    }

    /** Record that `branch` works on `ticket`. */
    async tagBranch(treeRoot: string, branch: string, ticket: string): Promise<void> {
        await this.set(treeRoot, `branch.${branch}.${BRANCH_TICKET_KEY}`, ticket);
    }

    private async set(treeRoot: string, key: string, value: string): Promise<void> {
        for (let attempt = 1; ; attempt++) {
            const result: GitResultDto = await this.git.run(['config', key, value], treeRoot);
            if (result.ok) return;
            if (!LOCK_ERROR.test(result.stderr) || attempt >= LOCK_ATTEMPTS) {
                throw new InformAiError(
                    `git config ${key} failed in ${treeRoot} (attempt ${attempt} of ${LOCK_ATTEMPTS}): ` +
                    `${result.stderr.trim() || `exit ${result.code}`}. Nothing else about the work record was changed ` +
                    'after this key; re-running the same wp-start-work command rewrites every key.');
            }
            await this.pause(LOCK_BASE_DELAY_MS * attempt + Math.floor(Math.random() * LOCK_BASE_DELAY_MS));
        }
    }

    private pause(delayMs: number): Promise<void> {
        return new Promise<void>((resolve: () => void): void => {
            this.timer.scheduleHoldingProcess(delayMs, new TaskDto('retry a locked git config write', resolve));
        });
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
