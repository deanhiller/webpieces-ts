/**
 * The DATA-ONLY classes and status constants of the PR review system — the verdict a reviewer writes, the
 * checklist that demanded it, the resolved outcome, and the diff context handed to reviewers.
 *
 * Split out of review-json.ts, which holds the SERVICE that reads and writes them. The split is purely by
 * kind (data vs behaviour): review-json.ts re-exports every name below, so `from './review-json'` and
 * `from '@webpieces/rules-config'` keep resolving exactly as before and no consumer changes.
 */

import { VisualReviewEvidence } from './visual-review-data';
import { ReviewerAgentPolicy } from './checklist-config';
import { ChecklistOverride } from './checklist-override';

// The colors a reviewer subagent may report in `review-round<N>-<id>.json`. Not a boolean, because the
// boolean it replaced gave a reviewer no way to say "this passes, but a human should look at X" — the only
// way to raise a concern was to FAIL the PR and then override your own failure, which reads on the
// dashboard as a deliberately-accepted defect rather than as a note.
//
// RED and ORANGE are the two blocking colors, and WHICH one a reviewer may use is decided by the round
// (issue #1053). `commands.pr-gate.maxReviewerRounds` is a hard ceiling: red means "fix it and it will be
// reviewed again", which is only true while a round remains. On the FINAL round `wp-write-review` refuses
// red and the reviewer marks the finding ORANGE instead — "must fix, and nobody re-reviews it". The author
// fixes it best effort, records the fix with `wp-write-review-fixes`, and the PR ships with the finding and
// its claimed fix stamped on the dashboard. Before the final round orange is refused the other way round.
export const VERDICT_GREEN = 'green';
export const VERDICT_YELLOW = 'yellow';
export const VERDICT_ORANGE = 'orange';
export const VERDICT_RED = 'red';
export const VERDICT_STATUSES = [
    VERDICT_GREEN,
    VERDICT_YELLOW,
    VERDICT_ORANGE,
    VERDICT_RED,
] as const;

// The verdict a reviewer SUBAGENT submits into `.webpieces/pr-review/<featureSlug>/review-round<N>-<id>.json`,
// one per briefed checklist per round. One file per checklist per ROUND, so N concurrent reviewer subagents
// never clobber a shared file and no round's verdict is ever overwritten by a later one (issue #1053): the
// gate reads the HIGHEST round per checklist, and the earlier rounds stay on disk as the audit trail. It
// records the OUTCOME:
//   status:'green'                       → PASS
//   status:'yellow'                      → WARN (passes; the concern is published on the PR, nothing is blocked)
//   status:'orange' + a recorded fix     → ORANGE_FIXED (ships, stamped "author-fixed, not re-reviewed")
//   status:'orange' + no recorded fix    → ORANGE (refuse until the author records a fix)
//   status:'red' + an override-<id>.json → OVERRIDDEN (pass; the human's stated reason reaches the PR)
//   status:'red' + no override file      → FAIL (refuse; `output` is printed verbatim)
//
// THE `override` FIELD IS GONE FROM THIS FILE, and there is no compatibility mode. The ship-anyway
// justification used to live here as free text, which made the ONE participant who hears the human — the
// coordinating agent — the one participant that could not record it, because editing a reviewer's verdict
// file is (correctly) refused by the harness. It now lives in its own `override-<id>.json`; see
// ChecklistOverride. A verdict file still carrying an `override` key is reported through `problem` with the
// destination named, exactly as the removed `success` field is. Data-only (per CLAUDE.md).
export class ChecklistResult {
    visualEvidence?: VisualReviewEvidence;
    agent: string;
    model: string;
    id: string;
    status: string; // one of VERDICT_STATUSES; anything else is reported via `problem`
    output: string; // what the reviewer found; printed verbatim when the checklist fails
    // The HUMAN's authorization loaded from `override-<id>.json` beside this verdict, or null when there is
    // none. Loaded alongside the verdict so `resolveVerdict` needs no second read of disk and every command
    // resolves the same outcome from the same bytes.
    override: ChecklistOverride | null;
    // '' = a well-formed verdict. Non-empty = the file exists and parses but its verdict cannot be READ
    // (most often: it still uses the removed `success` field, or the moved `override` field). Carried as
    // data rather than thrown so the complaint can be reported by BOTH wp-review-upsert-pr and
    // wp-finish-upsert-pr in identical words, and so a legacy file is never silently mistaken for a missing one.
    problem: string;
    /**
     * Non-empty only for an ORANGE whose final-round fix the author recorded with `wp-write-review-fixes`:
     * the dashboard line "orange at <fromHead>, author-fixed in <toHead>, not re-reviewed: <resolution>".
     */
    remediation: string;
    /** The review round this verdict was submitted in — the N of `review-round<N>-<id>.json`. */
    round: number;

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        agent: string,
        model: string,
        id: string,
        status: string,
        output: string,
        override: ChecklistOverride | null,
        problem = '',
    ) {
        this.agent = agent;
        this.model = model;
        this.id = id;
        this.status = status;
        this.output = output;
        this.override = override;
        this.problem = problem;
        this.remediation = '';
        this.round = 0;
    }
}

/**
 * What the pr-gate command computed from the diff: a checklist this branch MATCHED (its patterns hit the
 * diff, so its reviewer subagent is in scope). Drives review-round<N>-<id>.json enforcement, provenance, the schema
 * hint, and the dashboard. Data-only.
 *
 * NAME NOTE: "Required" here means MATCHED, not mandatory — it predates `required` by a long way and is
 * the shared shape across review-json, the detector, the briefing builder, provenance and the dashboard.
 * Whether the reviewer must actually run is the {@link RequiredChecklist.required} field below.
 */
export class RequiredChecklist {
    reviewerPool?: 'ux';
    reviewerAssignment?: 'dedicated';
    repairAcceptance?: 'independent';
    evidenceContract?: 'visual-v1';
    id: string; // the checklist's name; keys review-round<N>-<id>.json and its instructions file
    reviewer: ReviewerAgentPolicy; // the agent type to spawn (agentType the harness stamps) + the round cap
    doc: string; // REPO-RELATIVE guidance doc the reviewer reads ('' → it just reads the diff)
    matchedFiles: string[]; // the changed files that matched it (for the dashboard + hint)
    // Which of the checklist's OWN globs actually fired. Printed so a reviewer can judge how coarse the
    // match was — a precise `db/migrations/**` hit means something different from a blanket `**` — and the
    // template tells reviewers that matching IS deliberately coarse. [] = no patterns (matches every PR).
    matchedPatterns: string[];
    // Straight from the checklist's config `required`. true = blocking; false = the human is offered it and
    // may decline. Carried on the MATCH rather than looked up from config downstream so the set that gates
    // and the set that is reported cannot disagree about which of the two a checklist is.
    required: boolean;

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        id: string,
        reviewer: ReviewerAgentPolicy,
        doc: string,
        matchedFiles: string[],
        matchedPatterns: string[] = [],
        // Defaulted to the BLOCKING value so any construction that forgets it fails closed — a test or a
        // future call site that silently produced an optional checklist would be a hole in the gate.
        required = true,
    ) {
        this.id = id;
        this.reviewer = reviewer;
        this.doc = doc;
        this.matchedFiles = matchedFiles;
        this.matchedPatterns = matchedPatterns;
        this.required = required;
    }
}

/**
 * The per-PR facts every reviewer subagent needs GIVEN to it, alongside its own checklist: the exact base
 * sha the gate diffs against and the file holding the complete changed-file set. Both used to live only in
 * a doc the printed instruction told the AI to go read, one indirection away from the instruction to hand
 * them over — so the printed block could not stand on its own. Data-only; empty = omit those lines.
 */
export class ChecklistReviewContext {
    baseSha: string; // the 3-point merge-base sha
    prContextPath: string; // path of pr-context.json — the AUTHORITATIVE full changed-file set
    /**
     * The exact command that reproduces ONE file's diff, with a `-- <file>` tail — NOT assembled by the
     * caller. This used to be hardcoded as `git diff <baseSha> HEAD -- <file>`, which returns NOTHING on a
     * dirty tree because the changed-file set is computed base→working-tree. See DiffBasis, which derives
     * this string from the same range the file set came from.
     */
    fileDiffCommand: string;
    diffDir: string; // dir of the MATERIALIZED diff (diff/ALL.diff + diff/files/…); '' when not written
    dirty: boolean; // true ⇒ the range includes uncommitted + untracked work, and must be said out loud

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        baseSha = '',
        prContextPath = '',
        fileDiffCommand = '',
        diffDir = '',
        dirty = false,
    ) {
        this.baseSha = baseSha;
        this.prContextPath = prContextPath;
        this.fileDiffCommand = fileDiffCommand;
        this.diffDir = diffDir;
        this.dirty = dirty;
    }
}

/**
 * One entry of summary.json's REQUIRED `addressesIssues` array (issue #1310): a ticket this PR addresses,
 * and whether merging it should CLOSE that ticket. Data-only.
 *
 * Both fields are required, with no default, because either default is wrong for somebody: `true` closes a
 * multi-PR ticket on its FIRST PR (ctoteachings/monorepo#955 needed four), and `false` silently leaves every
 * single-PR ticket open forever. `url` is tracker-agnostic — a GitHub, Linear or Jira issue — and is only
 * checked to be an absolute `https://` URL; webpieces renders the line and never needs to understand it.
 *
 *   closesIssue: true  → `Fixes <url>`   (a closing keyword: GitHub and Linear close it on merge)
 *   closesIssue: false → `Part of <url>` (no closing keyword: links the ticket, leaves it open)
 */
export class AddressedIssue {
    url: string;
    closesIssue: boolean;

    constructor(url: string, closesIssue: boolean) {
        this.url = url;
        this.closesIssue = closesIssue;
    }
}

// The AI-authored PR summary (title, risk, summary). Normally the AI writes summary.json between
// `wp-start-upsert-pr` (which prints the schema) and `wp-finish-upsert-pr` (which reads it), while reviewer
// subagents write review-round<N>-<id>.json. The human-only `wp-human-post-pr` escape hatch also requires and reads
// this same summary shape, but deliberately skips reviewer verdicts. Data-only (per CLAUDE.md).
export class PrSummary {
    agent: string;
    model: string;
    title: string; // human PR title describing the change; used as the `gh pr` title (empty → caller falls back)
    riskScore: number; // 0–100, drives the risk bar
    riskLevel: string; // 'green' | 'yellow' | 'red'
    riskEmoji: string; // '🟢' | '🟡' | '🔴' — derived from riskLevel when omitted
    summary: string; // rendered in the dashboard Summary section
    violations: string[]; // pattern/architecture violations; length = the Pattern Violations count
    risks: string[];
    filesToReview: string[];
    // The tickets this PR addresses, rendered by the gate as `Fixes <url>` / `Part of <url>` lines in the PR
    // body (= the squash commit). REQUIRED in summary.json; [] states "no tracked issue". See AddressedIssue.
    addressesIssues: AddressedIssue[];
    results: ChecklistResult[]; // resolved per-checklist verdicts (from review-round<N>-<id>.json); [] when none
    mainAgentInstructions: string; // non-empty only for the opt-in single-round experiment

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        agent: string,
        model: string,
        title: string,
        riskScore: number,
        riskLevel: string,
        riskEmoji: string,
        summary: string,
        violations: string[],
        risks: string[],
        filesToReview: string[],
        addressesIssues: AddressedIssue[],
        results: ChecklistResult[] = [],
        mainAgentInstructions = '',
    ) {
        this.agent = agent;
        this.model = model;
        this.title = title;
        this.riskScore = riskScore;
        this.riskLevel = riskLevel;
        this.riskEmoji = riskEmoji;
        this.summary = summary;
        this.violations = violations;
        this.risks = risks;
        this.filesToReview = filesToReview;
        this.addressesIssues = addressesIssues;
        this.results = results;
        this.mainAgentInstructions = mainAgentInstructions;
    }
}

// A checklist's resolved outcome, shared by summary.json enforcement and the dashboard so both agree.
// PASS, WARN, ORANGE_FIXED and OVERRIDDEN all ship; ORANGE, FAIL, MISSING and BAD_FORMAT all refuse the PR.
export const CK_PASS = 'pass'; // latest verdict status:'green'
export const CK_WARN = 'warn'; // latest verdict status:'yellow' → 🟡 passes WITH concerns
export const CK_ORANGE_FIXED = 'orange-fixed'; // status:'orange' + a recorded author fix → 🟠 ships, NOT re-reviewed
export const CK_ORANGE = 'orange'; // status:'orange' + no recorded fix → refuse until one is recorded
export const CK_OVERRIDDEN = 'overridden'; // status:'red' + a human's override-<id>.json → 🟠
export const CK_FAIL = 'fail'; // latest verdict status:'red' + no override → refuse
export const CK_MISSING = 'missing'; // no verdict submitted → refuse
export const CK_BAD_FORMAT = 'bad-format'; // written, but its verdict is unreadable (e.g. legacy `success`)

export class ChecklistVerdict {
    id: string;
    status: string; // one of CK_PASS | CK_WARN | CK_ORANGE_FIXED | CK_ORANGE | CK_OVERRIDDEN | CK_FAIL | CK_MISSING | CK_BAD_FORMAT
    detail: string; // reviewer output / override justification / format complaint (dashboard + errors)

    constructor(id: string, status: string, detail: string) {
        this.id = id;
        this.status = status;
        this.detail = detail;
    }
}

// The PR's diff context, written by wp-start-upsert-pr into `.webpieces/pr-review/<featureSlug>/pr-context.json`
// so a reviewer subagent knows the exact 3-point base the gate used and the full changed-file set — then
// reads any file's actual diff with `git diff <base> HEAD -- <file>`. This is what lets a checklist match
// coarsely by path (in the config) while the subagent makes the fine, content-level judgment. Data-only.
export class PrContext {
    base: string; // the 3-point merge-base sha the gate diffs against
    /**
     * The real HEAD sha. This was once the literal string 'HEAD', which is not a fact — it cannot be
     * compared later to detect that the tree moved under a review, and it reads as a range that was never
     * actually diffed. Its only reader (reviewContextFor) takes `base`, so recording the sha is free.
     */
    head: string;
    changedFiles: string[]; // every file changed in the range (NOT tsOnly — includes .sql/.gql/Dockerfile/…)
    dirty: boolean; // true ⇒ changedFiles includes uncommitted + untracked work
    dirtyFiles: string[]; // exactly which paths are uncommitted/untracked — why `dirty` is true
    diffCommand: string; // the command that reproduces the WHOLE diff (see DiffBasis; correct when dirty)
    diffDir: string; // dir holding the materialized per-file diffs + ALL.diff; '' when not materialized
    generatedAt: string; // ISO timestamp, so a stale context is detectable rather than silently trusted
    /**
     * Main's head as this clone last saw it — the THIRD hash point, matching the trio the 3-point merge
     * records in `merge-info/<branch>/updatemain-hashes.json`. `base`/`head` above are points A and B
     * under the review side's older names.
     *
     * The review side used to record only A and B, so nothing could answer "did main move while this was
     * under review?" — the question you most want answered when a review looks stale. '' when origin/main
     * is unresolvable. Purely informational; nothing gates on it.
     */
    hashMainHead: string;

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        base: string,
        head: string,
        changedFiles: string[],
        dirty = false,
        dirtyFiles: string[] = [],
        diffCommand = '',
        diffDir = '',
        generatedAt = '',
        hashMainHead = '',
    ) {
        this.hashMainHead = hashMainHead;
        this.base = base;
        this.head = head;
        this.changedFiles = changedFiles;
        this.dirty = dirty;
        this.dirtyFiles = dirtyFiles;
        this.diffCommand = diffCommand;
        this.diffDir = diffDir;
        this.generatedAt = generatedAt;
    }
}
