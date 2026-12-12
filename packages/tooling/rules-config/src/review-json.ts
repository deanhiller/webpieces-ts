import * as fs from 'fs';
import { VisualReviewContract } from './visual-review-contract';
import { VisualReviewEvidence } from './visual-review-data';
import { ReviewContractSelection } from './review-contract-selection';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { injectable, bindingScopeValues } from 'inversify';
import { PR_REVIEW_DIR } from '@webpieces/tooling-common';
import { DotWebpieces, dotWebpieces } from '@webpieces/tooling-common';
import { InformAiError } from '@webpieces/tooling-common';
import { toError } from '@webpieces/tooling-common/to-error';
import { SummaryJsonSchemaRenderer } from './summary-json-schema-renderer';
import { AddressedIssuesParser } from './addressed-issues-parser';
import { VerdictSchemaRenderer } from './verdict-schema-renderer';
import { PR_STAGE, ReviewStageName } from './review-stage';
import { ChecklistOverride, ChecklistOverrideService, checklistOverrideService } from './checklist-override';
import {
    VERDICT_GREEN,
    VERDICT_YELLOW,
    VERDICT_ORANGE,
    VERDICT_RED,
    VERDICT_STATUSES,
    ChecklistResult,
    RequiredChecklist,
    ChecklistReviewContext,
    PrSummary,
    AddressedIssue,
    CK_PASS,
    CK_WARN,
    CK_OVERRIDDEN,
    CK_ORANGE_FIXED,
    CK_ORANGE,
    CK_FAIL,
    CK_MISSING,
    CK_BAD_FORMAT,
    ChecklistVerdict,
    PrContext,
} from './review-json-data';

// Re-exported so review-json.ts stays the single import site for the review vocabulary.
export { ChecklistOverride, ChecklistOverrideService, checklistOverrideService };
export {
    VERDICT_GREEN,
    VERDICT_YELLOW,
    VERDICT_ORANGE,
    VERDICT_RED,
    VERDICT_STATUSES,
    ChecklistResult,
    RequiredChecklist,
    ChecklistReviewContext,
    PrSummary,
    AddressedIssue,
    CK_PASS,
    CK_WARN,
    CK_OVERRIDDEN,
    CK_ORANGE_FIXED,
    CK_ORANGE,
    CK_FAIL,
    CK_MISSING,
    CK_BAD_FORMAT,
    ChecklistVerdict,
    PrContext,
};

const RISK_LEVELS = ['green', 'yellow', 'red'] as const;
const EMOJI_FOR_LEVEL: Record<string, string> = { green: '🟢', yellow: '🟡', red: '🔴' };

// Where `wp-finish-upsert-pr` retires the summary.json it just consumed, and the note it stamps on the way.
// The key sorts first in the written JSON because it is written first — an AI that opens the file to see
// whether it can reuse the summary reads what the file IS before it reads a title it might be tempted to keep.
const OLD_SUMMARY_FILE = 'old-summary.json';
const ARCHIVE_NOTE_KEY = '_ARCHIVED_AUDIT_ONLY';
const ARCHIVE_NOTE =
    'ARCHIVE — this is the PR summary from the PREVIOUS wp-finish-upsert-pr run on this branch, kept for audit ' +
    'purposes only. It is NOT the summary for a new round: it describes the code as of the last PR ' +
    'update, which has since moved. If you are updating the PR again, write a FRESH summary.json at the path ' +
    "pnpm wp-review-upsert-pr prints; do not copy this file's title, summary or risk level forward without " +
    're-deciding each one. Overwritten by every finish, so only the most recent summary is ever here.';

// A verdict file is named by its ROUND (issue #1053): `review-round<N>-<id>.json`, one per round, never
// overwritten. The id is matched EXACTLY (escaped), so `review-round2-fixes.json` (the author's recorded
// fixes for round 2) and a provenance file beside a verdict can never be read as a verdict.
const VERDICT_FILE_PREFIX = 'review-round';

/** Locates + loads/validates the AI-authored summary.json. `@injectable(bindingScopeValues.Singleton)` so it's drawn in the design. */
@injectable(bindingScopeValues.Singleton)
export class ReviewJsonService {
    constructor(
        private readonly dotDir: DotWebpieces = dotWebpieces,
        private readonly overrides: ChecklistOverrideService = checklistOverrideService,
    ) {}

    // The per-feature PR working dir: `<tree>/.webpieces/pr-review/<feature>`. An agent AUTHORS
    // summary.json here, and each reviewer subagent authors its own review-round<N>-<id>.json beside it —
    // which is why it must be inside the tree: a worktree-isolated agent's Write is refused for any path
    // under the shared checkout. See DotWebpieces.tree().
    prDirFor(repoRoot: string, featureName: string): string {
        return this.dotDir.treeFile(repoRoot, PR_REVIEW_DIR, featureName);
    }

    // Absolute path of the summary.json for a feature — beside pr-body.md, keyed by branch name.
    summaryJsonPath(repoRoot: string, featureName: string): string {
        return path.join(this.prDirFor(repoRoot, featureName), 'summary.json');
    }

    // Absolute path of the pr-context.json for a feature (the diff base/head + changed files).
    prContextPath(repoRoot: string, featureName: string): string {
        return path.join(this.prDirFor(repoRoot, featureName), 'pr-context.json');
    }

    // Where a consumed summary.json is archived to, beside it. Always the SAME path — it holds the last
    // summary and only the last one, so it can never be mistaken for a series that means something.
    oldSummaryJsonPath(summaryJsonFilePath: string): string {
        return path.join(path.dirname(summaryJsonFilePath), OLD_SUMMARY_FILE);
    }

    /** Keep the active PR intent available for updates; each publication gets an immutable audit copy. */
    snapshotSummaryJson(summaryJsonFilePath: string): string {
        const dir = path.join(path.dirname(summaryJsonFilePath), 'published-summaries');
        fs.mkdirSync(dir, { recursive: true });
        const snapshot = path.join(dir, `${randomUUID()}.json`);
        const raw = fs.readFileSync(summaryJsonFilePath, 'utf8');
        const note =
            'AUDIT ONLY — the summary used by this publication. The active PR intent is in ' +
            'summary.json beside published-summaries. Refresh the active file when intent, issue, title or risk changes.';
        fs.writeFileSync(snapshot, this.archivedBody(raw, note), { flag: 'wx' });
        return snapshot;
    }

    /**
     * Retire the PR summary `wp-finish-upsert-pr` just used: move summary.json to old-summary.json, stamped
     * with a note saying what it is. Returns the archive path, or '' when there was nothing to archive.
     *
     * The point is the MOVE, not the copy. summary.json left in place after a PR is posted is a live-looking
     * file describing a PR update that already happened, and the next run of stage ② on this branch finds it
     * sitting there — so a reviewer subagent that judges the PR's stated intent (its title, summary or risk
     * level) can read the previous run's summary and return GREEN against a title that no longer exists.
     * Nothing in the verdict distinguishes that from a real pass. Moving it means the only way to reach
     * finish again is to write a fresh one, and {@link loadSummaryJson} points at the archive when it is
     * missing so the archive reads as an audit trail rather than as a lost file.
     *
     * Called only after the PR is actually up: a finish that failed before publishing must stay re-runnable.
     */
    archiveSummaryJson(summaryJsonFilePath: string): string {
        if (!fs.existsSync(summaryJsonFilePath)) return '';
        const archivePath = this.oldSummaryJsonPath(summaryJsonFilePath);
        const raw = fs.readFileSync(summaryJsonFilePath, 'utf8');
        fs.writeFileSync(archivePath, this.archivedBody(raw, ARCHIVE_NOTE));
        fs.rmSync(summaryJsonFilePath);
        return archivePath;
    }

    /**
     * The archived bytes: the original JSON with an AUDIT-ONLY note as its FIRST key, so anything that opens
     * the file — human or AI — reads what it is before it reads any of its content.
     *
     * Falls back to the raw bytes when they do not parse. `loadSummaryJson` has already accepted the file, so
     * that is close to impossible, but preserving the original always beats losing it to a stamping failure,
     * since the archive exists precisely to be the record.
     */
    private archivedBody(raw: string, note: string): string {
        const parsed = this.tryParseObject(raw);
        if (parsed === null) return raw;
        // webpieces-disable no-any-unknown -- re-serializing opaque review fields verbatim; only the key ORDER is ours
        const stamped: Record<string, unknown> = {};
        stamped[ARCHIVE_NOTE_KEY] = note;
        for (const key of Object.keys(parsed)) stamped[key] = parsed[key];
        return JSON.stringify(stamped, null, 2) + '\n';
    }

    // webpieces-disable no-any-unknown -- opaque parsed JSON; the caller only re-serializes it
    private tryParseObject(raw: string): Record<string, unknown> | null {
        // webpieces-disable no-unmanaged-exceptions -- chokepoint: unparseable bytes are archived verbatim, never fatal
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            // webpieces-disable no-any-unknown -- parsed JSON is opaque; only its key order is used
            const parsed = JSON.parse(raw) as Record<string, unknown>;
            if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
            return parsed;
        } catch (err: unknown) {
            const error = toError(err);
            void error;
            return null;
        }
    }

    /**
     * Persist the PR's diff context so reviewer subagents can read the changed-file set + the exact base
     * sha. Returns the file path written.
     *
     * ALSO writes an immutable per-stage snapshot under `stages/<stage>.json` when `stage` is given.
     * `pr-context.json` is overwritten by each stage, so by the time anything goes wrong the earlier
     * states are gone — and "what did the tooling think the diff was at stage ①, vs ②, vs ③?" is exactly
     * the question you need answered when debugging a review that went sideways. The snapshots make the
     * review system auditable by an AI reviewing IT, which the single mutable file never could.
     */
    writePrContext(repoRoot: string, featureName: string, context: PrContext, stage = ''): string {
        const dir = this.prDirFor(repoRoot, featureName);
        fs.mkdirSync(dir, { recursive: true });
        const body = JSON.stringify(context, null, 2) + '\n';
        const p = this.prContextPath(repoRoot, featureName);
        fs.writeFileSync(p, body);
        if (stage !== '') {
            const stagesDir = path.join(dir, 'stages');
            fs.mkdirSync(stagesDir, { recursive: true });
            fs.writeFileSync(path.join(stagesDir, `${stage}.json`), body);
        }
        return p;
    }

    /**
     * The review context for a feature, recovered from the pr-context.json wp-start-upsert-pr already wrote.
     * Lets wp-finish-upsert-pr's "you still owe me review-round<N>-<id>.json" message inline the SAME self-sufficient
     * per-reviewer block start printed, instead of a checklist name and an indirection. Empty when the file
     * is absent or unreadable — the block then just omits those lines.
     */
    reviewContextFor(repoRoot: string, featureName: string): ChecklistReviewContext {
        const p = this.prContextPath(repoRoot, featureName);
        if (!fs.existsSync(p)) return new ChecklistReviewContext();
        // webpieces-disable no-unmanaged-exceptions -- chokepoint: an unreadable context file degrades to fewer printed lines, never a crash
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            // webpieces-disable no-any-unknown -- parsed JSON is opaque until narrowed on the next line
            const raw = JSON.parse(fs.readFileSync(p, 'utf8')) as Record<string, unknown>;
            const base = typeof raw['base'] === 'string' ? (raw['base'] as string) : '';
            // Recover the REPRODUCE command rather than re-deriving it: a context written by an older
            // pr-gate has no diffCommand, and guessing `<base> HEAD` there would resurrect the exact
            // empty-on-a-dirty-tree bug this field exists to kill. Absent ⇒ omit the line entirely.
            const cmd = typeof raw['diffCommand'] === 'string' ? (raw['diffCommand'] as string) : '';
            const diffDir = typeof raw['diffDir'] === 'string' ? (raw['diffDir'] as string) : '';
            const dirty = raw['dirty'] === true;
            return new ChecklistReviewContext(base, p, cmd === '' ? '' : `${cmd} -- <file>`, diffDir, dirty);
        } catch (err: unknown) {
            const error = toError(err);
            void error;
            return new ChecklistReviewContext('', p);
        }
    }

    // Copy-paste summary.json schema shared by every command that asks the coordinating AI to write it.
    summaryJsonSchemaHint(filePath: string, mainAgentInstructions = ''): string {
        return new SummaryJsonSchemaRenderer().render(filePath, mainAgentInstructions);
    }

    /**
     * The extra line the "no summary.json" complaint carries when a PREVIOUS summary was archived here. It
     * turns a bare "not found" — which reads as data loss, and invites hunting for the file — into the fact:
     * the last finish consumed it, and the archive is audit material, not a summary to reuse.
     */
    private archivedSummaryHint(filePath: string, retryCommand: string): string {
        const archive = this.oldSummaryJsonPath(filePath);
        if (!fs.existsSync(archive)) return '';
        return `\nA PREVIOUS PR summary was archived to ${archive} when the last ${retryCommand} consumed it.\n` + `That file is for AUDIT ONLY — it describes code this branch has since moved past. Write a fresh one:`;
    }

    // Names summary.json when the author wrote its OLD name (review.json until #1033 — refused by Claude
    // auto-mode as Self-Approval beside the review-round<N>-<id>.json verdicts). HARD CUT: the stale file is never read.
    private renamedFileHint(filePath: string): string {
        const stale = path.join(path.dirname(filePath), 'review.json');
        if (!fs.existsSync(stale)) return '';
        return `\n${stale} is IGNORED — the author's file was renamed to summary.json. ` + `Write the same JSON to ${filePath} instead.`;
    }

    /**
     * The per-checklist verdict file for ONE round, beside summary.json: `review-round<N>-<id>.json`.
     *
     * Round-numbered (issue #1053) so no round ever overwrites another. The top-level `review-<id>.json` this
     * replaced was overwritten by every submission, and a separate `rounds/<N>/` copy had to be kept in step
     * with it to recover the history: two records of one fact, and the copy was the one an agent could lose.
     */
    checklistResultPath(summaryJsonFilePath: string, checklistId: string, round: number): string {
        return path.join(path.dirname(summaryJsonFilePath), `${VERDICT_FILE_PREFIX}${round}-${checklistId}.json`);
    }

    /**
     * The HIGHEST round a verdict was submitted in for one checklist, or 0 when it has none. The live verdict
     * is always that one; every lower round is history. Derived from the files present, so there is no
     * counter to drift from them.
     */
    latestVerdictRound(summaryJsonFilePath: string, checklistId: string): number {
        const dir = path.dirname(summaryJsonFilePath);
        if (!fs.existsSync(dir)) return 0;
        const pattern = new RegExp(`^${VERDICT_FILE_PREFIX}(\\d+)-${this.escapeRegExp(checklistId)}\\.json$`);
        let latest = 0;
        for (const name of fs.readdirSync(dir)) {
            const match = pattern.exec(name);
            if (match !== null) latest = Math.max(latest, Number(match[1]));
        }
        return latest;
    }

    /** The verdict file name with the round left as `<N>`, for messages that name it before a round is known. */
    checklistResultPathTemplate(summaryJsonFilePath: string, checklistId: string): string {
        return path.join(path.dirname(summaryJsonFilePath), this.checklistFileName(checklistId));
    }

    /** The live (highest-round) verdict file for one checklist, or '' when none was ever submitted. */
    latestChecklistResultPath(summaryJsonFilePath: string, checklistId: string): string {
        const round = this.latestVerdictRound(summaryJsonFilePath, checklistId);
        return round === 0 ? '' : this.checklistResultPath(summaryJsonFilePath, checklistId, round);
    }

    private escapeRegExp(text: string): string {
        return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    /**
     * Load + validate the AI-authored summary.json. Throws InformAiError (with the schema) when missing,
     * unparseable, or structurally wrong. `required` is the set of checklists the diff matched: every one
     * must have a well-formed, passing (or overridden) review-round<N>-<id>.json or a validation error is raised
     * alongside the usual ones so the AI gets ONE message.
     */
    // webpieces-disable max-lines-new-methods -- one cohesive load+validate pass over the review fields
    loadSummaryJson(
        filePath: string, required: readonly RequiredChecklist[] = [], expectedMainAgentInstructions = '',
        orangeFixes: Record<string, string> = {},
        retryCommand = 'pnpm wp-finish-upsert-pr <tracker> <number>',
    ): PrSummary {
        const raw = this.readSummaryObject(filePath, expectedMainAgentInstructions, retryCommand);
        const errors: string[] = [];
        for (const field of ['agent', 'model']) {
            if (typeof raw[field] !== 'string' || raw[field].trim() === '') {
                errors.push(`"${field}" must be a non-empty string; use "unknown" when unavailable.`);
            }
        }
        const riskScore = raw['riskScore'];
        if (typeof riskScore !== 'number' || !Number.isFinite(riskScore) || riskScore < 0 || riskScore > 100) {
            errors.push(`"riskScore" must be a number 0–100, got ${JSON.stringify(riskScore)}.`);
        }
        const riskLevel = raw['riskLevel'];
        if (typeof riskLevel !== 'string' || !RISK_LEVELS.includes(riskLevel as (typeof RISK_LEVELS)[number])) {
            errors.push(`"riskLevel" must be one of: ${RISK_LEVELS.join(', ')}.`);
        }
        const title = typeof raw['title'] === 'string' ? (raw['title'] as string).trim() : '';
        if (title === '') {
            errors.push('"title" must be a non-empty, imperative PR title describing the change (no branch names).');
        }
        const mainAgentInstructions = this.validateMainAgentInstructions(raw, expectedMainAgentInstructions, errors);
        const addressesIssues = new AddressedIssuesParser().parse(raw['addressesIssues'], errors);

        const results = this.loadChecklistResults(filePath, required);
        for (const result of results) result.remediation = orangeFixes[result.id] ?? '';
        for (const err of this.requiredChecklistErrors(required, results, filePath)) errors.push(err);

        this.assertValidSummary(errors, filePath, expectedMainAgentInstructions, retryCommand);

        const level = riskLevel as string;
        const emoji = typeof raw['riskEmoji'] === 'string' && raw['riskEmoji'] !== '' ? (raw['riskEmoji'] as string) : (EMOJI_FOR_LEVEL[level] ?? '🟡');
        const summary = typeof raw['summary'] === 'string' ? (raw['summary'] as string) : '';

        return new PrSummary((raw['agent'] as string).trim(), (raw['model'] as string).trim(), title, riskScore as number, level, emoji, summary, this.asStringArray(raw['violations']), this.asStringArray(raw['risks']), this.asStringArray(raw['filesToReview']), addressesIssues, results, mainAgentInstructions);
    }

    private assertValidSummary(errors: string[], filePath: string, expectedMainAgentInstructions: string, retryCommand: string): void {
        if (errors.length === 0) return;
        throw new InformAiError(`summary.json has ${errors.length} error(s) — fix ALL, then re-run ${retryCommand}:\n\n` + errors.map((e: string): string => `  • ${e}`).join('\n') + `\n\n${this.summaryJsonSchemaHint(filePath, expectedMainAgentInstructions)}`);
    }

    /** Load the raw object and render every parse/shape error for the command that called us. */
    private readSummaryObject(
        filePath: string,
        expectedMainAgentInstructions: string,
        retryCommand: string,
        // webpieces-disable-next-line no-any-unknown -- opaque JSON is narrowed field-by-field by loadSummaryJson
    ): Record<string, unknown> {
        if (!fs.existsSync(filePath)) {
            throw new InformAiError(`Required summary.json not found.${this.renamedFileHint(filePath)}${this.archivedSummaryHint(filePath, retryCommand)}\n\n` + `${this.summaryJsonSchemaHint(filePath, expectedMainAgentInstructions)}\n\n` + `Then re-run: ${retryCommand}`);
        }
        const raw = this.parseSummaryJson(fs.readFileSync(filePath, 'utf8'), filePath, expectedMainAgentInstructions, retryCommand);
        if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) return raw;
        throw new InformAiError(`summary.json must be a JSON object.\n\n${this.summaryJsonSchemaHint(filePath, expectedMainAgentInstructions)}` + `\n\nThen re-run: ${retryCommand}`);
    }

    // webpieces-disable no-any-unknown -- AI-authored JSON boundary is validated before use
    private validateMainAgentInstructions(
        // webpieces-disable no-any-unknown -- opaque parsed JSON; only tested for key presence below
        raw: Record<string, unknown>,
        expected: string,
        errors: string[],
    ): string {
        const actual = typeof raw['main_agent_instructions'] === 'string' ? (raw['main_agent_instructions'] as string).trim() : '';
        if (expected !== '' && actual !== expected) errors.push('"main_agent_instructions" must exactly preserve the single-round instructions printed by stage ②.');
        return actual;
    }

    /**
     * The checklists that still OWE a verdict: no review-round<N>-<id>.json at all, a malformed one, or one whose
     * verdict is an un-overridden FAIL. This is the set every message lists — a checklist already PASSed or
     * OVERRIDDEN on this branch is deliberately NOT re-listed, because re-instructing it invites a redundant
     * second run and reads as though the earlier verdict did not count.
     */
    pendingChecklists(required: readonly RequiredChecklist[], results: readonly ChecklistResult[]): RequiredChecklist[] {
        return required.filter((req: RequiredChecklist): boolean => {
            const status = this.resolveVerdict(req, results).status;
            // CK_WARN must be listed here beside PASS/OVERRIDDEN. A yellow verdict SHIPS — leaving it out
            // would mark the checklist owed forever, so `outstanding` never empties and the PR is refused
            // permanently no matter how many times the reviewer runs.
            return status !== CK_PASS && status !== CK_WARN && status !== CK_OVERRIDDEN && status !== CK_ORANGE_FIXED;
        });
    }

    /**
     * The checklists whose latest verdict is ORANGE with no recorded author fix (issue #1053): a final-round
     * must-fix. A strict subset of {@link pendingChecklists}, split out because its cure is neither a
     * reviewer nor an override: the author fixes the code and records it with `wp-write-review-fixes`.
     */
    orangeChecklists(required: readonly RequiredChecklist[], results: readonly ChecklistResult[]): RequiredChecklist[] {
        return required.filter((req: RequiredChecklist): boolean => this.resolveVerdict(req, results).status === CK_ORANGE);
    }

    /**
     * THE renderer for "this final-round reviewer marked ORANGE": the finding verbatim, then the ONE way past
     * it. There is no re-review to ask for: the round cap is spent, and an orange is the reviewer saying so.
     */
    orangeError(req: RequiredChecklist, verdict: ChecklistVerdict): string {
        const finding = `${verdict.detail.split('\n').join('\n      ')}\n`;
        return `Checklist "${req.id}" is ORANGE — a final-round MUST-FIX that is never re-reviewed. The reviewer (${req.reviewer.agentName}) wrote:\n      `
            + finding
            + '      Fix it in the code, best effort, and commit the fix. Then record it with pnpm wp-write-review-fixes\n'
            + `      (one response {checklistId: "${req.id}", resolution, files}) and re-run. Do NOT spawn a reviewer for it:\n`
            + '      that was the last review round, and no further verdict can be recorded.\n';
    }

    /**
     * The OPTIONAL checklists (`required: false`) that matched the diff but have no verdict file at all.
     *
     * This is the ONE set that separates "nobody ran it" from "it failed", and the distinction is the whole
     * feature: an optional checklist with no verdict was legitimately not run — the human declined it — so
     * it must NOT block. An optional checklist with a RED verdict is not in
     * here (it resolves to CK_FAIL) and blocks exactly like a required one: choosing to run a reviewer and
     * then ignoring its answer would make the whole thing theater.
     *
     * A strict subset of {@link pendingChecklists}, computed here rather than at each call site so the
     * command that gates and the dashboard that reports cannot disagree about which checklists were skipped.
     */
    optionalWithoutVerdict(required: readonly RequiredChecklist[], results: readonly ChecklistResult[]): RequiredChecklist[] {
        return required.filter((req: RequiredChecklist): boolean => !req.required && this.resolveVerdict(req, results).status === CK_MISSING);
    }

    /**
     * The checklists that REFUSED: a reviewer ran, judged the change, and said no (CK_FAIL — status red with
     * no override). A strict subset of {@link pendingChecklists}, split out because it demands a completely
     * different action from the reader.
     *
     * Public so every command agrees on the set. When "refused" was computed ad hoc, a refusal and a
     * never-ran reviewer landed in one bucket and produced one message — "you MUST run these N reviewer
     * subagent(s)" — handed to an AI, which obediently re-spawned a reviewer that had already answered. It
     * refused again for the same reason, and the loop cost a full subagent run per pass while the reviewer's
     * actual finding was never shown to anyone. A refusal is a RESULT, not a missing step.
     */
    refusedChecklists(required: readonly RequiredChecklist[], results: readonly ChecklistResult[]): RequiredChecklist[] {
        return required.filter((req: RequiredChecklist): boolean => this.resolveVerdict(req, results).status === CK_FAIL);
    }

    /**
     * THE renderer for "this reviewer refused" — one wording, wherever the refusal surfaces. It exists as a
     * method because the text was previously inlined in {@link requiredChecklistErrors}, reachable only
     * through summary.json validation, while the command layer refused earlier with its own generic message.
     * Two messages for one event is how the useful one became unreachable; there is now exactly one.
     *
     * It always quotes the reviewer's own `output` verbatim: the finding is the whole point, and an error
     * that names a checklist without saying what it objected to gives the reader nothing to fix.
     *
     * IT NAMES THE WRITER, which is the half that was missing. The old text said WHAT to write ("set a
     * non-empty override") and WHERE, but never WHO MAY — so the only reachable move was an agent editing a
     * reviewer's verdict file in place, which the harness denies, which is how a human ended up hand-editing
     * JSON. The ship-anyway route is now a SEPARATE file the coordinating agent may write, and the command
     * that writes it is printed ready to run. See {@link ChecklistOverrideService.writerRule}.
     *
     * A red verdict is never moved or deleted (issue #1053): the next round's verdict is a NEW file,
     * `review-round<N+1>-<id>.json`, and the gate reads the highest round, so the refusal stays on disk as the
     * record of what was found.
     */
    refusalError(req: RequiredChecklist, verdict: ChecklistVerdict, summaryJsonFilePath: string): string {
        const finding = `${verdict.detail.split('\n').join('\n      ')}\n`;
        const head = `Checklist "${req.id}" FAILED review (status:"${VERDICT_RED}"). The reviewer (${req.reviewer.agentName}) wrote:\n      ` + finding;
        return head + '      Fix it, commit the fix, record it with pnpm wp-write-review-fixes, then re-run pnpm wp-review-upsert-pr <tracker> <number>.\n'
            + this.overrideRoute(req, summaryJsonFilePath);
    }

    /**
     * The ship-anyway paragraph: who may authorize, and the exact command that records it.
     *
     * Its own method because every refusal surface must say the identical thing about who may write an
     * override. A second copy of this paragraph is precisely how the previous one drifted into naming a
     * command that had since been deleted.
     */
    private overrideRoute(req: RequiredChecklist, summaryJsonFilePath: string): string {
        return (
            `      To SHIP ANYWAY a human must decide it, and the decision is recorded in its own file — ` +
            `${this.overrides.overrideFileName(req.id)}, never inside the reviewer's verdict.\n` +
            `      ${this.overrides.writerRule()}\n` +
            '      Run exactly this, replacing only the "reason" with what the human actually said:\n\n' +
            `${this.overrides.writeCommand(summaryJsonFilePath, req.id)}\n`
        );
    }

    // Read the LIVE verdict per required checklist: its highest-round `review-round<N>-<id>.json` beside
    // summary.json (issue #1053). A checklist with no verdict file is simply absent from the result (→ MISSING);
    // a malformed one is skipped. The id is matched exactly (see latestVerdictRound), so neither the author's
    // `review-round<N>-fixes.json` nor a provenance file can ever resolve as a verdict.
    loadChecklistResults(
        summaryJsonFilePath: string,
        required: readonly RequiredChecklist[],
    ): ChecklistResult[] {
        const results: ChecklistResult[] = [];
        for (const req of required) {
            const round = this.latestVerdictRound(summaryJsonFilePath, req.id);
            if (round === 0) continue;
            const p = this.checklistResultPath(summaryJsonFilePath, req.id, round);
            // The human's authorization is read from its OWN file beside the verdict, in the same pass, so
            // resolveVerdict never touches disk and every command resolves one outcome from one read.
            const parsed = this.parseChecklistResult(
                p,
                req.id,
                this.overrides.load(summaryJsonFilePath, req.id),
            );
            if (parsed === null) continue;
            parsed.round = round;
            if (parsed.problem !== '') { results.push(parsed); continue; }
            // webpieces-disable no-unmanaged-exceptions -- a persisted malformed verdict remains visible as a blocking format problem
            // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
            try {
                const selected = new ReviewContractSelection().selected(
                    summaryJsonFilePath,
                    req.id,
                    round,
                );
                new VisualReviewContract().validate(
                    summaryJsonFilePath,
                    req.id,
                    round,
                    parsed.visualEvidence,
                    parsed.status,
                    selected,
                );
                // webpieces-disable catch-must-propagate -- malformed persisted evidence is a blocking verdict format result, not an operational exception
            } catch (err: unknown) {
                const error = toError(err);
                parsed.problem = error.message;
            }
            results.push(parsed);
        }
        return results;
    }

    // Resolve ONE checklist's verdict from its review-round<N>-<id>.json. Central so summary.json enforcement AND the
    // finish-command dashboard agree on the outcome. `problem` is checked FIRST: a file whose verdict cannot
    // be read must not fall through to any shipping outcome.
    resolveVerdict(req: RequiredChecklist, results: readonly ChecklistResult[]): ChecklistVerdict {
        const result = results.find((r: ChecklistResult): boolean => r.id === req.id);
        if (!result) return new ChecklistVerdict(req.id, CK_MISSING, '');
        if (result.problem !== '') return new ChecklistVerdict(req.id, CK_BAD_FORMAT, result.problem);
        if (result.status === VERDICT_GREEN) return new ChecklistVerdict(req.id, CK_PASS, result.output);
        if (result.status === VERDICT_YELLOW) return new ChecklistVerdict(req.id, CK_WARN, result.output);
        // An ORANGE ships once the author has recorded a fix for it, and ONLY that way: it is the final
        // round's must-fix, so there is no re-review to wait for and no override to hunt (issue #1053).
        if (result.status === VERDICT_ORANGE) {
            return result.remediation !== ''
                ? new ChecklistVerdict(req.id, CK_ORANGE_FIXED, result.remediation)
                : new ChecklistVerdict(req.id, CK_ORANGE, result.output);
        }
        const override = result.override;
        // A malformed authorization is reported as a FORMAT problem, never treated as one: an override with
        // no stated reason authorizes nothing, and silently ignoring it would tell the reader their decision
        // was not recorded without ever saying why.
        if (override !== null && override.problem !== '') return new ChecklistVerdict(req.id, CK_BAD_FORMAT, override.problem);
        if (override !== null) return new ChecklistVerdict(req.id, CK_OVERRIDDEN, this.overrides.detail(override));
        return new ChecklistVerdict(req.id, CK_FAIL, result.output);
    }

    /**
     * One loud complaint per checklist whose verdict file EXISTS but cannot be read as a verdict — almost
     * always one still using the removed `success` field. Public and separate from
     * {@link requiredChecklistErrors} because `wp-finish-upsert-pr` refuses on missing reviewers BEFORE it
     * parses summary.json: without this, a legacy file would surface as the generic "no verdict yet" block
     * and the AI would re-run a reviewer that already ran instead of fixing four characters of JSON.
     */
    checklistFormatErrors(required: readonly RequiredChecklist[], results: readonly ChecklistResult[]): string[] {
        const errors: string[] = [];
        for (const req of required) {
            const verdict = this.resolveVerdict(req, results);
            if (verdict.status === CK_BAD_FORMAT) errors.push(verdict.detail);
        }
        return errors;
    }

    // Every matched checklist whose verdict is FAIL (reviewed, found a problem, no override) or MISSING (no
    // review-round<N>-<id>.json written) → one error each, printing the reviewer's `output` verbatim.
    private requiredChecklistErrors(required: readonly RequiredChecklist[], results: readonly ChecklistResult[], filePath: string): string[] {
        // Format complaints come from the ONE renderer, so wp-review-upsert-pr and wp-finish word them identically.
        const errors: string[] = this.checklistFormatErrors(required, results);
        for (const req of required) {
            const verdict = this.resolveVerdict(req, results);
            // CK_WARN ('yellow' — passed with concerns) is deliberately absent from this chain: it SHIPS.
            // The concern still reaches the PR, published in the checklist comment. Do not "fix" this.
            if (verdict.status === CK_FAIL) {
                // Through the ONE renderer, so this path and the command layer's refusal say the same thing.
                errors.push(this.refusalError(req, verdict, filePath));
            } else if (verdict.status === CK_ORANGE) {
                errors.push(this.orangeError(req, verdict));
            } else if (verdict.status === CK_MISSING) {
                // An OPTIONAL checklist with no verdict was legitimately not run — the human was offered it
                // and declined. Demanding it here would make
                // `required: false` mean nothing. Note the CK_FAIL branch above deliberately has no such
                // exemption: once an optional reviewer RUNS, its refusal counts.
                if (!req.required) continue;
                const doc = req.doc.trim() !== '' ? ` Read: ${req.doc}.` : '';
                errors.push(`Checklist "${req.id}" MATCHED this diff but has no verdict. Spawn the "${req.reviewer.agentName}" subagent to review it; ` + `IT submits the verdict with ${this.submitCommand(req.id, PR_STAGE)} — nobody writes ${this.checklistFileName(req.id)} by hand.${doc}`);
            }
        }
        return errors;
    }

    private checklistFileName(checklistId: string): string {
        return `${VERDICT_FILE_PREFIX}<N>-${checklistId}.json`;
    }

    /**
     * THE renderer for a reviewer's verdict schema — with the reviewer's own `id` already filled in.
     *
     * There is one because a verdict schema that lives anywhere a human maintains it goes stale, and a
     * reviewer follows the stale copy. That is not a hypothetical: when `success` was replaced by the
     * tri-state `status`, hand-written `.claude/agents/*.md` files kept documenting `success`, and a real
     * PR had to carry "the verdict format in your own agent .md file is OUT OF DATE" in the spawn prompt to
     * work around it. Every printed copy — the stage-② roster, the generated per-reviewer instructions
     * file, and the complaint raised against a malformed verdict — now comes from here. It ends with the
     * ONE way a verdict is submitted (`wp-write-review`, issue #863), never a file path to write.
     */
    renderVerdictSchema(id: string, stage: ReviewStageName, indent = '      '): string {
        return new VerdictSchemaRenderer().render(id, stage, indent);
    }

    /** THE command that submits one checklist's verdict (issue #863) — see VerdictSchemaRenderer. */
    submitCommand(id: string, stage: ReviewStageName): string {
        return new VerdictSchemaRenderer().submitCommand(id, stage);
    }

    // Unreadable objects retain their format complaint; absent/unparseable verdicts return null.
    // webpieces-disable no-any-unknown -- opaque parsed JSON, narrowed field-by-field
    private parseChecklistResult(filePath: string, id: string, override: ChecklistOverride | null): ChecklistResult | null {
        // webpieces-disable no-unmanaged-exceptions -- chokepoint: an unparseable per-checklist file is skipped, not fatal
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            // webpieces-disable no-any-unknown -- parsed JSON is opaque until narrowed below
            const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
            if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
            const output = typeof raw['output'] === 'string' ? (raw['output'] as string) : '';
            const status = typeof raw['status'] === 'string' ? (raw['status'] as string).trim().toLowerCase() : '';
            const agent = typeof raw['agent'] === 'string' ? raw['agent'].trim() : '';
            const model = typeof raw['model'] === 'string' ? raw['model'].trim() : '';
            const identityProblem = agent === '' || model === '' ? 'Both "agent" and "model" must be non-empty strings; use "unknown" when unavailable.' : '';
            const result = new ChecklistResult(agent, model, id, status, output, override, this.verdictProblem(filePath, id, status, raw) || identityProblem);
            result.visualEvidence = raw['visualEvidence'] as VisualReviewEvidence | undefined;
            return result;
        } catch (err: unknown) {
            const error = toError(err);
            void error;
            return null;
        }
    }

    /**
     * '' when the verdict can be READ. Otherwise the complaint to show the AI verbatim.
     *
     * The MOVED `override` field is checked FIRST, ahead of `status`, because it is the more specific fact: a
     * file carrying it was written against a schema that no longer exists, and a reader told only "status
     * must be green|yellow|red" would fix the wrong thing. It is rejected even when EMPTY — an accepted shape
     * is never migrated, and `"override": ""` sitting in a reviewer's file is the copy that teaches the next
     * reviewer the field still exists.
     *
     * The legacy-`success` case keeps its OWN message for the same reason: `success` was removed outright
     * (no compatibility mode), and a reviewer cannot tell a wrong value from a field that no longer exists.
     */
    private verdictProblem(
        filePath: string,
        id: string,
        status: string,
        // webpieces-disable-next-line no-any-unknown -- opaque parsed JSON; only tested for key presence here
        raw: Record<string, unknown>,
    ): string {
        // The ONE renderer — see renderVerdictSchema. A second copy here is what let the old `success` shape
        // survive in print after it was removed from the parser.
        const shape = this.renderVerdictSchema(id, PR_STAGE);
        const unknownKeys = Object.keys(raw).filter((key: string): boolean => !['id', 'status', 'agent', 'model', 'output', 'visualEvidence'].includes(key));
        if (unknownKeys.length > 0 && !('override' in raw) && !('success' in raw)) return `Unknown verdict fields: ${unknownKeys.join(', ')}`;
        if ('override' in raw) {
            return (
                `Checklist "${id}" wrote its verdict with the MOVED "override" field. A ship-anyway ` +
                "authorization is no longer part of a reviewer's verdict: it MOVED to its own file, " +
                `${this.overrides.overrideFileName(id)}, which only the coordinating agent writes and only on a ` +
                'human\'s in-session instruction. There is no compatibility mode — DELETE the "override" key from ' +
                `${filePath} by resubmitting it:\n${shape}`
            );
        }
        // webpieces-disable no-any-unknown -- comparing against the readonly literal tuple of valid colors
        if ((VERDICT_STATUSES as readonly string[]).includes(status)) return '';
        if ('success' in raw) {
            return `Checklist "${id}" wrote its verdict with the REMOVED "success" field. It is now a color ` + `"status" — there is no compatibility mode. Resubmit it as:\n${shape}`;
        }
        return `Checklist "${id}" wrote a verdict with no valid "status" (got ${JSON.stringify(status)}). ` + `It must be exactly one of ${VERDICT_STATUSES.join(', ')}:\n${shape}`;
    }

    // webpieces-disable no-any-unknown -- opaque parsed JSON value, narrowed to string[] here
    private asStringArray(value: unknown): string[] {
        if (!Array.isArray(value)) return [];
        // webpieces-disable no-any-unknown -- element of an opaque JSON array, narrowed by the type guard
        return value.filter((v: unknown): v is string => typeof v === 'string');
    }

    // Parse opaque AI-authored JSON, converting a SyntaxError into a readable InformAiError.
    // webpieces-disable no-any-unknown -- returns the opaque parsed object; loadSummaryJson narrows each field
    private parseSummaryJson(raw: string, filePath: string, expectedMainAgentInstructions = '', retryCommand = 'pnpm wp-finish-upsert-pr <tracker> <number>'): Record<string, unknown> {
        // webpieces-disable no-unmanaged-exceptions -- chokepoint: convert JSON.parse SyntaxError to an InformAiError for the AI
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            // webpieces-disable no-any-unknown -- parsed JSON is opaque until narrowed by the caller
            return JSON.parse(raw) as Record<string, unknown>;
        } catch (err: unknown) {
            const error = toError(err);
            throw new InformAiError(
                `summary.json is not valid JSON (${error.message}).\n\n` +
                    `${this.summaryJsonSchemaHint(filePath, expectedMainAgentInstructions)}\n\n` +
                    `Then re-run: ${retryCommand}`,
                { cause: error },
            );
        }
    }
}

// Temporary migration delegators to ReviewJsonService — removed once consumers inject it.
const reviewJsonSvc = new ReviewJsonService();

// webpieces-disable no-function-outside-class -- temporary back-compat delegator to ReviewJsonService; removed once consumers inject it
export function prDirFor(repoRoot: string, featureName: string): string {
    return reviewJsonSvc.prDirFor(repoRoot, featureName);
}

// webpieces-disable no-function-outside-class -- temporary back-compat delegator to ReviewJsonService; removed once consumers inject it
export function summaryJsonPath(repoRoot: string, featureName: string): string {
    return reviewJsonSvc.summaryJsonPath(repoRoot, featureName);
}

// webpieces-disable no-function-outside-class -- temporary back-compat delegator to ReviewJsonService; removed once consumers inject it
export function summaryJsonSchemaHint(filePath: string, mainAgentInstructions = ''): string {
    return reviewJsonSvc.summaryJsonSchemaHint(filePath, mainAgentInstructions);
}
