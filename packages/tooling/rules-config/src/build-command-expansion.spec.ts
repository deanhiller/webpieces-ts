import { describe, it, expect } from 'vitest';
import { BuildCommandExpansion, GitCommandCapture } from './build-command-expansion';

/** A git that answers one command line, and records every one it was asked. */
class ScriptedGit implements GitCommandCapture {
    readonly asked: string[] = [];

    constructor(private readonly answers: Map<string, string | null>) {}

    capture(gitCommandLine: string): string | null {
        this.asked.push(gitCommandLine);
        return this.answers.get(gitCommandLine) ?? null;
    }
}

const expansion = new BuildCommandExpansion();
const MERGE_BASE = 'git merge-base origin/main HEAD';

describe('BuildCommandExpansion (#1577) — the one reading of a configured build command', () => {
    it('expands $(git …) and leaves every other substitution verbatim', () => {
        const git = new ScriptedGit(new Map([[MERGE_BASE, 'abc123']]));
        expect(expansion.expand('pnpm wp-ci --base=$(git merge-base origin/main HEAD) --x=$(date)', git))
            .toBe('pnpm wp-ci --base=abc123 --x=$(date)');
        expect(git.asked).toEqual([MERGE_BASE]);
    });

    it('leaves a $(git …) git could not answer in place, so the caller can tell', () => {
        const value = expansion.expand('$(git merge-base origin/main HEAD)', new ScriptedGit(new Map()));
        expect(expansion.isResolved(value)).toBe(false);
    });

    it('finds the --base value in either spelling, and null when the command has none', () => {
        expect(expansion.baseOf('node a.ts && pnpm wp-ci --base=$(git merge-base origin/main HEAD)'))
            .toBe('$(git merge-base origin/main HEAD)');
        expect(expansion.baseOf('pnpm nx affected -t ci --base origin/main')).toBe('origin/main');
        expect(expansion.baseOf('pnpm nx run-many -t ci -p a')).toBeNull();
    });
});
