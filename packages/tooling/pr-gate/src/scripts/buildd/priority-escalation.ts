import { gitCheckout, MachineApi } from '@webpieces/tooling-common';
import { HotfixCheckout, Option, RuleFailError } from '@webpieces/rules-config';
import { bindingScopeValues, injectable } from 'inversify';

import { AiHarnessEnv } from '../workflow/ai-harness-env';
import { QueuePriority, QueuePriorityReader } from './build-daemon-protocol';

/** The rule name a refused or misspelled `--priority` is reported under (#1508), so it is greppable from a transcript. */
export const BUILD_PRIORITY_HUMAN_ONLY = 'build-priority-human-only';

/** (#1516) The one question `--priority EMERGENCY` asks on the terminal. */
export const EMERGENCY_HUMAN_PROMPT =
    'EMERGENCY bypasses every memory guard and may stop other builds. Are you a human? Type \'human\' to continue: ';

/** (#1516) What an EMERGENCY ledger row and alert record: a human typed `human` at the prompt. */
export const ATTESTED_HUMAN = 'human';

/** (#1584) What a HOTFIX ledger row and alert record when an AI harness ran the command that asked for it. */
export const ATTESTED_AGENT = 'agent';

/** (#1584) The rule name a HOTFIX asked for from a branch without the `/hotfix/` segment is refused under. */
export const BUILD_PRIORITY_HOTFIX_BRANCH = 'build-priority-hotfix-branch';

/**
 * The CLI side of `--priority NORMAL|HIGH|HOTFIX|EMERGENCY` — `wp-build`, the gate commands and
 * `wp-build-queue --priority <id> <LEVEL>` — and (#1584) the HOTFIX branch check the public `BuildDaemonQueue`
 * shares with them.
 *
 * NORMAL and HIGH (#1516) are open to every caller, an AI agent included: HIGH only moves work to the front of
 * the line and keeps a deploy from being rejected for memory; it still waits for memory and slots and never
 * pre-empts anything.
 *
 * HOTFIX (#1584) is open to every caller too, with no prompt, but only for work from a branch carrying the exact
 * `/hotfix/` segment: `requireHotfixBranch` refuses it from any other checkout before anything runs, so it cannot
 * become the default for every build. Who asked (`attestedFor`) is read from the AI-harness environment.
 *
 * EMERGENCY bypasses every memory guard, so it is a HUMAN's word, and it is ASKED for, not inferred from the
 * environment: `confirm` puts {@link EMERGENCY_HUMAN_PROMPT} on the terminal (through `MachineApi`, the machine
 * edge) and continues only on the exact answer `human` — the same attestation `wp-human-post-pr` asks for. No
 * terminal (a piped or agent-run command), or any other answer, refuses before anything runs.
 *
 * The public `QueuedWorkRequest` never comes through here and never prompts: a consumer's CLI owns its own prompt.
 */
@injectable(bindingScopeValues.Singleton)
export class PriorityEscalation {
    constructor(private readonly machine: MachineApi) {}

    /** `--priority <value>` → its level; a misspelling is refused naming the four words. '' (no flag) is NORMAL. */
    parse(value: string, command: string): QueuePriority {
        if (value.trim() === '') return QueuePriority.NORMAL;
        const level = new QueuePriorityReader().parse(value);
        if (level !== null) return level;
        throw new RuleFailError(BUILD_PRIORITY_HUMAN_ONLY,
            `\`--priority\` takes ${QueuePriority.NORMAL}, ${QueuePriority.HIGH}, ${QueuePriority.HOTFIX} or ` +
                `${QueuePriority.EMERGENCY}, not ${JSON.stringify(value)}. Nothing ran.`,
            undefined, undefined, [new Option(`Re-run \`${command}\` without --priority (NORMAL).`, true)]);
    }

    /**
     * Returns for NORMAL, HIGH and HOTFIX. For EMERGENCY, asks the terminal and returns only on the exact answer `human`;
     * otherwise throws, before anything runs. `command` is the full command typed, `--priority EMERGENCY` included;
     * `highCommand` is that same command at HIGH, which the refusal offers as the no-prompt alternative.
     */
    /**
     * (#1584) Returns for every level but HOTFIX, and for HOTFIX only when `checkout` is on a branch carrying the exact
     * `/hotfix/` segment; otherwise throws before anything runs. `what` names the work asked for (the full command
     * typed, or the public client's request); `highInstead` is how to ask for the same work at HIGH, which the refusal
     * offers instead.
     */
    requireHotfixBranch(level: QueuePriority, checkout: string, what: string, highInstead: string): void {
        if (level !== QueuePriority.HOTFIX || new HotfixCheckout().isHotfix(checkout)) return;
        const branch = gitCheckout.branch(checkout);
        const on = branch === null ? `${checkout}, which has no branch checked out` : `branch ${JSON.stringify(branch)}`;
        throw new RuleFailError(BUILD_PRIORITY_HOTFIX_BRANCH,
            `\`--priority ${QueuePriority.HOTFIX}\` is only for work from a branch containing the exact \`/hotfix/\` ` +
                `segment, and ${what} runs on ${on}. It was REFUSED, and nothing ran or changed. HOTFIX is ` +
                'admitted at once and pre-empts other builds, so it is kept for hotfixes.',
            undefined, undefined, [
                new Option(`${highInstead} instead: HIGH puts this work at the front of the line, and still waits for ` +
                    'memory and a free slot.', true),
                new Option('If this really is a hotfix, do it on a branch named with the `/hotfix/` segment ' +
                    '(e.g. `dean/hotfix/<short-description>`), cut from the sha running in production.'),
            ]);
    }

    /**
     * (#1584) Who asked for `level`, as the ledger's `attested=` and the daemon's alert record it: `human` for an
     * EMERGENCY (a person typed it at the prompt); for a HOTFIX `agent` when an AI harness ran this process, else
     * `human`; '' for NORMAL and HIGH, which record nobody.
     */
    attestedFor(level: QueuePriority): string {
        if (level === QueuePriority.EMERGENCY) return ATTESTED_HUMAN;
        if (level !== QueuePriority.HOTFIX) return '';
        return new AiHarnessEnv().present(process.env).length > 0 ? ATTESTED_AGENT : ATTESTED_HUMAN;
    }

    async confirm(level: QueuePriority, command: string, highCommand: string): Promise<void> {
        if (level !== QueuePriority.EMERGENCY) return;
        const answer = await this.machine.askTerminal(EMERGENCY_HUMAN_PROMPT);
        if (answer !== null && answer.trim() === ATTESTED_HUMAN) return;
        const why = answer === null
            ? 'stdin is not a terminal (a piped or agent-run command), so nobody could answer the "are you a human?" ' +
                'prompt'
            : `the answer to the "are you a human?" prompt was ${JSON.stringify(answer.trim())}, not \`human\``;
        throw new RuleFailError(BUILD_PRIORITY_HUMAN_ONLY,
            `\`--priority ${QueuePriority.EMERGENCY}\` needs a human at a terminal, and ${why}. It was REFUSED, and ` +
                'nothing ran or changed. EMERGENCY bypasses every memory guard and may stop other builds.',
            undefined, undefined, [
                new Option(`Ask the human to run \`${command}\` in their own terminal and type \`human\` at the prompt.`,
                    true),
                new Option(`Or run \`${highCommand}\` instead: HIGH needs no prompt, puts this work at the front of ` +
                    'the line, and still waits for memory and a free slot.'),
            ]);
    }
}
