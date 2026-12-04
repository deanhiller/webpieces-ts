import {
    HOME_KEY_BUILD_MEMORY_KILL_MARK_GB, HOME_KEY_BUILD_MEMORY_REFUSE_MARK_GB, HOME_KEY_BUILD_MEMORY_RESUME_MARK_GB,
    HOME_KEY_DEPLOY_ADMIT_MARK_GB,
} from './home-config-keys';

/**
 * The ONE ordering check for the build daemon's three memory marks (#1511): resume < refuse < kill < RAM.
 *
 * Two callers, one message: the `~/.webpieces/config.json` loader checks the marks the file NAMES (it never
 * reads RAM, so `totalGb` is null there and an absent mark is skipped), and the daemon checks the marks it
 * RESOLVED — the file's, or the RAM-derived defaults — against this machine's RAM.
 */
export class BuildMemoryMarkOrder {
    /** '' when the marks are in order; else a sentence naming all three values (and RAM, when known). */
    problem(resumeGb: number | null, refuseGb: number | null, killGb: number | null, totalGb: number | null): string {
        const inOrder = this.below(resumeGb, refuseGb) && this.below(refuseGb, killGb) && this.below(resumeGb, killGb) &&
            this.below(killGb, totalGb) && this.below(refuseGb, totalGb) && this.below(resumeGb, totalGb);
        if (inOrder) return '';
        const ram = totalGb === null ? '' : ` < this machine's ${this.gb(totalGb)} of RAM`;
        return `the build memory marks must be in order resume < refuse < kill${ram}, but ` +
            `"${HOME_KEY_BUILD_MEMORY_RESUME_MARK_GB}" is ${this.value(resumeGb)}, ` +
            `"${HOME_KEY_BUILD_MEMORY_REFUSE_MARK_GB}" is ${this.value(refuseGb)} and ` +
            `"${HOME_KEY_BUILD_MEMORY_KILL_MARK_GB}" is ${this.value(killGb)}`;
    }

    /**
     * (#1508) '' when the deploy admit mark is at or below the refuse mark (or either is absent); else a sentence
     * naming both. A deploy admitted above the refuse mark would be admitted where a build already has to wait.
     */
    deployProblem(deployGb: number | null, refuseGb: number | null): string {
        if (deployGb === null || refuseGb === null || deployGb <= refuseGb) return '';
        return `"${HOME_KEY_DEPLOY_ADMIT_MARK_GB}" must be at or below the refuse mark, but it is ${this.gb(deployGb)} and ` +
            `"${HOME_KEY_BUILD_MEMORY_REFUSE_MARK_GB}" is ${this.gb(refuseGb)}`;
    }

    /** A mark as a person reads it: `56 GB`, `44.5 GB`. */
    gb(value: number): string {
        return `${String(Math.round(value * 10) / 10)} GB`;
    }

    // An absent side (null) cannot be out of order.
    private below(lower: number | null, upper: number | null): boolean {
        return lower === null || upper === null || lower < upper;
    }

    private value(gb: number | null): string {
        return gb === null ? 'absent (derived from RAM)' : this.gb(gb);
    }
}
