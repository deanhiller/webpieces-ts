import { Option, RuleFailError } from '@webpieces/rules-config';
import { MachineApi } from '@webpieces/tooling-common';
import { bindingScopeValues, injectable } from 'inversify';

import { QueuePriority, QueuePriorityReader } from './build-daemon-protocol';

/** The rule name a refused or misspelled `--priority` is reported under (#1508), so it is greppable from a transcript. */
export const BUILD_PRIORITY_HUMAN_ONLY = 'build-priority-human-only';

/** (#1516) The one question `--priority EMERGENCY` asks on the terminal. */
export const EMERGENCY_HUMAN_PROMPT =
    'EMERGENCY bypasses every memory guard and may stop other builds. Are you a human? Type \'human\' to continue: ';

/** (#1516) What an EMERGENCY ledger row and alert record: a human typed `human` at the prompt. */
export const ATTESTED_HUMAN = 'human';

/**
 * The CLI side of `--priority NORMAL|HIGH|EMERGENCY` — `wp-build`, the gate commands and
 * `wp-build-queue --priority <id> <LEVEL>`.
 *
 * NORMAL and HIGH (#1516) are open to every caller, an AI agent included: HIGH only moves work to the front of
 * the line and keeps a deploy from being rejected for memory; it still waits for memory and slots and never
 * pre-empts anything.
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

    /** `--priority <value>` → its level; a misspelling is refused naming the three words. '' (no flag) is NORMAL. */
    parse(value: string, command: string): QueuePriority {
        if (value.trim() === '') return QueuePriority.NORMAL;
        const level = new QueuePriorityReader().parse(value);
        if (level !== null) return level;
        throw new RuleFailError(BUILD_PRIORITY_HUMAN_ONLY,
            `\`--priority\` takes ${QueuePriority.NORMAL}, ${QueuePriority.HIGH} or ${QueuePriority.EMERGENCY}, not ` +
                `${JSON.stringify(value)}. Nothing ran.`,
            undefined, undefined, [new Option(`Re-run \`${command}\` without --priority (NORMAL).`, true)]);
    }

    /**
     * Returns for NORMAL and HIGH. For EMERGENCY, asks the terminal and returns only on the exact answer `human`;
     * otherwise throws, before anything runs. `command` is the full command typed, `--priority EMERGENCY` included;
     * `highCommand` is that same command at HIGH, which the refusal offers as the no-prompt alternative.
     */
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
