/**
 * Which `commands.<key>` block a shared validator is reporting on, and what its settings DO there — so a
 * shared error message names the right block AND explains the right consequence. Data-only.
 *
 * The checklist and reviewer-agent validators were written for `commands.pr-gate` and hard-coded its
 * `[pr-gate]` label and its consequences ("wp-finish-upsert-pr refuses the PR"). `commands.start-work`
 * (#1529) declares the SAME `checklists[]` shape and the same `reviewerAgents` key, so the validators take
 * the block instead of being copied: one validator, two blocks, and every error names the block the
 * consumer actually has to edit and what its value changes there.
 */
export class ConfigBlock {
    /** The block's key under `commands`, e.g. `pr-gate`. */
    readonly key: string;
    /** The error prefix every message about this block opens with, e.g. `[pr-gate]`. */
    readonly tag: string;
    /** The block's dotted path, e.g. `commands.pr-gate`. */
    readonly path: string;
    /** What a checklist error names as the place to edit. */
    readonly checklistsSource: string;
    /** What `"required": true` does in this block. */
    readonly requiredTrue: string;
    /** What `"required": false` does in this block. */
    readonly requiredFalse: string;
    /** What omitted / empty `patterns` means in this block. */
    readonly patternsOmitted: string;
    /** What `"reviewerAgents": 0` does in this block. */
    readonly reviewerAgentsZero: string;
    /** The closing lines of the checklist example: what `"required"` true / false mean here. */
    readonly requiredExample: string;

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(key: string, requiredTrue: string, requiredFalse: string, patternsOmitted: string, reviewerAgentsZero: string, requiredExample: string) {
        this.key = key;
        this.tag = `[${key}]`;
        this.path = `commands.${key}`;
        this.checklistsSource = `${key}.checklists in webpieces.config.json`;
        this.requiredTrue = requiredTrue;
        this.requiredFalse = requiredFalse;
        this.patternsOmitted = patternsOmitted;
        this.reviewerAgentsZero = reviewerAgentsZero;
        this.requiredExample = requiredExample;
    }
}

/** `commands.pr-gate` — the PR review gate's block. Its wording is exactly what these messages always said. */
export const PR_GATE_BLOCK = new ConfigBlock(
    'pr-gate',
    'BLOCKING. wp-finish-upsert-pr refuses the PR until this reviewer passes.\n' +
        '                         This is what every checklist did before this key existed.',
    'OPTIONAL. When it matches the diff, wp-review-upsert-pr offers it and the\n' +
        '                         human may decline it. If they DO run it, a red verdict still blocks.',
    'Omit "patterns" (or use []) to run on every PR.',
    'reviewer-agent reviews are disabled for this project while the build and PR gate stay active',
    '  "required" is MANDATORY on every entry: true blocks the PR until the reviewer passes; false makes\n' +
        '  it an OPTIONAL review the human is offered and may decline (but if they DO run it, a red verdict\n' +
        '  still blocks).',
);

/** `commands.start-work` — the start-work / design-review block (#1529). Its patterns match DECLARED files. */
export const START_WORK_BLOCK = new ConfigBlock(
    'start-work',
    'BLOCKING. The design does not leave review until this reviewer passes\n' +
        '                         (or the last round is spent).',
    'OPTIONAL. When it matches the declared files it is offered, and may be declined.\n' +
        '                         If it DOES run, a red verdict still counts.',
    'Omit "patterns" (or use []) to review every design.',
    'design-reviewer agents are disabled for this project while the start-work flow stays on',
    '  "required" is MANDATORY on every entry: true keeps the design in review until the reviewer passes;\n' +
        '  false makes it an OPTIONAL review that may be declined (but if it DOES run, a red verdict counts).',
);
