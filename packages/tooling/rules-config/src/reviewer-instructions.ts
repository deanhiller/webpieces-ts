import * as path from 'path';
import { FrozenVisualReview, VISUAL_CONTRACT } from './visual-review-data';
import { VisualReviewContract } from './visual-review-contract';
import { injectable, bindingScopeValues } from 'inversify';
import { ReviewJsonService } from './review-json';
import { WRITE_REVIEW_BIN } from '@webpieces/repo-workflow-core';
import { DESIGN_STAGE, DESIGN_STAGE_FLAG, PR_STAGE, ReviewStageName } from './review-stage';

/** One pre-resolved place a reviewer would otherwise have to go hunting for. Data-only (per CLAUDE.md). */
export class ContextEntry {
    label: string;
    path: string; // ABSOLUTE, or '' when it could not be resolved
    note: string; // '(not installed)' / '(configured but missing)' — never silently dropped

    constructor(label: string, entryPath: string, note = '') {
        this.label = label;
        this.path = entryPath;
        this.note = note;
    }
}

/**
 * One reviewer's matched file, the extracted diff for it, AND the absolute path of the file itself.
 *
 * `sourcePath` exists because of a measured 0/4: four reviewers on one PR read the diff and not one opened a
 * single full source file. The instructions handed them an absolute path per diff and only a parent DIRECTORY
 * per source, so reading the diff was a paste and reading the source was "join this dir to that filename
 * yourself". Identical affordance, or the cheaper one wins every time. Data-only.
 */
export class BriefedFile {
    file: string; // repo-relative source path
    diffPath: string; // ABSOLUTE path of the extracted .diff
    sourcePath: string; // ABSOLUTE path of the file itself; '' for a deleted file, which has no after-state
    status: string; // 'M' | 'A' | 'D' | 'U' (untracked) | 'X' (excluded by config)
    diffBytes: number;
    truncated: boolean;

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        file: string,
        diffPath: string,
        sourcePath = '',
        status = 'M',
        diffBytes = 0,
        truncated = false,
    ) {
        this.file = file;
        this.diffPath = diffPath;
        this.sourcePath = sourcePath;
        this.status = status;
        this.diffBytes = diffBytes;
        this.truncated = truncated;
    }
}

/**
 * Everything ONE reviewer needs, with every path already resolved to an ABSOLUTE one.
 *
 * Absolute is not fussiness: a subagent's working directory is not guaranteed to be the repo root, and a
 * relative path that fails to resolve turns into a search, which is the cost this whole class exists to
 * remove. Data-only.
 */
export class ReviewerBriefing {
    reviewPool?: 'engineering' | 'ux';
    poolRound?: number;
    poolLimit?: number;
    poolAgents?: number;
    reviewerAssignment?: 'dedicated';
    repairAcceptance?: 'independent';
    evidenceContract?: 'visual-v1';
    visualDesignResolution = '';
    visualScopeSource = '';
    agentName: string; // the agent type the subagent is spawned as (webpieces-reviewer, or the override)
    docPath: string; // the checklist's guidance doc ('' when the checklist has none)
    repoRoot: string;
    diffDir: string; // '' when nothing was materialized
    allDiffPath: string;
    manifestPath: string;
    myFiles: BriefedFile[]; // ONLY this reviewer's matched files
    matchedPatterns: string[]; // [] ⇒ patternless: the whole diff is in scope
    sourceDirs: string[]; // deduped ABSOLUTE parent dirs of myFiles
    contextEntries: ContextEntry[];
    verdictPath: string; // ABSOLUTE review-round<N>-<id>.json
    checklistId: string;
    fileDiffCommand: string;
    dirty: boolean;
    // Facts ABOUT the manifest, surfaced inline so a reviewer learns the diff is complete without opening it.
    changedFileCount: number;
    truncatedCount: number;
    excludedCount: number;
    allDiffLines: number;
    allDiffBytes: number;
    // The three shas, by the names DiffManifest already uses. Printing two bare shas told a reviewer nothing
    // about WHAT the diff is taken against; C beside A makes "main has moved since the fork" self-evident.
    hashForkPoint: string;
    hashFeatureHead: string;
    hashMainHead: string;
    ownAgentFileInDiff: string; // ABSOLUTE path when this diff edits the reviewer agent's own file; '' otherwise
    // From the checklist's config `required`. Carried so the stage-② report can group the spawn blocks
    // (must run) apart from the ones the human is merely OFFERED, without a second lookup that could
    // disagree with the scan. The reviewer's OWN instructions do not mention it: a reviewer that has been
    // spawned reviews the same way either way, and telling an optional one it was optional invites it to
    // grade itself softer.
    required: boolean;
    round: number;
    maxRounds: number;
    remediationOnly: boolean;
    previousVerdictPath: string;
    remediationPath: string;
    stage: ReviewStageName; // which review this briefs (#1529): 'pr' reviews a diff, 'design' a design.json
    designPath: string; // ABSOLUTE design.json when stage is 'design'; '' otherwise

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(agentName: string, checklistId: string, repoRoot: string) {
        this.agentName = agentName;
        this.checklistId = checklistId;
        this.repoRoot = repoRoot;
        this.docPath = '';
        this.diffDir = '';
        this.allDiffPath = '';
        this.manifestPath = '';
        this.myFiles = [];
        this.matchedPatterns = [];
        this.sourceDirs = [];
        this.contextEntries = [];
        this.verdictPath = '';
        this.fileDiffCommand = '';
        this.dirty = false;
        this.changedFileCount = 0;
        this.truncatedCount = 0;
        this.excludedCount = 0;
        this.allDiffLines = 0;
        this.allDiffBytes = 0;
        this.hashForkPoint = '';
        this.hashFeatureHead = '';
        this.hashMainHead = '';
        this.ownAgentFileInDiff = '';
        // Fails CLOSED, like RequiredChecklist.required: a briefing built without the flag being copied is
        // treated as a blocking reviewer, never as a skippable one.
        this.required = true;
        this.round = 1;
        this.maxRounds = 1;
        this.remediationOnly = false;
        this.previousVerdictPath = '';
        this.remediationPath = '';
        this.stage = PR_STAGE;
        this.designPath = '';
    }
}

/**
 * The Read tool truncates at roughly this many lines, silently. Any path this file prints alongside a bigger
 * line count has to say so, or a reviewer reviews a fraction of a change and reports on all of it.
 */
export const READ_TRUNCATION_LINES = 2000;

/** Comfortably under {@link READ_TRUNCATION_LINES} — the size at which ALL.diff really is one clean Read. */
export const ALL_DIFF_ONE_READ_LINES = 1500;

/**
 * Renders the per-reviewer instructions file that `wp-review-upsert-pr` writes to
 * `.webpieces/pr-review/<feature>/instructions/<checklistId>.instructions.md` — ONE PER CHECKLIST, so a
 * subagent covering several checklists (`commands.pr-gate.reviewerAgents`) is simply handed several files.
 *
 * WHY this file exists, measured rather than assumed: a reviewer subagent on consumer-monorepo2 spent **14 of its
 * 26 tool calls** rediscovering context the tooling already had — three separate greps into
 * `node_modules/@webpieces` to locate a scanner, a hunt through terraform for queue names, and a
 * re-derivation of the dependency graph. It did not over-review; it was under-supplied. Everything below is
 * chosen to delete a specific one of those calls.
 *
 * It is GENERATED per run, and the reviewer agent (`.claude/agents/<name>.md`, by default the
 * webpieces-owned `webpieces-reviewer.md`) is checklist-agnostic and points here, because content a human
 * maintains goes stale and a reviewer follows the stale copy. The verdict
 * schema in particular comes from {@link ReviewJsonService.renderVerdictSchema}.
 *
 * `@injectable(bindingScopeValues.Singleton)` so it is injected by type and drawn in the DI design.
 */
@injectable(bindingScopeValues.Singleton)
export class ReviewerInstructionsService {
    constructor(private readonly reviewJsonService: ReviewJsonService) {}

    /** The dir holding this branch's generated instructions, beside its summary.json. */
    instructionsDirFor(repoRoot: string, featureName: string): string {
        return path.join(this.reviewJsonService.prDirFor(repoRoot, featureName), 'instructions');
    }

    /** The file name for one checklist's generated instructions. */
    fileNameFor(checklistId: string): string {
        return `${checklistId}.instructions.md`;
    }

    /** Absolute path of one checklist's generated instructions file. */
    pathFor(repoRoot: string, featureName: string, checklistId: string): string {
        return path.join(
            this.instructionsDirFor(repoRoot, featureName),
            this.fileNameFor(checklistId),
        );
    }

    render(briefing: ReviewerBriefing): string {
        const visual = this.visualSection(briefing);
        if (briefing.reviewPool)
            visual.unshift(
                `Pool: ${briefing.reviewPool}; round ${briefing.poolRound}/${briefing.poolLimit}; capacity ${briefing.poolAgents}. Event ${briefing.round} only names immutable files; it is not the pool counter.`,
                '',
            );
        if (briefing.stage === DESIGN_STAGE) return this.renderDesign(briefing) + visual.join('\n');
        return (
            [
                ...this.identity(briefing),
                ...this.checklistSection(briefing),
                ...this.diffSection(briefing),
                ...this.sourceSection(briefing),
                ...this.contextSection(briefing),
                ...visual,
                ...this.verdictSection(briefing),
                ...this.budgetSection(),
            ].join('\n') + '\n'
        );
    }

    /**
     * A DESIGN review (#1529): the same checklist, rounds, budget check and submission path as a diff
     * review, over a design.json that names the files the work will touch — not a diff, because no code
     * has been written yet. Every command carries `--stage design`, so the verdict lands beside the design.
     */
    private visualSection(b: ReviewerBriefing): string[] {
        if (b.evidenceContract !== VISUAL_CONTRACT) return [];
        const contract = new VisualReviewContract();
        const frozen = new FrozenVisualReview();
        frozen.workIdentity = contract.workIdentity(b.repoRoot, b.designPath);
        frozen.stage = b.stage;
        frozen.headSha = b.hashFeatureHead;
        frozen.dirty = b.dirty;
        if (b.repairAcceptance === 'independent') frozen.independentAcceptance = true;
        if (b.visualDesignResolution !== '')
            frozen.designResolution = contract.artifactIdentity(b.visualDesignResolution);
        const file = contract.freeze(
            b.verdictPath,
            b.checklistId,
            b.round,
            frozen,
            b.visualScopeSource,
        );
        return [
            ...(b.reviewerAssignment === 'dedicated'
                ? [
                      'DEDICATED assignment: authenticated reviewer context separate from implementation authors and EVERY other checklist. Model/role labels do not establish identity.',
                  ]
                : []),
            ...(b.repairAcceptance === 'independent'
                ? [
                      'INDEPENDENT repair acceptance: missing comparisons/repaired required UX need a focused RED follow-up within the frozen budget. Final ORANGE stays incomplete; author fixes cannot certify it.',
                  ]
                : []),
            ...contract.instructions(file, b.stage),
        ];
    }

    private renderDesign(b: ReviewerBriefing): string {
        return (
            [
                ...this.finalRoundHeader(b),
                `# Design checklist \`${b.checklistId}\` — reviewed by a \`${b.agentName}\` subagent`,
                '',
                `Design review ${b.reviewPool ? `${b.reviewPool} pool round ${b.poolRound} of ${b.poolLimit}; event ${b.round}` : `round ${b.round} of ${b.maxRounds}`}. No code has been written yet: you are reviewing a PLAN.`,
                '',
                '## FIRST — confirm this review is within the round budget',
                '',
                `Before you read anything else, run: \`pnpm ${WRITE_REVIEW_BIN} --checklist ${b.checklistId} ${DESIGN_STAGE_FLAG} --check\``,
                '',
                'If it REFUSES, do not review this checklist and submit nothing for it: report its refusal verbatim to',
                'the agent that spawned you.',
                '',
                `Your agent definition is \`${this.agentFileFor(b)}\`. If your harness did not load it for you, read it first.`,
                '',
                ...this.checklistSection(b),
                '## The design you are reviewing',
                '',
                `**Read this in full:** \`${b.designPath}\``,
                '',
                'It states the problem, the design, the test plan, and the files and projects the author EXPECTS to',
                'change. That list is best effort — judge whether the design is sound for what it says it will do,',
                'not whether the list is complete.',
                '',
                ...this.declaredTable(b),
                ...this.contextSection(b),
                '## Submit your verdict',
                '',
                `Submit EXACTLY this shape through \`${this.reviewJsonService.submitCommand(b.checklistId, DESIGN_STAGE)}\` —`,
                'the JSON on stdin (a heredoc is simplest), or `--file <path>`. Do NOT write',
                `\`${b.verdictPath}\` yourself: the bin validates the verdict, writes that file, and records that YOU`,
                'submitted it, and `wp-finish-design` REJECTS a verdict file written any other way.',
                '',
                '```',
                this.reviewJsonService.renderVerdictSchema(b.checklistId, DESIGN_STAGE, ''),
                '```',
                '',
                '## Budget',
                '',
                'Read the design and the CURRENT source of the files it names (a file that does not exist yet is new).',
                'Do NOT search `node_modules` or re-derive the dependency graph. If something you genuinely need is',
                'missing, name it in `output` and give your verdict on what you could actually see.',
            ].join('\n') + '\n'
        );
    }

    /** The declared files, each with its current on-disk path — the code the design proposes to change. */
    private declaredTable(b: ReviewerBriefing): string[] {
        if (b.myFiles.length === 0)
            return ['_The design declares no file this checklist matches._', ''];
        const why =
            b.matchedPatterns.length === 0
                ? `**In scope: ALL ${b.myFiles.length} declared path(s).**`
                : `**In scope: ${b.myFiles.length} declared path(s)** matching ${b.matchedPatterns.map((p: string): string => `\`${p}\``).join(', ')}:`;
        const rows = b.myFiles.map(
            (f: BriefedFile): string =>
                `| \`${f.file}\` | ${f.sourcePath === '' ? '_new — not on disk yet_' : `\`${f.sourcePath}\``} |`,
        );
        return [why, '', '| declared | current source |', '|---|---|', ...rows, ''];
    }

    private identity(b: ReviewerBriefing): string[] {
        return [
            ...this.finalRoundHeader(b),
            `# Checklist \`${b.checklistId}\` — reviewed by a \`${b.agentName}\` subagent`,
            '',
            b.reviewPool
                ? `${b.reviewPool} pool round ${b.poolRound} of ${b.poolLimit}; review event ${b.round}.`
                : `Global reviewer round ${b.round} of ${b.maxRounds}.`,
            '',
            ...this.budgetCheck(b),
            'Review this diff against THIS checklist only — not as a general code reviewer — and only over the',
            'files in scope below. If you were handed several of these files, review each checklist separately',
            'and write each one its own verdict. Never write a verdict for a checklist you were not handed.',
            '',
            `Your agent definition is \`${this.agentFileFor(b)}\`. If your harness did not load it for you`,
            '(Codex spawns a generic subagent), read it before anything else — it is the one canonical',
            'definition of how a reviewer works here.',
            '',
            '"You may not review your own authorship" means: you did not write this diff, so review it — but if',
            'the diff CHANGES YOU, say so in `output` rather than pretending the conflict is not there.',
            ...this.selfEditWarning(b),
            '',
            '_Generated per run by `wp-review-upsert-pr`. Everything below is already resolved for you; the',
            'paths are absolute because your working directory is not guaranteed to be the repo root._',
            '',
        ];
    }

    /**
     * The FINAL round's header (issue #1053), FIRST in the file so nothing above it can be read as the rule.
     * On the last round `wp-write-review` refuses red, so a reviewer that learned this only at submission time
     * would have written its findings for a re-review that never happens.
     */
    private finalRoundHeader(b: ReviewerBriefing): string[] {
        if ((b.poolRound ?? b.round) < (b.poolLimit ?? b.maxRounds)) return [];
        if (b.repairAcceptance === 'independent')
            return [
                'FINAL REVIEW ROUND: use ORANGE for any missing comparison or required repair. Acceptance remains INCOMPLETE.',
                'The budget is exhausted. Author fixes cannot certify this selected independent policy; no extra round runs.',
            ];
        return [
            'THIS IS THE FINAL REVIEW ROUND. There is no re-review. You may NOT mark red.',
            'Mark anything that must be fixed as ORANGE, with a concrete, actionable fix. The author will apply it',
            'best effort and ship without another review, so put every finding in now.',
            '',
        ];
    }

    /**
     * The FIRST thing a reviewer does (issue #1051): ask the gate whether this checklist may still be
     * reviewed. An author agent can spawn a reviewer from this file long after the round budget is spent —
     * the measured deadlock did — so the file itself carries the check, and `wp-write-review` enforces it.
     */
    private budgetCheck(b: ReviewerBriefing): string[] {
        return [
            '## FIRST — confirm this review is within the round budget',
            '',
            `Before you read anything else, run: \`pnpm ${WRITE_REVIEW_BIN} --checklist ${b.checklistId} --check\``,
            '',
            b.reviewPool
                ? `It confirms ${b.reviewPool} pool round ${b.poolRound} is within its frozen limit ${b.poolLimit}, and that`
                : `It confirms that round ${b.round} is within \`maxReviewerRounds\` (${b.maxRounds}) and that`,
            `\`${b.checklistId}\` has no verdict yet in this round. If it REFUSES, do not review this checklist and`,
            'submit nothing for it: report its refusal verbatim to the agent that spawned you. `wp-write-review`',
            'refuses an over-budget verdict anyway, so a review past the budget is wasted work that cannot be recorded.',
            '',
        ];
    }

    /** The absolute path of the reviewer agent's committed definition (`.claude/agents/<agentName>.md`). */
    agentFileFor(b: ReviewerBriefing): string {
        return path.join(b.repoRoot, '.claude', 'agents', `${b.agentName}.md`);
    }

    /**
     * Every PR that edits the review gate hits this: on the measured run, 5 of 8 changed files were the
     * reviewer agent files themselves, two reviewers reviewed their OWN definition, and neither flagged it —
     * neither had any guidance to. Detected by the tooling rather than left to the reviewer to notice.
     */
    private selfEditWarning(b: ReviewerBriefing): string[] {
        if (b.ownAgentFileInDiff === '') return [];
        return [
            '',
            `⚠️  THIS DIFF MODIFIES YOUR OWN AGENT FILE: \`${b.ownAgentFileInDiff}\``,
            'You are reviewing a change to your own definition. Review it anyway — and state that fact in',
            '`output`, so a human reading your verdict knows the reviewer and the reviewed were the same thing.',
        ];
    }

    private checklistSection(b: ReviewerBriefing): string[] {
        if (b.docPath === '') {
            return [
                '## Your checklist',
                '',
                'This checklist has no guidance doc — judge the diff on your own standards.',
                '',
            ];
        }
        return ['## Your checklist', '', `Read this FIRST: \`${b.docPath}\``, ''];
    }

    /**
     * The change itself. The MANIFEST leads, and the per-file table with it; `ALL.diff` is demoted to one
     * option among several, recommended only where it is actually the right read.
     *
     * That ordering is the fix for a measured 4/4 failure. `ALL.diff` used to be bolded, first, and framed as
     * "everything", with the manifest one unbolded line below it called a "path map" — which reads like a
     * lookup aid, not something to open. All four reviewers on that PR read `ALL.diff`, none opened the
     * manifest, and none could therefore have established that the combined view was complete. Reviewers did
     * exactly what the emphasis told them to; so the emphasis moved.
     */
    private diffSection(b: ReviewerBriefing): string[] {
        const lines = ['## The change you are reviewing', ''];
        if (b.remediationOnly) {
            lines.push(
                'This is a REMEDIATION-ONLY re-review. Verify the claimed fixes and inspect the remediation',
                'delta for regressions; do not restart a full review of the original branch diff.',
                '',
                `Previous reviewer verdict (verbatim): \`${b.previousVerdictPath}\``,
                `Author remediation response: \`${b.remediationPath}\``,
                '',
            );
        }
        if (b.dirty) {
            lines.push(
                '> ⚠️ This diff INCLUDES uncommitted and untracked work, so it is not what a',
            );
            lines.push(
                '> commit-to-commit range would show. Judge it anyway — it is what your checklist matched.',
            );
            lines.push('');
        }
        lines.push(
            ...this.manifestLines(b),
            ...this.basisLines(b),
            ...this.myFilesTable(b),
            ...this.allDiffLines(b),
        );
        if (b.fileDiffCommand !== '') {
            lines.push(`Reproduce any single file: \`${b.fileDiffCommand}\``);
            lines.push('');
        }
        lines.push(
            'Path matching is COARSE. Judge the change, not the path — if a matched file turns out to be',
        );
        lines.push('irrelevant to your checklist, say so in one sentence and move on.');
        lines.push('');
        return lines;
    }

    /**
     * The manifest, named as the authority AND with its own headline facts inlined. Inlining them is the
     * point: a reviewer that never opens the manifest still learns whether anything was truncated or
     * excluded, which is the one thing it could not otherwise have known it was missing.
     */
    private manifestLines(b: ReviewerBriefing): string[] {
        if (b.manifestPath === '') return [];
        const warn =
            b.truncatedCount + b.excludedCount > 0
                ? '  ⚠️ NOT everything is materialized — see the table.'
                : '';
        return [
            `**Path map — AUTHORITATIVE. Read this first:** \`${b.manifestPath}\``,
            `  ${b.changedFileCount} file(s) · ${b.truncatedCount} truncated · ${b.excludedCount} excluded${warn}`,
            '  Per file it carries: `status` (M/A/D/U/X), `bytes`, `file`/`fileAbs`, `diffFile`/`diffAbs`, and the',
            '  three shas below. It is the only place that records what was truncated or left out.',
            '',
        ];
    }

    /**
     * What the diff is taken AGAINST. Two bare shas in a `git diff` command said nothing about this, so a
     * reviewer could not tell a fork-point diff from a diff against main's current tip — and therefore could
     * not tell that anything merged to main since the fork is simply absent from what it is judging.
     * Rendering C beside A makes "main has moved" self-evident exactly when it has.
     */
    private basisLines(b: ReviewerBriefing): string[] {
        if (b.hashForkPoint === '') return [];
        const sameAsFork = b.hashMainHead === b.hashForkPoint;
        const cNote =
            b.hashMainHead === ''
                ? '(unresolved)'
                : sameAsFork
                  ? `${b.hashMainHead}   ← same as A, so main has not moved since the fork`
                  : `${b.hashMainHead}   ← main HAS MOVED since the fork`;
        return [
            "This diff is **fork-point → feature-head**, NOT a diff against main's current tip:",
            '```',
            `fork point   (A)  ${b.hashForkPoint}`,
            `feature head (B)  ${b.hashFeatureHead}`,
            `main head    (C)  ${cNote}`,
            '```',
            'Anything merged to main after A is NOT in this diff.',
            '',
        ];
    }

    /**
     * Source and diff get IDENTICAL affordance — an absolute path each, in adjacent columns. The previous
     * table gave an absolute path for the diff and nothing for the source, and the source went unread 4/4.
     */
    private myFilesTable(b: ReviewerBriefing): string[] {
        if (b.myFiles.length === 0) return ['_No files matched your patterns._', ''];
        const why =
            b.matchedPatterns.length === 0
                ? `**In scope: ALL ${b.myFiles.length} changed file(s)** — your checklist has no \`patterns\`, so the whole diff is yours.`
                : `**In scope: ${b.myFiles.length} file(s)** matching ${b.matchedPatterns.map((p: string): string => `\`${p}\``).join(', ')}:`;
        const rows = b.myFiles.map((f: BriefedFile): string => this.fileRow(f));
        return [
            why,
            '',
            '| file | status | its diff | full source |',
            '|---|---|---|---|',
            ...rows,
            '',
        ];
    }

    /**
     * One row. A truncated or excluded diff is flagged HERE, in the row, not left as a field inside a file the
     * reviewer has to think to open — and an oversized diff states the line count that makes a single Read
     * come back silently incomplete.
     */
    private fileRow(f: BriefedFile): string {
        const flags: string[] = [];
        if (f.truncated) flags.push('⚠️ diff TRUNCATED — read the source');
        if (f.status === 'X') flags.push('⚠️ EXCLUDED, not materialized — read the source');
        const status = [`\`${f.status}\``, ...flags].join(' ');
        const source = f.sourcePath === '' ? '_deleted — no file on disk_' : `\`${f.sourcePath}\``;
        return `| \`${f.file}\` | ${status} | \`${f.diffPath}\` (${f.diffBytes} bytes) | ${source} |`;
    }

    /**
     * `ALL.diff`, recommended ONLY where it is the right read. It is kept — for a patternless reviewer on a
     * small diff it is genuinely one Read instead of N, which is why all four used it — but the blanket
     * "everything on this branch" line was wrong in two different ways at once: it invited a pattern-scoped
     * reviewer to spend its budget on files it was explicitly not asked about, and it pointed a reviewer on a
     * large PR at a file that cannot survive one Read.
     */
    private allDiffLines(b: ReviewerBriefing): string[] {
        if (b.allDiffPath === '') return [];
        const size =
            b.allDiffLines === 0 ? '' : ` — ${b.allDiffLines} lines / ${b.allDiffBytes} bytes`;
        if (b.matchedPatterns.length > 0) {
            return [
                `The whole branch${size}, for CROSS-FILE CONTEXT if you need it: \`${b.allDiffPath}\``,
                "Your own files above are what you are reviewing; the rest of the branch is someone else's checklist.",
                '',
            ];
        }
        if (b.allDiffLines > ALL_DIFF_ONE_READ_LINES) {
            return [
                `⚠️ The combined diff is ${b.allDiffLines} lines and will NOT survive a single Read (the Read tool`,
                `truncates at ~${READ_TRUNCATION_LINES} lines, silently). Read the per-file diffs above instead, or page it:`,
                `\`${b.allDiffPath}\``,
                '',
            ];
        }
        return [
            `Whole-branch diff${size} — convenient at this size, but the per-file table above is authoritative:`,
            `\`${b.allDiffPath}\``,
            '',
        ];
    }

    /**
     * The rule that used to say "when you need to", and lost 4/4 to the more emphatic budget section 40 lines
     * later. "When you need to" delegates the judgment to a reviewer that, by construction, does not yet know
     * what it is missing. It has no opt-out now.
     */
    private sourceSection(b: ReviewerBriefing): string[] {
        const lines = [
            '## Read the full source — every file, every time',
            '',
            `Repo root: \`${b.repoRoot}\``,
            '',
        ];
        lines.push(
            '**READ THE FULL SOURCE OF EVERY FILE IN YOUR TABLE.** Not "if you need to" — every time.',
        );
        lines.push(
            'A hunk shows what changed; only the whole file shows what it changed INTO, and a change that',
        );
        lines.push('looks fine in isolation can still be wrong in place.');
        lines.push('');
        lines.push(
            'The `full source` column above is the path. For files marked `A` (added) you have already done',
        );
        lines.push(
            'this: an add-diff IS the complete file, byte for byte, so its diff and its source are the same',
        );
        lines.push(
            'text. For `M` (modified) and `D` (deleted) files the diff is a fragment — open the file.',
        );
        lines.push('');
        if (b.sourceDirs.length > 0) {
            lines.push('The neighbouring code lives under:');
            for (const dir of b.sourceDirs) lines.push(`- \`${dir}\``);
            lines.push('');
        }
        return lines;
    }

    /**
     * The section that deletes the `node_modules` greps. Entries come from config, because the tooling
     * cannot guess that a repo keeps its queue names in terraform — but it CAN resolve where a package
     * installed to, and it must never drop an entry silently: a missing path is stated as missing.
     */
    private contextSection(b: ReviewerBriefing): string[] {
        // Emitting NOTHING made the section this class exists for look like a feature that does not exist.
        // One line naming the config keys costs nothing and is the only hint a repo will ever get.
        if (b.contextEntries.length === 0) {
            return [
                '## Pre-resolved context',
                '',
                '_None configured for this repo. If you find yourself hunting for the same path on every review,',
                'it belongs in `pr-gate.reviewContext` / `pr-gate.reviewContextPackages` in `webpieces.config.json`._',
                '',
            ];
        }
        const lines = ['## Pre-resolved context (do not go hunting for these)', ''];
        for (const entry of b.contextEntries) {
            const suffix = entry.note === '' ? '' : `  ${entry.note}`;
            lines.push(
                `- **${entry.label}** — \`${entry.path === '' ? entry.note : entry.path}\`${entry.path === '' ? '' : suffix}`,
            );
        }
        lines.push('');
        return lines;
    }

    /**
     * The verdict shape, GENERATED — never restated in a hand-maintained file. `id` is pre-filled with this
     * reviewer's own checklist id so there is nothing to substitute and nothing to get wrong.
     */
    private verdictSection(b: ReviewerBriefing): string[] {
        return [
            '## Submit your verdict',
            '',
            `Submit EXACTLY this shape through \`${this.reviewJsonService.submitCommand(b.checklistId, PR_STAGE)}\` —`,
            'the JSON on stdin (a heredoc is simplest), or `--file <path>` naming a scratch file. Do NOT write',
            `\`${b.verdictPath}\` yourself: the bin validates the verdict, writes that file, and records that YOU`,
            'submitted it, and `wp-finish-upsert-pr` REJECTS a verdict file written any other way. The bin also',
            'refuses the coordinating agent, so nobody can submit this on your behalf.',
            '',
            '```',
            this.reviewJsonService.renderVerdictSchema(b.checklistId, PR_STAGE, ''),
            '```',
            '',
        ];
    }

    /**
     * The anti-hunting rule, with the changed files carved out explicitly.
     *
     * It used to read as "stay inside what you were given" and, being the LAST thing in the file, it beat
     * the source-reading instruction 4 times out of 4. It never distinguished HUNTING — greps into
     * `node_modules`, re-deriving the dependency graph — from OPENING A FILE IT WAS EXPLICITLY HANDED. The
     * distinction is now stated, because where two instructions conflict the later and more emphatic one wins.
     */
    private budgetSection(): string[] {
        return [
            '## Budget',
            '',
            'Do NOT search `node_modules`, do NOT re-derive the dependency graph, and do NOT hunt the repo for',
            'infrastructure config. That is hunting, and it is what wastes a review budget — those paths are',
            'either given above or were not configured.',
            '',
            'Reading the full text of a file that is IN your table is NOT hunting — it is the review. Budget for',
            'it: read the diff to see what changed, and the source to judge whether it is right in place.',
            '',
            'If something you genuinely need is missing, name it in `output` and give your verdict on what you',
            'could actually see.',
            '',
            'Open your diff files before writing a verdict. `wp-finish-upsert-pr` reads your own transcript and',
            'reports a verdict written without opening the diff. It also records the path of that transcript,',
            'beside what you were offered and what you read, in `provenance.json` next to your verdict file —',
            'so the review is auditable after the fact. You do not write that file, or the',
            '`review-round<N>-<id>.provenance.json` wp-write-review writes beside your verdict; the tooling does.',
        ];
    }
}
