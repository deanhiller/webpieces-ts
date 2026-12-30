import {
    BRANCH_RETENTIONS,
    BRANCH_RETENTION_ARCHIVE_TAG,
    BRANCH_RETENTION_DELETE,
    BRANCH_RETENTION_KEEP,
} from '@webpieces/repo-workflow-core';
import { ChecklistValidator } from './checklist-validator';
import { ConfigBlock, PR_GATE_BLOCK } from './config-block';
import {
    ChecklistDefinition,
    DEFAULT_REVIEWER_AGENT_NAME,
    RawChecklistItem,
    REVIEWER_AGENTS_PLACEHOLDER,
    ReviewerAgentPolicy,
    toChecklist,
} from './checklist-config';
import { UPGRADE_SHIM_COMMAND } from './constants';
import { retiredKeyErrorsIn } from './retired-config-keys';

// The two `pr-gate` sub-sections whose validation is bulky enough to own a file: the review `checklists`
// and the one rationale key that is rejected outright. Split out of validate-config.ts only for size;
// loadAndValidate still reaches both through validatePrGateSection.

// Inline rationale is retired. This salt-specific error also avoids publishing bypass details.
const GATE_SALT_WHY = 'gateSaltWhy';

/**
 * Reject `gateSaltWhy` outright, and say why, so the next validate on upgrade FORCES its removal.
 *
 * webpieces.config.json is one of the first files a coding agent reads. A rationale note next to `gateSalt`
 * necessarily explains what the token protects, that the salt is committed, and therefore how to forge it —
 * i.e. it is a bypass how-to, sitting in the most-read file in the repo, defeating the only thing an
 * obscurity-grade mechanism has going for it. The rationale belongs in the webpieces source (pr-gate-config.ts
 * documents it in full for humans reading the tooling), never in consumer config. All other `*Why` keys are rejected by unknownKeyErrors; config prose lives in Markdown.
 */
// webpieces-disable no-any-unknown -- the already-narrowed opaque pr-gate section; only key PRESENCE is read
// webpieces-disable no-function-outside-class -- module-level config validator, matches the rest of this file
export function validateNoGateSaltRationale(s: Record<string, unknown>): string[] {
    if (!(GATE_SALT_WHY in s)) return [];
    return [
        `[pr-gate] DELETE the "${GATE_SALT_WHY}" key from webpieces.config.json. It is a rationale note next to ` +
            `"gateSalt", which means it spells out what the gate token protects and that the salt is committed — a ` +
            `bypass how-to in the file a coding agent reads first. The mechanism is obscurity-grade; documenting it ` +
            `here removes the obscurity. Nothing else needs changing: the reasoning is already documented in the ` +
            `webpieces source (PrGateConfig.gateSalt) for humans reading the tooling.`,
    ];
}

// The copy-paste checklist example, worded for the block it is printed about (PR_GATE_BLOCK reproduces the
// text this example always had).
// webpieces-disable no-function-outside-class -- pure message renderer beside the validators that print it
function checklistExample(block: ConfigBlock): string {
    return (
        'Example:\n' +
        '    "checklists": [\n' +
        '      { "id": "db-migrations",\n' +
        '        "doc": ".claude/review/db-migrations.md",\n' +
        '        "patterns": ["**/migrations/**", "**/*.sql"],\n' +
        '        "required": true }\n' +
        '    ]\n' +
        '  "id" names the checklist and keys its review-round<N>-<id>.json. Every checklist is reviewed by the\n' +
        '  webpieces-reviewer agent (or your own: "overrideReviewerAgent": true + "reviewerAgentName"), against\n' +
        `  its own "doc" (REQUIRED, REPO-relative). ${block.patternsOmitted}\n` +
        block.requiredExample
    );
}

// The label every RETIRED checklist-entry key is filed under in RETIRED_CONFIG_KEYS.
export const CHECKLIST_ENTRY_LABEL = '[pr-gate.checklists]';

/**
 * The `checklists` section of a pr-gate config: an ARRAY of { id, doc, patterns?, required }, and nothing else.
 *
 * The previous `{ "doc": "..." }` shape — which hid the same array in a `<!-- webpieces:checklists -->` HTML
 * comment inside a markdown doc — is REMOVED, not deprecated. It is rejected with the exact edit to make.
 * There is deliberately no back-compat branch: two accepted shapes means two code paths, two doc-resolution
 * rules and two sets of error messages to keep honest forever, while the migration itself is a mechanical
 * config edit that the coding agent reading this error applies in one pass. A hard failure naming the fix is
 * cheaper than permanent duality.
 *
 * Exported so the isolated validate-checklist-docs target reuses it. `repoRoot` (when known) lets the doc
 * existence checks run.
 */
// webpieces-disable no-any-unknown -- `value` is opaque consumer JSON until narrowed below
// webpieces-disable no-function-outside-class -- module-level config validator, matches the rest of this file
export function validateChecklistsSection(
    value: unknown,
    block: ConfigBlock,
    repoRoot?: string,
): string[] {
    if (Array.isArray(value)) return validateChecklistArray(value, block, repoRoot);
    if (typeof value === 'object' && value !== null && 'doc' in value)
        return [legacyManifestError(value, block)];
    return [
        `${block.tag} "checklists" must be an ARRAY of { "id", "doc", "patterns"?, "required" }. ${checklistExample(block)}`,
    ];
}

/**
 * The migration message for the removed `{ doc }` manifest shape. It names the doc the consumer pointed at,
 * because that is the file holding the array they must move, and spells out the one non-obvious part of the
 * move: entry `doc` paths used to resolve relative to that manifest doc and are now REPO-relative.
 */
// webpieces-disable no-any-unknown -- narrowing the opaque checklists section to read the old `doc` key
// webpieces-disable no-function-outside-class -- module-level config validator, matches the rest of this file
function legacyManifestError(value: object, block: ConfigBlock): string {
    const doc = (value as Record<string, unknown>)['doc'];
    const docRel = typeof doc === 'string' && doc.trim() !== '' ? doc : '<your review index doc>';
    return (
        `${block.tag} "checklists" is the REMOVED { "doc": "${docRel}" } shape. The checklist array no longer lives in\n` +
        `  an HTML comment inside a markdown doc — put it directly in webpieces.config.json:\n` +
        `    1. Open "${docRel}" and copy the JSON array out of its <!-- webpieces:checklists [...] --> comment.\n` +
        `    2. Replace  "checklists": { "doc": "${docRel}" }  with  "checklists": <that array>.\n` +
        `    3. Rewrite each entry's "doc" to be REPO-relative — they used to resolve relative to\n` +
        `       "${docRel}", so a bare "db-migrations.md" becomes e.g. ".claude/review/db-migrations.md".\n` +
        `    4. Delete the <!-- webpieces:checklists ... --> comment from "${docRel}"; keep the prose.\n` +
        `  ${checklistExample(block)}`
    );
}

/**
 * `required` is MANDATORY on every checklist entry — omitting it is an error, never a default.
 *
 * The error names the entry's own id, because that is what the consumer recognizes in a twelve-entry
 * array; `checklists[7]` alone means counting braces. It also states BOTH edits, because the whole point of
 * the key is that the answer differs per checklist and only the consumer knows which.
 *
 * Why a hard rejection instead of `?? true`: an accepted shape is never migrated. Defaulting to true
 * silently keeps the all-blocking behavior this key exists to relieve, and every consumer that would have
 * benefited stays on the old behavior forever without ever being told the dial exists. Defaulting to false
 * is worse — it would silently DOWNGRADE a live review gate on upgrade. Per CLAUDE.md the reader of this
 * message is a coding agent, so the migration is one mechanical pass.
 */
// webpieces-disable no-any-unknown -- one opaque checklist entry, narrowed by the typeof guards here
// webpieces-disable no-function-outside-class -- module-level config validator, matches the rest of this file
function requiredKeyErrors(e: Record<string, unknown>, i: number, block: ConfigBlock): string[] {
    const name = typeof e['id'] === 'string' && e['id'].trim() !== '' ? ` ("${e['id']}")` : '';
    if (e['required'] === undefined) {
        return [
            `${block.tag} checklists[${i}]${name} is missing "required". Every checklist must state one — there is\n` +
                `  no default, in either direction.\n` +
                `    "required": true   → ${block.requiredTrue}\n` +
                `    "required": false  → ${block.requiredFalse}\n` +
                `  ${checklistExample(block)}`,
        ];
    }
    if (typeof e['required'] !== 'boolean') {
        return [
            `${block.tag} checklists[${i}]${name}.required must be a boolean (true = blocking, false = optional) — not a string or number.`,
        ];
    }
    return [];
}

// Structurally check ONE entry — a bad `patterns` or a non-string `doc` is a config-file typo and deserves a
// `checklists[i]` message. A RETIRED key (the per-entry `subagent`) is reported with its migration edit.
// webpieces-disable no-any-unknown -- one opaque checklist entry, narrowed per-field below
// webpieces-disable no-function-outside-class -- module-level config validator, matches the rest of this file
function checklistEntryErrors(e: Record<string, unknown>, i: number, block: ConfigBlock): string[] {
    const errors = retiredKeyErrorsIn(e, CHECKLIST_ENTRY_LABEL).map(
        (m: string): string => `checklists[${i}] ${m}`,
    );
    if (
        e['reviewerPool'] !== undefined &&
        (e['reviewerPool'] !== 'ux' || e['reviewerAssignment'] !== 'dedicated')
    )
        errors.push(
            `${block.tag} checklists[${i}].reviewerPool must be ux with reviewerAssignment:dedicated.`,
        );
    if (e['reviewerAssignment'] !== undefined && e['reviewerAssignment'] !== 'dedicated')
        errors.push(
            `${block.tag} checklists[${i}].reviewerAssignment must be "dedicated" when selected.`,
        );
    if (
        e['repairAcceptance'] !== undefined &&
        (e['repairAcceptance'] !== 'independent' ||
            e['reviewerAssignment'] !== 'dedicated' ||
            e['evidenceContract'] !== 'visual-v1')
    )
        errors.push(
            `${block.tag} checklists[${i}].repairAcceptance:"independent" requires reviewerAssignment:"dedicated" and evidenceContract:"visual-v1".`,
        );
    if (e['id'] !== undefined && typeof e['id'] !== 'string') {
        errors.push(
            `${block.tag} checklists[${i}].id must be a string — the checklist's name; it keys review-round<N>-<id>.json.`,
        );
    }
    if (e['doc'] !== undefined && typeof e['doc'] !== 'string') {
        errors.push(
            `${block.tag} checklists[${i}].doc must be a string — the REPO-relative path to the checklist's guidance doc.`,
        );
    }
    if (
        e['patterns'] !== undefined &&
        !(
            Array.isArray(e['patterns']) &&
            // webpieces-disable no-any-unknown -- opaque array element, narrowed by the typeof guard
            e['patterns'].every((p: unknown): boolean => typeof p === 'string')
        )
    ) {
        errors.push(
            `${block.tag} checklists[${i}].patterns must be a string[] of path globs (omit or [] to run on every PR).`,
        );
    }
    if (e['evidenceContract'] !== undefined && e['evidenceContract'] !== 'visual-v1') {
        errors.push(
            `${block.tag} checklists[${i}].evidenceContract must be "visual-v1" when selected.`,
        );
    }
    errors.push(...requiredKeyErrors(e, i, block));
    return errors;
}

// Structurally check each entry, then hand the narrowed defs to ChecklistValidator for the id rules and the
// checks only the filesystem can answer (the guidance doc exists). The reviewer agent itself is repo-wide
// and is validated once, beside `overrideReviewerAgent` / `reviewerAgentName`, by validateReviewerAgentKeys.
// webpieces-disable no-function-outside-class -- module-level config validator, matches the rest of this file
function validateChecklistArray(
    // webpieces-disable no-any-unknown -- opaque consumer JSON entries, narrowed per-field below
    value: readonly unknown[],
    block: ConfigBlock,
    repoRoot?: string,
): string[] {
    const errors: string[] = [];
    const items: RawChecklistItem[] = [];
    // webpieces-disable no-any-unknown -- each array entry is opaque consumer JSON, narrowed field-by-field below
    value.forEach((entry: unknown, i: number): void => {
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
            errors.push(
                `${block.tag} checklists[${i}] must be an object { "id", "doc", "patterns"?, "required" }.`,
            );
            return;
        }
        // webpieces-disable no-any-unknown -- narrowing one opaque checklist entry
        const e = entry as Record<string, unknown>;
        errors.push(...checklistEntryErrors(e, i, block));
        // Only the fields that passed their type check reach toChecklist — the wrong-typed ones already
        // have their own error above, and must not crash the id/doc checks below.
        items.push({
            id: typeof e['id'] === 'string' ? e['id'] : undefined,
            doc: typeof e['doc'] === 'string' ? e['doc'] : undefined,
            required: e['required'] === true,
        });
    });
    // The reviewer policy plays no part in these checks (ids and docs), so a placeholder is bound here.
    const placeholder = new ReviewerAgentPolicy('', REVIEWER_AGENTS_PLACEHOLDER);
    const defs = items.map(
        (item: RawChecklistItem): ChecklistDefinition => toChecklist(item, placeholder),
    );
    return [...errors, ...new ChecklistValidator().validate(repoRoot, defs, block)];
}

export const REVIEWER_AGENT_NAME_KEY = 'reviewerAgentName';
export const OVERRIDE_REVIEWER_AGENT_KEY = 'overrideReviewerAgent';
export const REVIEWER_AGENTS_KEY = 'reviewerAgents';
export const MAX_REVIEWER_ROUNDS_KEY = 'maxReviewerRounds';
export const GENERATED_PATTERNS_KEY = 'generatedPatterns';
const TIER_KEYS: readonly string[] = ['maxChangedLines', 'maxChangedFiles', 'agents'];
const TIER_EXAMPLE =
    `    "${REVIEWER_AGENTS_KEY}": [\n` +
    '      { "maxChangedLines": 300, "agents": 1 },\n' +
    '      { "maxChangedLines": 2000, "agents": 2 },\n' +
    '      { "agents": 3 }\n' +
    '    ],\n' +
    `    "${GENERATED_PATTERNS_KEY}": []`;

/**
 * `overrideReviewerAgent` (optional boolean, absent == false), `reviewerAgentName` (only with the override)
 * and `reviewerAgents` (required nonnegative integer; zero disables reviewer-agent reviews).
 *
 * The reviewer agent defaults to {@link DEFAULT_REVIEWER_AGENT_NAME} — the generic reviewer webpieces ships
 * and manages — so a new repo writes NOTHING here (issue #947). Replacing it changes how every PR is
 * reviewed, so it must be said out loud with `"overrideReviewerAgent": true` (greppable) AND a
 * `reviewerAgentName`. A name WITHOUT the override is rejected rather than silently ignored: a key that looks
 * meaningful but controls nothing is a second spelling of a decision (.claude/rules/no-backwards-compat.md).
 *
 * `reviewerAgents` is REQUIRED while the gate is active, for the same reason `required` and `mergeMode` have
 * no default: it sets the PRICE of every review round, and a price nobody chose is the one that stops the
 * gate being run. It used to be optional, and absent meant one SEPARATE subagent per checklist — so a repo
 * with four required checklists charged a one-line typo fix four full reviewer spawns re-reading the same
 * diff, silently, having never been asked. The absent branch is GONE rather than kept as a fallback: an
 * accepted shape is never migrated, and the number is the whole decision the key exists to record.
 */
// webpieces-disable no-any-unknown -- the already-narrowed opaque pr-gate section; three keys are read
// webpieces-disable no-function-outside-class -- module-level config validator, matches the rest of this file
export function validateReviewerAgentKeys(s: Record<string, unknown>, repoRoot?: string): string[] {
    const errors: string[] = [];
    const override = s[OVERRIDE_REVIEWER_AGENT_KEY];
    const hasName = REVIEWER_AGENT_NAME_KEY in s;
    const name = s[REVIEWER_AGENT_NAME_KEY];
    const named = typeof name === 'string' && name.trim() !== '';
    if (OVERRIDE_REVIEWER_AGENT_KEY in s && typeof override !== 'boolean') {
        errors.push(
            `[pr-gate] "${OVERRIDE_REVIEWER_AGENT_KEY}" = ${JSON.stringify(override)} is not valid — it must be true or ` +
                `false. Delete the key to use the webpieces reviewer (${DEFAULT_REVIEWER_AGENT_NAME}); set it to true, together ` +
                `with "${REVIEWER_AGENT_NAME_KEY}", to use an agent of your own.`,
        );
    } else if (override === true && !named) {
        errors.push(
            `[pr-gate] "${OVERRIDE_REVIEWER_AGENT_KEY}": true needs "${REVIEWER_AGENT_NAME_KEY}" — add the agent type every ` +
                `reviewer subagent is spawned as (its .claude/agents/<name>.md must exist) to commands.pr-gate in ` +
                `webpieces.config.json:\n` +
                `    "${REVIEWER_AGENT_NAME_KEY}": "my-reviewer",\n` +
                `  Or delete "${OVERRIDE_REVIEWER_AGENT_KEY}" to use the webpieces reviewer (${DEFAULT_REVIEWER_AGENT_NAME}).`,
        );
    } else if (override !== true && hasName) {
        errors.push(
            `[pr-gate] "${REVIEWER_AGENT_NAME_KEY}" is set but "${OVERRIDE_REVIEWER_AGENT_KEY}" is not true, so it would be ` +
                `ignored. The reviewer agent defaults to ${DEFAULT_REVIEWER_AGENT_NAME} (.claude/agents/${DEFAULT_REVIEWER_AGENT_NAME}.md, ` +
                `written by \`${UPGRADE_SHIM_COMMAND}\`). Either:\n` +
                `  • remove "${REVIEWER_AGENT_NAME_KEY}" from commands.pr-gate in webpieces.config.json to use that default, or\n` +
                `  • set "${OVERRIDE_REVIEWER_AGENT_KEY}": true beside it to review with your own agent.`,
        );
    }
    const agentKeysValid = errors.length === 0;
    errors.push(...prGateReviewerAgentsErrors(s));
    errors.push(...maxReviewerRoundsErrors(s));
    // A disabled project never spawns this agent, so requiring its file would make `0` an incomplete opt-out.
    if (repoRoot !== undefined && agentKeysValid && s[REVIEWER_AGENTS_KEY] !== 0) {
        const agentName = override === true ? (name as string).trim() : DEFAULT_REVIEWER_AGENT_NAME;
        errors.push(
            ...new ChecklistValidator().validateReviewerAgent(
                repoRoot,
                new ReviewerAgentPolicy(agentName, REVIEWER_AGENTS_PLACEHOLDER),
            ),
        );
    }
    return errors;
}

/**
 * `commands.pr-gate.reviewerAgents` takes TWO forms, both permanent (issue #1579, whose acceptance criteria
 * require the number to keep behaving exactly as before): a nonnegative integer — one fixed cap — or an array
 * of size TIERS, where the diff's changed-line count picks the agent count. They are not two spellings of one
 * decision: a number cannot say "1 agent on a small PR, 3 on a large one", and a tier array cannot say "0".
 *
 * `generatedPatterns` belongs to the tier form only: REQUIRED beside a tier array (which generated files to
 * leave out of the measurement is the repo's call, and an unasked [] would be a default deciding it), and
 * REJECTED beside a number, where nothing measures and the key would control nothing.
 * Only the pr-gate block accepts tiers; `commands.start-work.reviewerAgents` stays a number.
 */
// webpieces-disable no-any-unknown -- the already-narrowed opaque pr-gate section; two keys are read
// webpieces-disable no-function-outside-class -- module-level config validator, matches the rest of this file
function prGateReviewerAgentsErrors(s: Record<string, unknown>): string[] {
    const value = s[REVIEWER_AGENTS_KEY];
    if (!Array.isArray(value)) {
        const errors = reviewerAgentsErrors(s, PR_GATE_BLOCK);
        if (GENERATED_PATTERNS_KEY in s)
            errors.push(
                `[pr-gate] "${GENERATED_PATTERNS_KEY}" is set but "${REVIEWER_AGENTS_KEY}" is a number, so nothing measures the ` +
                    `diff and the key would be ignored. Either delete "${GENERATED_PATTERNS_KEY}" from commands.pr-gate in ` +
                    `webpieces.config.json, or turn "${REVIEWER_AGENTS_KEY}" into size tiers:\n${TIER_EXAMPLE}`,
            );
        return errors;
    }
    return [...tierErrors(value), ...generatedPatternsErrors(s)];
}

// webpieces-disable no-any-unknown -- an opaque consumer JSON array, narrowed entry by entry
// webpieces-disable no-function-outside-class -- module-level config validator, matches the rest of this file
function tierErrors(tiers: unknown[]): string[] {
    const where = `[pr-gate] "${REVIEWER_AGENTS_KEY}"`;
    if (tiers.length === 0)
        return [`${where} is an empty array — give at least one tier, the last with no limit:\n${TIER_EXAMPLE}`];
    const errors: string[] = [];
    // webpieces-disable no-any-unknown -- each tier is opaque consumer JSON until narrowed below
    tiers.forEach((tier: unknown, i: number): void => {
        const label = `${where}[${i}]`;
        if (typeof tier !== 'object' || tier === null || Array.isArray(tier)) {
            errors.push(`${label} = ${JSON.stringify(tier)} is not a tier object like { "maxChangedLines": 300, "agents": 1 }.`);
            return;
        }
        // webpieces-disable no-any-unknown -- one opaque tier object, narrowed key by key below
        const t = tier as Record<string, unknown>;
        for (const key of Object.keys(t))
            if (!TIER_KEYS.includes(key))
                errors.push(`${label} has unknown key "${key}" — a tier accepts only ${TIER_KEYS.join(', ')}.`);
        if (!(typeof t['agents'] === 'number' && Number.isInteger(t['agents']) && t['agents'] > 0))
            errors.push(
                `${label}.agents = ${JSON.stringify(t['agents'])} is not valid — it must be a positive integer (to switch ` +
                    `reviews off, set "${REVIEWER_AGENTS_KEY}": 0 instead of tiers).`,
            );
        for (const key of ['maxChangedLines', 'maxChangedFiles'])
            if (key in t && !(typeof t[key] === 'number' && Number.isInteger(t[key]) && (t[key] as number) >= 0))
                errors.push(`${label}.${key} = ${JSON.stringify(t[key])} is not valid — it must be a nonnegative integer.`);
        const limited = 'maxChangedLines' in t || 'maxChangedFiles' in t;
        const last = i === tiers.length - 1;
        if (last && limited)
            errors.push(
                `${label} is the LAST tier, so it must have no "maxChangedLines"/"maxChangedFiles" — every diff has to fit ` +
                    'some tier. Add a final { "agents": N } tier for diffs larger than every limit.',
            );
        if (!last && !limited)
            errors.push(
                `${label} has no "maxChangedLines" or "maxChangedFiles", so every diff fits it and the tiers after it can ` +
                    'never be chosen. Only the LAST tier may be unlimited.',
            );
    });
    return errors;
}

// webpieces-disable no-any-unknown -- the already-narrowed opaque pr-gate section; one key is read
// webpieces-disable no-function-outside-class -- module-level config validator, matches the rest of this file
function generatedPatternsErrors(s: Record<string, unknown>): string[] {
    const value = s[GENERATED_PATTERNS_KEY];
    if (!(GENERATED_PATTERNS_KEY in s))
        return [
            `[pr-gate] Missing required field "${GENERATED_PATTERNS_KEY}" — "${REVIEWER_AGENTS_KEY}" is size tiers, and this ` +
                `lists the globs of GENERATED files whose lines must not count toward the size. design.json/.md/.html, the ` +
                `architecture artifacts, lockfiles and "reviewDiffExclude" are always left out; add your own generated trees, ` +
                `or [] for none:\n    "${GENERATED_PATTERNS_KEY}": ["**/__generated__/**"],`,
        ];
    // webpieces-disable no-any-unknown -- each entry is opaque consumer JSON until narrowed here
    if (!Array.isArray(value) || value.some((p: unknown): boolean => typeof p !== 'string' || p.trim() === ''))
        return [`[pr-gate] "${GENERATED_PATTERNS_KEY}" = ${JSON.stringify(value)} is not valid — it must be an array of non-empty glob strings.`];
    return [];
}

/** `maxReviewerRounds`: required positive integer. Zero cannot describe an enabled or disabled policy. */
// webpieces-disable no-any-unknown -- the already-narrowed opaque pr-gate section; one key is read
// webpieces-disable no-function-outside-class -- module-level config validator, matches the rest of this file
function maxReviewerRoundsErrors(s: Record<string, unknown>): string[] {
    const max = s[MAX_REVIEWER_ROUNDS_KEY];
    if (!(MAX_REVIEWER_ROUNDS_KEY in s)) {
        return [
            `[pr-gate] Missing required field "${MAX_REVIEWER_ROUNDS_KEY}" — the maximum number of complete ` +
                `reviewer cycles one PR review state may start. Add this line beside "${REVIEWER_AGENTS_KEY}":\n` +
                `    "${MAX_REVIEWER_ROUNDS_KEY}": 2,\n` +
                '  1 = one full review followed by author remediation with no re-review. 2 = one full review plus ' +
                'one remediation-only re-review. There is deliberately no default: this repository owns the review budget.',
        ];
    }
    if (!(typeof max === 'number' && Number.isInteger(max) && max > 0)) {
        return [
            `[pr-gate] "${MAX_REVIEWER_ROUNDS_KEY}" = ${JSON.stringify(max)} is not valid — it must be a positive integer.`,
        ];
    }
    return [];
}

/**
 * `reviewerAgents`: present, and a nonnegative integer. Missing and wrong-typed get DIFFERENT messages — the
 * missing one has to teach a reader what the number means and what to weigh when picking it, because they
 * have never seen the key; the wrong-typed one only has to name the constraint they just broke.
 */
// webpieces-disable no-any-unknown -- the already-narrowed opaque pr-gate section; one key is read
// webpieces-disable no-function-outside-class -- module-level config validator, matches the rest of this file
export function reviewerAgentsErrors(s: Record<string, unknown>, block: ConfigBlock): string[] {
    const max = s[REVIEWER_AGENTS_KEY];
    if (!(REVIEWER_AGENTS_KEY in s)) {
        return [
            `${block.tag} Missing required field "${REVIEWER_AGENTS_KEY}" — the MOST reviewer subagents one review ` +
                `round may use. Add this line to ${block.path} in webpieces.config.json:\n` +
                `    "${REVIEWER_AGENTS_KEY}": 1,\n` +
                `  0 = ${block.reviewerAgentsZero}. ` +
                `1 = ONE subagent reviews every owed checklist (cheapest enabled setting; it is handed each checklist's ` +
                `instructions file and still writes one verdict file per checklist). A HIGHER number buys independent readers — ` +
                `set it to your checklist count for one subagent each — at that many times the tokens per PR. There is ` +
                `deliberately no default: this sets the price of every review round, and an unchosen price is what ` +
                `makes a gate expensive enough that people stop running it.`,
        ];
    }
    if (!(typeof max === 'number' && Number.isInteger(max) && max >= 0)) {
        return [
            `${block.tag} "${REVIEWER_AGENTS_KEY}" = ${JSON.stringify(max)} is not valid — it must be a nonnegative integer: ` +
                `0 = ${block.reviewerAgentsZero}; a positive ` +
                `value is the MOST reviewer subagents one review round may use, with owed checklists grouped across them.`,
        ];
    }
    return [];
}

// The `landPr` block: what happens to the LOCAL branch once its PR is in main. Optional — omitted
// means "archive-tag", which is deliberately the DEFAULT so a consumer gets the branch-accumulation
// fix without editing config at all. Repository-specific rationale belongs in Markdown, not free-form
// rationale prose and is tolerated, per the repo's convention for documenting comment-less JSON.
// webpieces-disable no-any-unknown -- `value` is the opaque consumer `landPr` value until narrowed here
// webpieces-disable no-function-outside-class -- module-level config validator, matches the rest of this file
export function validateLandPrSection(value: unknown): string[] {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return [
            `[pr-gate] "landPr" must be an object, e.g. { "branchRetention": "${BRANCH_RETENTION_ARCHIVE_TAG}" }.`,
        ];
    }
    // webpieces-disable no-any-unknown -- narrowing the opaque landPr object from consumer JSON
    const s = value as Record<string, unknown>;
    if (!('branchRetention' in s)) return [];
    const retention = s['branchRetention'];
    if (typeof retention === 'string' && BRANCH_RETENTIONS.includes(retention)) return [];
    return [
        `[pr-gate] "landPr.branchRetention" = "${String(retention)}" is not valid. ` +
            `Must be one of: ${BRANCH_RETENTIONS.join(', ')}.\n` +
            `  "${BRANCH_RETENTION_ARCHIVE_TAG}" — (default) tag the branch tip as archive/<date>/<branch>, THEN delete it. The\n` +
            `                 history stays byte-identical and restorable, but the branch stops counting\n` +
            `                 toward the branch cap and cannot be committed onto by accident.\n` +
            `  "${BRANCH_RETENTION_DELETE}"      — delete outright; recoverable only from the reflog, which expires.\n` +
            `  "${BRANCH_RETENTION_KEEP}"        — do not delete. Branches then accumulate until branch-creation-guard trips.`,
    ];
}

// A git ref COMPONENT this flow is willing to build a ref name out of. Deliberately much narrower than
// git's own check-ref-format: these two values are concatenated into a ref that a command then
// force-pushes, so anything that could be read as a flag, a path escape, or a glob is rejected outright
// rather than trusted to `git push` argument order.
const REF_COMPONENT = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

/**
 * Validate the optional `pr-gate.devDeploy` block — where `wp-finish-push-dev` publishes the disposable copy of
 * a feature branch, which ref is the shared dev branch itself, and where `--remove` pushes its marker.
 * Absent ⇒ `dev-include` / `dev` / `dev-remove`.
 *
 * `devBranch` must NOT contain a slash and must not sit inside `branchNamespace`: the whole point of the
 * namespace is that the composed dev branch is written by CI and the copies are written by developers, so
 * a config where one contains the other makes `--list` enumerate the deploy branch and makes the
 * "refused as a source branch" check ambiguous. `removeNamespace` must overlap neither, for the same
 * reason from the other side: a marker inside the copy namespace would be listed (and composed!) as a copy,
 * and the consumer's workflow deletes every marker it is triggered by.
 */
// webpieces-disable no-any-unknown -- `value` is the opaque consumer devDeploy value until narrowed here
// webpieces-disable no-function-outside-class -- module-level config validator, matches the rest of this file
export function validateDevDeploySection(value: unknown): string[] {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return [
            '[pr-gate] "devDeploy" must be an object, e.g. { "branchNamespace": "dev-include", "devBranch": "dev", "removeNamespace": "dev-remove" }.',
        ];
    }
    // webpieces-disable no-any-unknown -- narrowing the opaque devDeploy object from consumer JSON
    const s = value as Record<string, unknown>;
    const errors: string[] = [];
    errors.push(...validateRefComponent(s, 'branchNamespace', 'dev-include'));
    errors.push(...validateRefComponent(s, 'devBranch', 'dev'));
    errors.push(...validateRefComponent(s, 'removeNamespace', 'dev-remove'));
    if (errors.length > 0) return errors;

    const namespace =
        typeof s['branchNamespace'] === 'string' ? s['branchNamespace'].trim() : 'dev-include';
    const devBranch = typeof s['devBranch'] === 'string' ? s['devBranch'].trim() : 'dev';
    if (devBranch.includes('/')) {
        errors.push(
            `[pr-gate] "devDeploy.devBranch" = "${devBranch}" must be a single ref name with no "/" — it is the ` +
                `branch your CI composes and deploys, not a namespace.`,
        );
    }
    if (
        devBranch === namespace ||
        devBranch.startsWith(`${namespace}/`) ||
        namespace.startsWith(`${devBranch}/`)
    ) {
        errors.push(
            `[pr-gate] "devDeploy.devBranch" ("${devBranch}") and "devDeploy.branchNamespace" ("${namespace}") must not ` +
                `contain one another. The namespace holds the DISPOSABLE per-developer copies (written by wp-finish-push-dev); ` +
                `devBranch is the COMPOSED branch your CI rebuilds from origin/main. Overlapping them makes wp-finish-push-dev ` +
                `--list enumerate the deploy branch and makes "refused as a source branch" ambiguous.`,
        );
    }
    const removeNamespace =
        typeof s['removeNamespace'] === 'string' ? s['removeNamespace'].trim() : 'dev-remove';
    errors.push(...removeNamespaceOverlap(removeNamespace, 'branchNamespace', namespace));
    errors.push(...removeNamespaceOverlap(removeNamespace, 'devBranch', devBranch));
    return errors;
}

// `removeNamespace` must neither equal nor path-nest with `otherKey`'s value.
// webpieces-disable no-function-outside-class -- module-level config validator helper, matches the rest of this file
function removeNamespaceOverlap(
    removeNamespace: string,
    otherKey: string,
    other: string,
): string[] {
    const overlaps =
        removeNamespace === other ||
        removeNamespace.startsWith(`${other}/`) ||
        other.startsWith(`${removeNamespace}/`);
    if (!overlaps) return [];
    return [
        `[pr-gate] "devDeploy.removeNamespace" ("${removeNamespace}") and "devDeploy.${otherKey}" ("${other}") must ` +
            `not contain one another. The remove namespace holds the content-free MARKER refs wp-finish-push-dev --remove ` +
            `pushes, which your dev workflow triggers on and then deletes; overlapping it with the copies or the ` +
            `deploy branch makes the workflow delete — or compose — the wrong refs.`,
    ];
}

// One `devDeploy` string field: present ⇒ must be a non-empty, ref-safe string. Absent ⇒ the default.
// webpieces-disable no-any-unknown -- the already-narrowed opaque devDeploy object
// webpieces-disable no-function-outside-class -- module-level config validator, matches the rest of this file
function validateRefComponent(s: Record<string, unknown>, key: string, example: string): string[] {
    if (!(key in s)) return [];
    const raw = s[key];
    if (typeof raw !== 'string' || raw.trim() === '') {
        return [
            `[pr-gate] "devDeploy.${key}" must be a non-empty string, e.g. "${example}". Omit the key for the "${example}" default.`,
        ];
    }
    if (!REF_COMPONENT.test(raw.trim())) {
        return [
            `[pr-gate] "devDeploy.${key}" = "${raw}" is not a usable git ref name. Use letters, digits, ".", "_", ` +
                `"-" and "/" only, starting with a letter or digit (e.g. "${example}").`,
        ];
    }
    return [];
}
