import { L0_FAULT_NONE, Option, StartWorkConfig, WP_FINISH_DESIGN, WP_REVIEW_DESIGN } from '@webpieces/rules-config';
import { BRANCH_TICKET_KEY, WORK_SECTION } from '@webpieces/repo-workflow-core';

import type { BashContext, Violation } from '@webpieces/hook-runtime';
import { Violation as V } from '@webpieces/hook-runtime';
import { BashRuleBase, EmptyRuleConfig } from '@webpieces/hook-runtime';
import { FixHint } from '@webpieces/hook-runtime';
import { logGuardDecision, GuardDecision, MATRIX_L2_UNROWED } from '../decision-log';

/** The rule name of the bash half of the DESIGN-phase lock. Keyless, like work-phase-guard. */
export const WORK_PHASE_BASH_GUARD = 'work-phase-bash-guard';

// `git config` flags that only READ — a command carrying one changes nothing.
const READ_FLAGS: ReadonlySet<string> = new Set(['--get', '--get-all', '--get-regexp', '--get-urlmatch', '-l', '--list', '--show-origin', '--show-scope', '--name-only', '--null', '-z']);
// `git config` flags that WRITE with no value argument (or with one, for --add / --replace-all).
const WRITE_FLAGS: ReadonlySet<string> = new Set(['--unset', '--unset-all', '--remove-section', '--rename-section', '--add', '--replace-all', '-e', '--edit']);
// Flags that take the next token as their argument (so it is not the key or the value).
const FLAGS_WITH_ARG: ReadonlySet<string> = new Set(['--file', '-f', '--blob', '--type', '--default', '--comment']);

/**
 * The bash half of the DESIGN-phase lock (#1529), kept deliberately small: it refuses a `git config`
 * WRITE of the work record — `wpwork.*` or `branch.<b>.wpTicket` — so an agent cannot type its way from
 * DESIGN to `phase = IMPLEMENT`. The phase moves only through `wp-review-design` / `wp-finish-design`,
 * whose own git call is a child process of the bin, not a hooked Bash call.
 *
 * Reads (`git config --get wpwork.gh-1.phase`, `git config wpwork.gh-1.phase`, `--list`) pass. Constructed
 * only when `commands.start-work.maxDesignRounds ≥ 1`, so with the feature OFF it does not exist.
 * Matches `commandCode`, so a commit message merely MENTIONING the keys is never read as a write.
 */
export class WorkPhaseBashGuardRule extends BashRuleBase<EmptyRuleConfig> {
    constructor(private readonly startWork: StartWorkConfig) {
        super(new EmptyRuleConfig(), WORK_PHASE_BASH_GUARD, WORK_PHASE_BASH_GUARD);
    }

    readonly description = 'Refuse hand-written git config writes of the work record (wpwork.* / branch.*.wpTicket) while commands.start-work is ON.';
    readonly fixHint = new FixHint(
        'The work record in .git/config is written only by the wp-* design commands.',
        'The phase moves forward through the design flow, never by hand:',
        [
            new Option(`\`${WP_REVIEW_DESIGN}\` — validates design.json and moves the work to IMPLEMENT or into design review.`, true),
            new Option(`\`${WP_FINISH_DESIGN}\` — reads the design verdicts and moves the work to IMPLEMENT.`),
        ],
    );

    check(ctx: BashContext): readonly Violation[] {
        if (!this.startWork.enabled) return [];
        const hit = ctx.commandCode.split(/[;&|\n]+/).find((segment: string): boolean => this.writesWorkRecord(segment));
        if (hit === undefined) return [];
        logGuardDecision(ctx.workspaceRoot, new GuardDecision(WORK_PHASE_BASH_GUARD, 'Bash', ctx.command, '-',
            'BLOCK_AI_CURE', 'work-record-write', '-', L0_FAULT_NONE, MATRIX_L2_UNROWED));
        return [new V(1, ctx.command, [
            `Refused: \`${hit.trim()}\` writes the work record (${WORK_SECTION}.* / branch.<b>.${BRANCH_TICKET_KEY}) by hand.`,
            `A piece of work leaves DESIGN only through \`${WP_REVIEW_DESIGN}\` (or \`${WP_FINISH_DESIGN}\` after a design`,
            'review), which validate the design before they move the phase. Reading the record is fine:',
            `\`git config --get-regexp ${WORK_SECTION}\`.`,
        ].join('\n'))];
    }

    private writesWorkRecord(segment: string): boolean {
        const tokens = segment.trim().split(/\s+/).filter((t: string): boolean => t !== '');
        const gitAt = tokens.indexOf('git');
        if (gitAt < 0) return false;
        const configAt = tokens.indexOf('config', gitAt + 1);
        if (configAt < 0) return false;
        const args = tokens.slice(configAt + 1);
        if (!args.some((t: string): boolean => this.isRecordKey(t))) return false;
        if (args.some((t: string): boolean => READ_FLAGS.has(t))) return false;
        if (args.some((t: string): boolean => WRITE_FLAGS.has(t))) return true;
        // `git config <key> <value>` writes; `git config <key>` reads.
        const positional: string[] = [];
        for (let i = 0; i < args.length; i++) {
            if (FLAGS_WITH_ARG.has(args[i])) { i++; continue; }
            if (!args[i].startsWith('-')) positional.push(args[i]);
        }
        return positional.length >= 2;
    }

    private isRecordKey(token: string): boolean {
        const key = token.toLowerCase();
        return key.startsWith(`${WORK_SECTION}.`) || (key.startsWith('branch.') && key.endsWith(`.${BRANCH_TICKET_KEY.toLowerCase()}`));
    }
}
