import { BuildCommandExpansion, GitCommandCapture, Option, RuleFailError } from '@webpieces/rules-config';
import { GitProcessApi } from '@webpieces/tooling-common';
import { injectable, bindingScopeValues } from 'inversify';

import { BuildAffected } from './build-affected';

/** The rule name a refused scoped command is reported under. */
export const SCOPED_BUILD_REFUSED = 'wp-build-scoped-command';

// The programs `wp-build -- …` runs (#1577, decided by Dean): a build or test run the daemon should admit.
const ACCEPTED_PROGRAMS: readonly string[] = ['nx', 'vitest'];

// A package-manager wrapper in front of the program, so `-- pnpm exec nx run a:ci` reads as `nx`.
const RUNNERS: ReadonlySet<string> = new Set(['pnpm', 'npx', 'pnpx']);
const RUNNER_VERBS: ReadonlySet<string> = new Set(['exec']);

// A token the shell reads as itself; anything else is single-quoted so the command runs as it was typed.
const SHELL_SAFE = /^[A-Za-z0-9_\-+=.,:/@%^]+$/;

const GIT_TIMEOUT_MS = 30_000;

/**
 * What `wp-build <tracker> <number> -- <command>` will run. Data-only.
 *
 * `command` is the shell line handed to the gate; `typed` is the command as the caller typed it (what
 * `rerunCommand` repeats, so a re-run does not carry a sha that goes stale); `notice` is the one line saying
 * what webpieces added, or '' when it added nothing.
 */
export class ScopedCommandDto {
    constructor(
        readonly command: string,
        readonly typed: string,
        readonly notice: string,
    ) {}
}

/** Answers a configured `$(git …)` through the git process edge, synchronously. */
class EdgeGitCapture implements GitCommandCapture {
    constructor(private readonly git: GitProcessApi, private readonly repoRoot: string) {}

    capture(gitCommandLine: string): string | null {
        const args = gitCommandLine.split(/\s+/).slice(1);
        const result = this.git.runSync(args, this.repoRoot, GIT_TIMEOUT_MS);
        return result.ok ? result.stdout.trim() : null;
    }
}

/**
 * Turns the tokens after `--` into the command the build gate runs (#1577).
 *
 * The command runs VERBATIM: webpieces does not model nx's or vitest's CLI, so when they change their flags
 * nothing here has to. There is exactly ONE addition, and it is announced: a `nx affected` with no `--base`
 * gets the `--base` that `commands.pr-gate.buildCommand` uses, its `$(git …)` expanded by the same
 * BuildCommandExpansion whole-repo-build-guard uses, plus `--head=HEAD` — so "affected" means what the PR
 * gate means. A configured command with no `--base` is refused, never given an invented one.
 */
@injectable(bindingScopeValues.Singleton)
export class ScopedBuildCommand {
    constructor(
        private readonly buildAffected: BuildAffected,
        private readonly git: GitProcessApi,
    ) {}

    resolve(repoRoot: string, tokens: readonly string[], ticketArgs: string): ScopedCommandDto {
        const typed = tokens.map((t: string): string => this.quote(t)).join(' ');
        const words = this.programWords(tokens);
        const program = words[0] ?? '';
        if (!ACCEPTED_PROGRAMS.includes(program)) throw this.notAccepted(typed, ticketArgs);
        if (program !== 'nx' || !this.isAffected(words) || this.hasFlag(words, '--base')) {
            return new ScopedCommandDto(typed, typed, '');
        }
        const base = this.forkPointBase(repoRoot, ticketArgs, typed);
        const head = this.hasFlag(words, '--head') ? '' : ' --head=HEAD';
        const added = `--base=${base}${head}`;
        return new ScopedCommandDto(
            `${typed} ${added}`,
            typed,
            `webpieces added ${added}: your branch's fork point, the same base commands.pr-gate.buildCommand ` +
                'uses, so "affected" means what the PR gate means. Do not add a --base yourself.',
        );
    }

    // The tokens from the program on, with any `pnpm exec` / `npx` wrapper dropped.
    private programWords(tokens: readonly string[]): readonly string[] {
        let at = 0;
        if (at < tokens.length && RUNNERS.has(tokens[at])) at += 1;
        if (at < tokens.length && RUNNER_VERBS.has(tokens[at])) at += 1;
        return tokens.slice(at);
    }

    private isAffected(words: readonly string[]): boolean {
        return words.slice(1).find((w: string): boolean => !w.startsWith('-')) === 'affected';
    }

    private hasFlag(words: readonly string[], flag: string): boolean {
        return words.some((w: string): boolean => w === flag || w.startsWith(`${flag}=`));
    }

    private forkPointBase(repoRoot: string, ticketArgs: string, typed: string): string {
        const configured = this.buildAffected.resolveBuildCommand(repoRoot);
        const expansion = new BuildCommandExpansion();
        const raw = expansion.baseOf(configured);
        if (raw === null) {
            throw new RuleFailError(SCOPED_BUILD_REFUSED,
                `\`${typed}\` has no --base, and commands.pr-gate.buildCommand has none to borrow either:\n` +
                `   ${configured}\n` +
                'webpieces adds the gate\'s own fork point to a `nx affected`, and never invents one.',
                undefined, undefined, [
                    new Option(`Name the base yourself: pnpm wp-build ${ticketArgs} -- ${typed} --base=<sha or ref>`, true),
                    new Option(`Run the gate's own build instead: pnpm wp-build ${ticketArgs}`),
                ]);
        }
        const base = expansion.expand(raw, new EdgeGitCapture(this.git, repoRoot));
        if (!expansion.isResolved(base)) {
            throw new RuleFailError(SCOPED_BUILD_REFUSED,
                `Could not resolve the fork point ${raw} (from commands.pr-gate.buildCommand) for \`${typed}\`.`,
                undefined, undefined, [
                    new Option('Fetch main so the merge-base exists: git fetch origin main', true),
                    new Option(`Name the base yourself: pnpm wp-build ${ticketArgs} -- ${typed} --base=<sha or ref>`),
                ]);
        }
        return base;
    }

    private notAccepted(typed: string, ticketArgs: string): RuleFailError {
        return new RuleFailError(SCOPED_BUILD_REFUSED,
            `wp-build runs only an nx or vitest command after \`--\`, not: ${typed === '' ? '(nothing)' : typed}`,
            undefined, undefined, [
                new Option(`A project, through the build daemon: pnpm wp-build ${ticketArgs} -- nx run <project>:ci`, true),
                new Option(`The gate's own build: pnpm wp-build ${ticketArgs}`),
                new Option('ONE spec file runs bare: pnpm exec vitest run <path/to/one.spec.ts>'),
            ]);
    }

    private quote(token: string): string {
        return SHELL_SAFE.test(token) ? token : `'${token.replace(/'/g, `'\\''`)}'`;
    }
}
