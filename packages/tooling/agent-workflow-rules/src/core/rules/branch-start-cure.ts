import { StartWorkConfig, WP_START_WORK } from '@webpieces/rules-config';

/** The `--kind` choice every printed wp-start-work cure leaves for the agent to make. */
const KIND_CHOICE = '--kind bug|feature';

/**
 * THE one owner of "how do I start a new branch" as a guard prints it (#1529).
 *
 * Nine runtime sites prescribe a fresh branch off origin/main. Under `commands.start-work.maxDesignRounds
 * ≥ 1` branch-creation-guard REFUSES the raw `git checkout -b` / `git worktree add -b` those sites used to
 * print, so each of them asks here instead:
 *   - OFF (`maxDesignRounds: 0`): the caller's own text, returned BYTE FOR BYTE — the specs pin every site's
 *     OFF output to what it printed before this class existed;
 *   - ON: `pnpm wp-start-work <tracker> <number> --branch <name> --kind bug|feature`, plus
 *     `--worktree <dir>` for the worktree form. wp-start-work creates the branch with the same
 *     `git checkout -b <name> origin/main` internally, so uncommitted work still comes along.
 *
 * The OFF text is passed IN rather than stored here because the nine sites print nine slightly different
 * spellings (with and without the fetch, with and without a `cd <root> &&`), and "byte-identical when OFF"
 * means each keeps its own.
 */
export class BranchStartCure {
    constructor(private readonly startWork: StartWorkConfig) {}

    /** True when this repo starts work through wp-start-work (`maxDesignRounds ≥ 1`). */
    get enabled(): boolean {
        return this.startWork.enabled;
    }

    /** A new branch in THIS tree: `offText` when OFF, the wp-start-work command when ON. */
    branch(offText: string, name: string = '<new-branch>'): string {
        if (!this.enabled) return offText;
        return `${WP_START_WORK} --branch ${name} ${KIND_CHOICE}`;
    }

    /** A new branch in a NEW worktree at `dir`: `offText` when OFF, wp-start-work `--worktree` when ON. */
    worktree(offText: string, dir: string, name: string = '<new-branch>'): string {
        if (!this.enabled) return offText;
        return `${WP_START_WORK} --branch ${name} ${KIND_CHOICE} --worktree ${dir}`;
    }
}
