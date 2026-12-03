import * as fs from 'fs';
import * as path from 'path';
import { injectable, bindingScopeValues } from 'inversify';

import { AtomicFile } from '@webpieces/tooling-common';
import { toError } from '@webpieces/tooling-common/to-error';
import { HOME_CONFIG_DIR } from './home-config';

/** `~/.webpieces/build-memory.json` — how big each repo's builds get, per stage (#1482). */
export const BUILD_MEMORY_FILE = 'build-memory.json';
/** How many recent peaks a profile keeps. Its expected peak is their MAX, so one huge build ages out after this many. */
export const BUILD_MEMORY_WINDOW = 20;

/** One repo + stage's recent peaks, oldest first. Data-only. */
export class BuildMemoryProfile {
    /** The repo's primary checkout — the ledger's `repo=`. */
    repo: string;
    /** The stage — the ledger's `by=` (`build` | `review` | `finish` | `dev-build` …). */
    stage: string;
    /** The process-tree RSS peak (MB) of each recent build, oldest first, at most `BUILD_MEMORY_WINDOW`. */
    peaksMb: number[];

    constructor(repo: string, stage: string, peaksMb: number[]) {
        this.repo = repo;
        this.stage = stage;
        this.peaksMb = peaksMb;
    }
}

/** The whole file. Data-only. */
export class BuildMemoryProfilesDoc {
    profiles: BuildMemoryProfile[];

    constructor(profiles: BuildMemoryProfile[]) {
        this.profiles = profiles;
    }
}

/** What a build is expected to peak at, and whether that came from its own history. Data-only. */
export class ExpectedPeak {
    constructor(readonly mb: number, readonly known: boolean) {}
}

/**
 * The per-repo+stage memory profiles the build queue admits by (#1482).
 *
 *   • WRITTEN by every queued build when it ends: its process tree's peak RSS — the running MAX of samples
 *     taken every ~10s while it ran, of which nothing else is kept — appended to its repo+stage profile,
 *     which keeps the last `BUILD_MEMORY_WINDOW` peaks.
 *   • READ as the MAX of those peaks: deliberately the max, not a percentile, so the estimate carries a
 *     buffer — and a window, so one unusually large branch stops counting once it has aged out.
 *   • A repo+stage with no history yet is expected to be as large as the LARGEST known profile: the
 *     conservative guess. With no profile at all the expectation is 0, and admission is what it was before
 *     profiles existed — available memory against the guard.
 *
 * The caller holds the queue lock around `record` — the file is machine-wide, like the queue.
 */
@injectable(bindingScopeValues.Singleton)
export class BuildMemoryProfiles {
    constructor(private readonly atomic: AtomicFile) {}

    filePath(homeDir: string): string {
        return path.join(homeDir, HOME_CONFIG_DIR, BUILD_MEMORY_FILE);
    }

    read(homeDir: string): BuildMemoryProfile[] {
        const text = this.readTextOrEmpty(this.filePath(homeDir));
        if (text === '') return [];
        // webpieces-disable no-any-unknown -- the document is written by other processes and is unvalidated
        let raw: unknown;
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            raw = JSON.parse(text);
            // webpieces-disable catch-must-propagate -- a torn or hand-edited profile file must not stop a build; it is rebuilt by the next DONE
        } catch (err: unknown) {
            const error = toError(err);
            void error;
            return [];
        }
        // webpieces-disable no-any-unknown -- narrowing the parsed document field by field below
        const doc = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
        const list = Array.isArray(doc['profiles']) ? doc['profiles'] : [];
        const out: BuildMemoryProfile[] = [];
        for (const item of list) {
            if (typeof item !== 'object' || item === null) continue;
            // webpieces-disable no-any-unknown -- narrowed to a non-null object one line above
            const p = item as Record<string, unknown>;
            if (typeof p['repo'] !== 'string' || typeof p['stage'] !== 'string' || !Array.isArray(p['peaksMb'])) continue;
            const peaks = p['peaksMb'].filter((n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0);
            if (peaks.length > 0) out.push(new BuildMemoryProfile(p['repo'], p['stage'], peaks));
        }
        return out;
    }

    /** Append one build's peak to its repo+stage profile, dropping the oldest past the window. */
    record(homeDir: string, repo: string, stage: string, peakMb: number): void {
        const profiles = this.read(homeDir);
        let profile = profiles.find((p: BuildMemoryProfile): boolean => p.repo === repo && p.stage === stage);
        if (profile === undefined) {
            profile = new BuildMemoryProfile(repo, stage, []);
            profiles.push(profile);
        }
        profile.peaksMb = [...profile.peaksMb, peakMb].slice(-BUILD_MEMORY_WINDOW);
        this.atomic.writeJsonAtomic(this.filePath(homeDir), new BuildMemoryProfilesDoc(profiles));
    }

    /** The MAX of this repo+stage's recent peaks; else the largest known profile's; else 0. */
    expectedPeak(homeDir: string, repo: string, stage: string): ExpectedPeak {
        const profiles = this.read(homeDir);
        const own = profiles.find((p: BuildMemoryProfile): boolean => p.repo === repo && p.stage === stage);
        if (own !== undefined) return new ExpectedPeak(this.maxOf(own), true);
        return new ExpectedPeak(profiles.reduce((m: number, p: BuildMemoryProfile): number => Math.max(m, this.maxOf(p)), 0), false);
    }

    /** The markdown table `pnpm wp-build-queue` and the status file show. */
    table(homeDir: string): string {
        const profiles = this.read(homeDir);
        if (profiles.length === 0) {
            return '- (no profiles yet — each queued build records its peak memory here when it ends)\n';
        }
        const lines = ['| repo | stage | builds | expected peak (max) | last peak |', '|---|---|---|---|---|'];
        for (const p of profiles) {
            lines.push(`| ${p.repo} | ${p.stage} | ${String(p.peaksMb.length)} | ${this.gb(this.maxOf(p))} | ` +
                `${this.gb(p.peaksMb[p.peaksMb.length - 1])} |`);
        }
        return `${lines.join('\n')}\n`;
    }

    gb(mb: number): string {
        return `${(mb / 1024).toFixed(1)} GB`;
    }

    private maxOf(profile: BuildMemoryProfile): number {
        return Math.max(0, ...profile.peaksMb);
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
}
