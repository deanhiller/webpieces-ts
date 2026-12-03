import * as fs from 'fs';
import { injectable, bindingScopeValues } from 'inversify';

import { toError } from '@webpieces/tooling-common/to-error';
import { HomeConfigService } from './home-config';

/** The two settings the build queue decides with, as `~/.webpieces/config.json` says them now. Data-only. */
export class QueueLimits {
    /** `experimental.maxConcurrentBuilds` — the hard ceiling on slots. */
    max: number;
    /** `experimental.buildQueueMemoryGuard` in MB, or null: the memory guard is OFF. */
    memoryGuardMb: number | null;

    constructor(max: number, memoryGuardMb: number | null) {
        this.max = max;
        this.memoryGuardMb = memoryGuardMb;
    }
}

/**
 * THE one place the build queue reads its limits from (#1482). Every decision the queue makes — join,
 * every poll, release, the periodic MEM row, the status view — asks `current()`, and the queue asks it
 * UNDER the queue lock, so every build on the machine decides with the same file's values: waiters can
 * never disagree about `max` and overshoot it.
 *
 * Before #1482 the limits were read ONCE, when a build joined, and carried in its request — so raising
 * `maxConcurrentBuilds` left every build already waiting on the old number until it started.
 *
 * Cheap by construction: a `stat` per call, and the file is only parsed again when its modification time
 * or size changed. A file that stops parsing mid-edit keeps the last values that did; the next `wp-*`
 * command still reports the broken file through `HomeConfigService.load` as it always has.
 */
@injectable(bindingScopeValues.Singleton)
export class BuildQueueLimits {
    private fingerprint = '';
    private cached: QueueLimits | null = null;

    constructor(private readonly homeConfig: HomeConfigService) {}

    current(homeDir: string): QueueLimits {
        const now = this.stamp(homeDir);
        if (this.cached !== null && now === this.fingerprint) return this.cached;
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            const config = this.homeConfig.load(homeDir);
            this.cached = new QueueLimits(config.maxConcurrentBuilds, config.buildQueueMemoryGuardMb);
            this.fingerprint = now;
            // webpieces-disable catch-must-propagate -- a half-saved edit must not fail a WAITING build; it keeps the last values that parsed, and the next wp-* command reports the file
        } catch (err: unknown) {
            const error = toError(err);
            if (this.cached === null) throw error;
        }
        return this.cached;
    }

    // Which file, and its mtime (ns) and size: a change to any of them re-reads it. An absent file is a value too.
    private stamp(homeDir: string): string {
        const file = this.homeConfig.configPath(homeDir);
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            const stat = fs.statSync(file, { bigint: true });
            return `${file}|${String(stat.mtimeNs)}|${String(stat.size)}`;
            // webpieces-disable catch-must-propagate -- no file (or no readable one) is the ordinary "queue defaults" state
        } catch (err: unknown) {
            const error = toError(err);
            void error;
            return `${file}|absent`;
        }
    }
}
