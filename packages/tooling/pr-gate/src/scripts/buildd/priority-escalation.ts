import { Option, RuleFailError } from '@webpieces/rules-config';

import { AiHarnessEnv } from '../workflow/ai-harness-env';
import { QueuePriority, QueuePriorityReader } from './build-daemon-protocol';

/** The rule name a refused or misspelled `--priority` is reported under (#1508), so it is greppable from a transcript. */
export const BUILD_PRIORITY_HUMAN_ONLY = 'build-priority-human-only';

/**
 * (#1508) HIGH and EMERGENCY are a HUMAN's escalation — the same words on `wp-build`, the gate commands,
 * `wp-build-queue --priority <id> <LEVEL>` and the public `QueuedWorkRequest`. Under an AI harness (the env
 * `AiHarnessEnv` reads, the same detection `wp-write-review` uses) they are REFUSED before anything runs, and the
 * refusal says to ask the human. NORMAL is never refused: it is the default, and lowering work never hurts anyone.
 */
export class PriorityEscalation {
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

    /** Throws when `level` is HIGH or EMERGENCY and an AI harness runs this process; `command` is what was typed. */
    assertAllowed(level: QueuePriority, command: string, env: NodeJS.ProcessEnv = process.env): void {
        if (level === QueuePriority.NORMAL) return;
        const harness = new AiHarnessEnv().present(env);
        if (harness.length === 0) return;
        throw new RuleFailError(BUILD_PRIORITY_HUMAN_ONLY,
            `\`--priority ${level}\` is a HUMAN's escalation, and this process runs under an AI agent ` +
                `(${harness.join(', ')} set), so it was REFUSED and nothing ran or changed. ${level} ` +
                (level === QueuePriority.EMERGENCY
                    ? 'starts work past the memory guard rails and the slot limit. '
                    : 'jumps the waiting line ahead of every other developer\'s work. ') +
                'An agent never sets it on its own.',
            undefined, undefined, [
                new Option(`Ask the human whether this work warrants ${level}. If it does, they run \`${command}\` ` +
                    'themselves, in their own terminal.', true),
                new Option(`Or run the same command without --priority (NORMAL): it waits its turn and starts by itself.`),
            ]);
    }
}
