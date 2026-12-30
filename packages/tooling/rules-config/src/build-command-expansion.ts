/**
 * Runs ONE read-only git command line (e.g. `git merge-base origin/main HEAD`) and returns its trimmed
 * stdout, or null when it could not be answered. The caller owns HOW git runs: a PreToolUse guard runs it
 * synchronously its own way, `wp-build` through the `GitProcessApi` edge.
 */
export interface GitCommandCapture {
    capture(gitCommandLine: string): string | null;
}

// `$(…)` with no nested parentheses — the only substitution shape a configured build command carries.
const SUBSTITUTION = /\$\(([^()]*)\)/g;

// `--base=<value>` or `--base <value>`, where the value is either one `$(…)` or one shell word.
const BASE_FLAG = /(?:^|\s)--base(?:=|\s+)(\$\([^()]*\)|[^\s;&|]+)/;

/**
 * THE one reading of `commands.pr-gate.buildCommand`'s `$(git …)` substitutions (#1577), shared by the two
 * things that need it:
 *
 *  - `whole-repo-build-guard` prints the configured command RESOLVED, so an agent is never handed a
 *    template it might paste where no shell expands it;
 *  - `wp-build <tracker> <number> -- nx affected …` appends the configured `--base`, resolved, so a scoped
 *    "affected" means exactly what the PR gate's "affected" means.
 *
 * A second copy of this in either package is two answers to "what is the fork point" that can drift.
 *
 * Only `$(git …)` is expanded; any other substitution is left verbatim. A git that cannot answer leaves
 * its `$(…)` in place, so a caller can tell an expanded value from a failed one with `isResolved`.
 */
export class BuildCommandExpansion {
    /** `template` with every `$(git …)` replaced by what git answered. */
    expand(template: string, git: GitCommandCapture): string {
        return template.replace(SUBSTITUTION, (match: string, inner: string): string => {
            const trimmed = inner.trim();
            if (!trimmed.startsWith('git ')) return match;
            const output = git.capture(trimmed);
            return output === null || output === '' ? match : output;
        });
    }

    /**
     * The RAW value of the `--base` flag in a build command (`$(git merge-base origin/main HEAD)`,
     * `origin/main`, a sha), or null when the command carries no `--base` at all. Never a default: a
     * command with no base has no fork point to borrow, and inventing one would be webpieces deciding
     * what "affected" means for the consumer.
     */
    baseOf(command: string): string | null {
        const match = BASE_FLAG.exec(command);
        return match === null ? null : match[1];
    }

    /** True when nothing in `value` is still an unexpanded `$(…)`. */
    isResolved(value: string): boolean {
        return !value.includes('$(');
    }
}
