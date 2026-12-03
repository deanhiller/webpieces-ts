import { injectable, bindingScopeValues } from 'inversify';

import { OrphanCandidate, OrphanDirScanner } from './orphan-dir-scan';
import { ArchivedOrphan, FailedOrphan, OrphanDirArchiver, OrphanSweepResult } from './orphan-dir-archive';

/**
 * The orphan-directory sweep, end to end: find the corpses an `nx g move` left behind, and archive them
 * where they can be recovered.
 *
 * ─── ALWAYS ON ────────────────────────────────────────────────────────────────────────────────────────
 * This used to be an experiment: report-only unless `experimental.orphan-dir-sweep` in
 * `~/.webpieces/config.json` said `true`. A human ended that experiment on issue #1494 (Dean,
 * 2026-12-03: `orphan-dir-sweep` is "permanent, always ON for everyone ... `wp-sync-main` always
 * sweeps"). The key and the report-only branch are gone, and the sweep no longer reads the home config.
 * A machine whose file still carries the key gets a one-line notice from the loader that it can be
 * deleted (`ENDED_EXPERIMENTS`) — never a rejection.
 *
 * It is safe to run unconditionally for the reason it was always safe to run at all: the sweep never
 * deletes. Directories move under `.webpieces/trash/` with a printed `recover=`, so the worst case for a
 * false positive is a `mv` somebody undoes.
 *
 * ─── WHY IT NEVER THROWS ──────────────────────────────────────────────────────────────────────────────
 * Every caller is a command whose real work is a checkout and a pull. Tidying is worth doing on the back
 * of that, and worth nothing at all if it can fail the thing it rode in on, so every failure below
 * resolves to a line of prose in the report.
 */
@injectable(bindingScopeValues.Singleton)
export class OrphanDirSweeper {
    constructor(
        private readonly scanner: OrphanDirScanner,
        private readonly archiver: OrphanDirArchiver,
    ) {}

    /** Scan `repoRoot` and archive what was found. `now` is a parameter so specs pin the sweep id. */
    async sweep(repoRoot: string, now: Date): Promise<OrphanSweepReport> {
        const candidates = await this.scanner.scan(repoRoot);
        if (candidates.length === 0) return new OrphanSweepReport(candidates, null, 0);
        const result = this.archiver.archive(repoRoot, candidates, now);
        return new OrphanSweepReport(candidates, result, this.archiver.reapAged(repoRoot, now));
    }
}

/**
 * What one sweep found and did, and how to say it out loud. Data-only apart from `render()`, which is
 * the report's own presentation of itself rather than business logic living somewhere else.
 */
export class OrphanSweepReport {
    /** Every orphan directory found, whether or not it was archived. */
    found: readonly OrphanCandidate[];
    /** The archive, or null when there was nothing to archive. */
    result: OrphanSweepResult | null;
    /** How many aged sweep directories were reaped from the trash on this run. */
    reapedSweeps: number;

    constructor(found: readonly OrphanCandidate[], result: OrphanSweepResult | null, reapedSweeps: number) {
        this.found = found;
        this.result = result;
        this.reapedSweeps = reapedSweeps;
    }

    /**
     * The human-facing block, or empty string when there is nothing to say. A clean tree prints NOTHING —
     * this rides along on somebody else's command, and a tidier that announces having found no work is a
     * tidier people start ignoring, and then stop reading the run where it did find some.
     */
    render(): string {
        if (this.found.length === 0) return '';
        return this.renderArchived();
    }

    private renderArchived(): string {
        const lines: string[] = [this.heading()];
        const result = this.result;
        if (result === null) return `${lines.join('\n')}\n`;
        lines.push(`  archived to ${result.sweepDir}`);
        for (const moved of result.moved) {
            lines.push(`    ${moved.relativePath}`);
            lines.push(`      recover=${moved.recoverCommand}`);
        }
        for (const failure of result.failed) {
            lines.push(`    SKIPPED ${failure.relativePath} — ${failure.reason}`);
        }
        if (result.manifestError !== null) {
            lines.push(`  WARNING: the manifest could not be written — ${result.manifestError}`);
            lines.push('  The recover= lines above are the only copy. Save them before closing this terminal.');
        }
        if (this.reapedSweeps > 0) {
            lines.push(`  reaped ${this.reapedSweeps} sweep(s) older than 30 days from the trash`);
        }
        return `${lines.join('\n')}\n`;
    }

    private heading(): string {
        const count = this.found.length;
        return `orphan directories (left by a project move; every file under them is git-ignored): ${count}`;
    }

    /** Everything archived on this run. Convenience for callers and specs. */
    archived(): readonly ArchivedOrphan[] {
        return this.result === null ? [] : this.result.moved;
    }

    /** Everything found but not movable. */
    skipped(): readonly FailedOrphan[] {
        return this.result === null ? [] : this.result.failed;
    }
}
