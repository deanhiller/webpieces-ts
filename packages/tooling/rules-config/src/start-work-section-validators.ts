import { BranchExperimentConfig } from './branch-experiment';
import { unknownKeyErrors } from './config-key-rules';
import { CONFIG_DOCUMENTATION_PATH } from './config-documentation';
import { START_WORK_BLOCK } from './config-block';
import { reviewerAgentsErrors, validateChecklistsSection } from './pr-gate-section-validators';

// The `commands.start-work` block (#1529). Split into its own file only for size, exactly as
// pr-gate-section-validators.ts was; validateCommandsSection reaches it.

const TAG = START_WORK_BLOCK.tag;
const MAX_DESIGN_ROUNDS = 'maxDesignRounds';
const DESIGN_REVIEW_MIN_FILES = 'designReviewMinFiles';
const REVIEWER_AGENTS = 'reviewerAgents';
const PROMPTS = 'prompts';
const CHECKLISTS = 'checklists';
const START_WORK_FIELDS: readonly string[] = [
    'experiment',
    'uxReview',
    MAX_DESIGN_ROUNDS, DESIGN_REVIEW_MIN_FILES, REVIEWER_AGENTS, PROMPTS, CHECKLISTS,
];
const PROMPT_FIELDS: readonly string[] = ['common', 'bug', 'feature'];

// The copy-paste entry a consumer without the block is handed. SEEDED OFF: "nobody has answered yet" must
// keep today's behaviour, the same reasoning as autoReapMergedBranches seeding false.
const SEED_ENTRY =
    '    "start-work": {\n' +
    '      "maxDesignRounds": 0\n' +
    '    }';

// What turning it ON looks like, so the reader of the missing-block error sees the whole decision.
const ON_EXAMPLE =
    '    "start-work": {\n' +
    '      "maxDesignRounds": 1,\n' +
    '      "designReviewMinFiles": 4,\n' +
    '      "reviewerAgents": 1,\n' +
    '      "prompts": {\n' +
    '        "common": "Before designing, read the responsibilities.md of every project you will touch.",\n' +
    '        "bug": "Reproduce the bug first and name the failing path.",\n' +
    '        "feature": "State the user-visible behaviour, including offline and on a slow network."\n' +
    '      },\n' +
    '      "checklists": []\n' +
    '    }';

/**
 * Validate `commands.start-work`. REQUIRED, with no default (`.claude/rules/no-rule-defaults.md`): a
 * missing block fails the load with the entry to paste, seeded `"maxDesignRounds": 0` (OFF — today's
 * behaviour). Once present:
 *   - `maxDesignRounds` is always required (a nonnegative integer — `0` is OFF, `≥ 1` is ON);
 *   - when ON, `designReviewMinFiles`, `reviewerAgents` and non-empty `prompts.common/.bug/.feature` are
 *     required too, because each decides something an ON repo's agents are told or charged;
 *   - when OFF, those keys may be written ahead of time, and are type-checked if they are;
 *   - `checklists` is optional either way and uses pr-gate's checklist validator, labelled `[start-work]`;
 *   - every other key is rejected.
 */
// webpieces-disable no-any-unknown -- `section` is opaque consumer JSON until narrowed here
// webpieces-disable no-function-outside-class -- module-level config validator, matches commands-section-validators.ts
export function validateStartWorkSection(section: unknown, repoRoot?: string): string[] {
    if (section === undefined) {
        return [
            `${TAG} Not configured in webpieces.config.json. There is no default — add this block under the ` +
            `"commands" section:\n\n${SEED_ENTRY}\n\n` +
            `  "maxDesignRounds": 0 keeps every guard and every message exactly as before. ≥ 1 turns ON the start-work ` +
            `flow: branches are created only by \`pnpm wp-start-work <tracker> <number> --branch <name> --kind bug|feature\`, ` +
            `a ticket is required, and the number is the design-review round ceiling. Turned ON it looks like:\n\n` +
            `${ON_EXAMPLE}\n\n  Config instructions: ${CONFIG_DOCUMENTATION_PATH}.`,
        ];
    }
    if (typeof section !== 'object' || section === null || Array.isArray(section)) {
        return [`${TAG} "start-work" must be an object. The entry to start from:\n\n${SEED_ENTRY}`];
    }
    // webpieces-disable no-any-unknown -- narrowing the opaque start-work object from consumer JSON
    const s = section as Record<string, unknown>;
    const errors: string[] = unknownKeyErrors(s, START_WORK_FIELDS, TAG);
    errors.push(...new BranchExperimentConfig().errors(s['experiment'], `${TAG}.experiment`));
    errors.push(...new BranchExperimentConfig().errors(s['uxReview'], `${TAG}.uxReview`, true));
    if (
        Array.isArray(s['checklists']) &&
        s['checklists'].some((entry): boolean => entry?.reviewerPool === 'ux') &&
        s['uxReview'] === undefined
    )
        errors.push(
            'Selected reviewerPool:ux requires explicit uxReview mode, exact branch, reviewerAgents and maxReviewerRounds.',
        );
    const rounds = s[MAX_DESIGN_ROUNDS];
    if (
        s['experiment'] &&
        Reflect.get(s['experiment'] as object, 'mode') === 'ON' &&
        Number(rounds) < 1
    )
        errors.push(`${TAG}.experiment ON requires positive maxDesignRounds.`);
    if (!(MAX_DESIGN_ROUNDS in s)) {
        errors.push(`${TAG} Missing required field "${MAX_DESIGN_ROUNDS}". There is no default: write "${MAX_DESIGN_ROUNDS}": 0 to keep ` +
            `today's behaviour, or ≥ 1 to turn the start-work flow ON. Config instructions: ${CONFIG_DOCUMENTATION_PATH}.`);
    } else if (!isNonNegativeInteger(rounds)) {
        errors.push(`${TAG} "${MAX_DESIGN_ROUNDS}" = ${JSON.stringify(rounds)} is not valid — it must be a nonnegative integer ` +
            '(0 = OFF; ≥ 1 = ON and the design-review round ceiling).');
    }
    const on = isNonNegativeInteger(rounds) && rounds >= 1;
    errors.push(...minFilesErrors(s, on));
    if (on || REVIEWER_AGENTS in s) errors.push(...reviewerAgentsErrors(s, START_WORK_BLOCK));
    errors.push(...promptsErrors(s[PROMPTS], on));
    if (CHECKLISTS in s) errors.push(...validateChecklistsSection(s[CHECKLISTS], START_WORK_BLOCK, repoRoot));
    return errors;
}

// webpieces-disable no-any-unknown -- the already-narrowed opaque start-work object; one key is read
// webpieces-disable no-function-outside-class -- module-level config validator helper
function minFilesErrors(s: Record<string, unknown>, on: boolean): string[] {
    const value = s[DESIGN_REVIEW_MIN_FILES];
    if (!(DESIGN_REVIEW_MIN_FILES in s)) {
        if (!on) return [];
        return [`${TAG} Missing required field "${DESIGN_REVIEW_MIN_FILES}" (required while "${MAX_DESIGN_ROUNDS}" ≥ 1) — a design ` +
            `declaring this many files or more is reviewed; fewer goes straight to implementation. 0 or 1 reviews every ` +
            `design. There is no default: add e.g. "${DESIGN_REVIEW_MIN_FILES}": 4.`];
    }
    if (isNonNegativeInteger(value)) return [];
    return [`${TAG} "${DESIGN_REVIEW_MIN_FILES}" = ${JSON.stringify(value)} is not valid — it must be a nonnegative integer.`];
}

// webpieces-disable no-any-unknown -- the opaque `prompts` value from consumer JSON
// webpieces-disable no-function-outside-class -- module-level config validator helper
function promptsErrors(value: unknown, on: boolean): string[] {
    if (value === undefined) {
        if (!on) return [];
        return [`${TAG} Missing required field "${PROMPTS}" (required while "${MAX_DESIGN_ROUNDS}" ≥ 1) — what ` +
            `wp-start-work prints: "common", then the one matching --kind. Add { "common": "…", "bug": "…", "feature": "…" }.`];
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return [`${TAG} "${PROMPTS}" must be an object { "common": "…", "bug": "…", "feature": "…" }.`];
    }
    // webpieces-disable no-any-unknown -- narrowing the opaque prompts object from consumer JSON
    const p = value as Record<string, unknown>;
    const errors: string[] = unknownKeyErrors(p, PROMPT_FIELDS, `${TAG} ${PROMPTS}`);
    for (const field of PROMPT_FIELDS) {
        const prompt = p[field];
        const present = field in p;
        if (present && typeof prompt !== 'string') {
            errors.push(`${TAG} "${PROMPTS}.${field}" must be a string.`);
        } else if (on && (!present || (prompt as string).trim() === '')) {
            errors.push(`${TAG} "${PROMPTS}.${field}" is required and must be non-empty while "${MAX_DESIGN_ROUNDS}" ≥ 1 — ` +
                `wp-start-work prints it to every agent starting ${field === 'common' ? 'any' : `a ${field}`} task.`);
        }
    }
    return errors;
}

// webpieces-disable no-any-unknown -- an opaque config value, narrowed by the typeof guard
// webpieces-disable no-function-outside-class -- module-level config validator helper
function isNonNegativeInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}
