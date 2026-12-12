import {
    ChecklistInstructionsService,
    RequiredChecklist,
    ReviewContractSelection,
    ReviewJsonService,
} from '@webpieces/rules-config';
import { InformAiError } from '@webpieces/tooling-common';
import { injectable, bindingScopeValues } from 'inversify';
import { ChecklistScan } from './checklist-scanner';
import { STANDING_REJECTED, STANDING_STALE, VerdictStanding } from './verdict-provenance';

/**
 * The gate `wp-finish-upsert-pr` runs before it parses summary.json: REFUSE the PR while any applicable
 * checklist is not clear, and say — per checklist — which of three different things went wrong.
 *
 * It is its own class, not a private method on the command, for two reasons. It produces the text an AI acts
 * on, so it is the piece most worth asserting on directly; and the command it came out of is already the
 * largest file in this package, against a hard `@webpieces/max-file-lines` limit. It never moves or deletes
 * a verdict: every round's verdict is its own file and stays on disk (issue #1053).
 *
 * THE BUG THIS EXISTS TO FIX. The message used to be one bucket and one imperative — "You MUST run these N
 * reviewer subagent(s)" — for three unrelated states. Handed to an agent, the literal, obedient response for
 * a checklist that had ALREADY REFUSED was to spawn the reviewer again; it re-read the same unchanged code,
 * refused again, and the loop cost a full subagent run per pass while the reviewer's actual finding was
 * never printed at all. Three states, three actions, in this order:
 *
 *   1. UNREADABLE (`scan.formatErrors`) -> fix four characters of JSON. Not a reviewer problem.
 *   2. ORANGE (CK_ORANGE)               -> the final round's must-fix: fix it, record the fix. Never a reviewer.
 *   3. REFUSED (CK_FAIL)                -> fix the finding (or get a HUMAN override). Not a missing step.
 *   4. NEVER RAN (the rest)             -> spawn the subagent. The ONLY case where that is the right move.
 *
 * `@injectable(bindingScopeValues.Singleton)` so it is injected by type and drawn in the DI design.
 */
@injectable(bindingScopeValues.Singleton)
export class ReviewerVerdictGate {
    constructor(
        private readonly reviewJsonService: ReviewJsonService,
        private readonly instructions: ChecklistInstructionsService,
    ) {}

    /**
     * Refuse the PR while ANY applicable checklist still owes a passing verdict — naming exactly what each
     * one needs. No-op for a repo with no applicable checklists.
     */
    assertEveryReviewerRan(scan: ChecklistScan): void {
        if (scan.outstanding.length === 0) return;
        // The split is computed from the verdicts the SCAN already loaded, never from a second read of disk:
        // a re-read here could disagree with the set that produced `outstanding`, and a checklist that is
        // "outstanding" per one read and "clear" per another belongs to neither section of the message.
        const refused = this.reviewJsonService.refusedChecklists(scan.outstanding, scan.results);
        const oranges = this.reviewJsonService.orangeChecklists(scan.outstanding, scan.results);
        const selectedIndependent = oranges.filter((entry): boolean => {
            const result = scan.results.find((value): boolean => value.id === entry.id);
            return (
                result !== undefined &&
                new ReviewContractSelection().policy(scan.summaryPath, entry.id, result.round)
                    .repairAcceptance === 'independent'
            );
        });
        if (selectedIndependent.length > 0)
            throw new InformAiError(this.orangeSection(scan, selectedIndependent));
        const answered = new Set(
            [...refused, ...oranges].map((r: RequiredChecklist): string => r.id),
        );
        const existing = new Set([
            ...scan.results.map((r): string => r.id),
            ...scan.standings.map((s): string => s.checklistId),
        ]);
        const neverRan = scan.outstanding.filter(
            (r: RequiredChecklist): boolean => !answered.has(r.id) && !existing.has(r.id),
        );
        const rejected = scan.outstanding.filter(
            (r): boolean => !answered.has(r.id) && existing.has(r.id),
        );
        const refusals = refused.map((req: RequiredChecklist): string =>
            this.reviewJsonService.refusalError(
                req,
                this.reviewJsonService.resolveVerdict(req, scan.results),
                scan.summaryPath,
            ),
        );
        throw new InformAiError(
            this.headline(scan, refused, oranges, neverRan) +
                (rejected.length === 0
                    ? ''
                    : `  • ${rejected.length} existing review(s) REJECTED: ${this.instructions.names(rejected)}\n\n`) +
                this.unreadableSection(scan) +
                this.orangeSection(scan, oranges) +
                this.refusedSection(refusals) +
                this.discountedSection(scan, rejected) +
                this.neverRanSection(scan, neverRan) +
                this.footer(refused.length > 0, oranges.length > 0),
        );
    }

    /**
     * Say plainly how many REFUSED and how many never ran.
     *
     * The old headline said all of them "have no passing verdict yet", which is technically true of a refusal
     * and reads as though nobody had looked. It is the sentence that framed a decision as an omission.
     */
    // eslint-disable-next-line @typescript-eslint/max-params
    private headline(
        scan: ChecklistScan,
        refused: readonly RequiredChecklist[],
        oranges: readonly RequiredChecklist[],
        neverRan: readonly RequiredChecklist[],
    ): string {
        const lines = [
            `⛔ NO PR — ${scan.outstanding.length} of ${scan.applicable.length} review checklist(s) that apply to this branch are not clear:`,
        ];
        if (oranges.length > 0) {
            lines.push(
                `  • ${oranges.length} ORANGE — a final-round must-fix with no recorded fix yet: ${this.instructions.names(oranges)}`,
            );
        }
        if (refused.length > 0) {
            lines.push(
                `  • ${refused.length} REFUSED — a reviewer ran, judged this change, and said no: ${this.instructions.names(refused)}`,
            );
        }
        if (neverRan.length > 0) {
            lines.push(
                `  • ${neverRan.length} never ran — no verdict has been written yet: ${this.instructions.names(neverRan)}`,
            );
        }
        return lines.join('\n') + this.skippedNote(scan) + '\n\n';
    }

    /**
     * The optional checklists nobody ran, stated OUT LOUD on the refusal.
     *
     * They are not why the PR is being refused and this block says so — but a message that lists only what
     * blocked reads as "everything else was reviewed", and here that is false: those reviews were declined,
     * not passed. The one moment a human is looking at the review state is the moment to be honest about
     * which reviews did not happen, and it is also the prompt an AI needs to offer them again if the human
     * has changed their mind now that something else came back red.
     */
    private skippedNote(scan: ChecklistScan): string {
        if (scan.optionalNotRun.length === 0) return '';
        return (
            `\n  (Not blocking: ${scan.optionalNotRun.length} OPTIONAL checklist(s) were not run — ` +
            `${this.instructions.names(scan.optionalNotRun)}. They do not have to run; re-run\n` +
            '   pnpm wp-review-upsert-pr <tracker> <number> if you now want to offer them.)'
        );
    }

    // Unreadable verdict files come FIRST. A reviewer that wrote its verdict in the removed `success` format
    // is otherwise indistinguishable from one that never ran, and the AI would go re-run a subagent instead
    // of correcting four characters of JSON.
    private unreadableSection(scan: ChecklistScan): string {
        if (scan.formatErrors.length === 0) return '';
        return (
            `${scan.formatErrors.length} existing review(s) rejected — invalid verdict or supporting contract artifact:\n\n` +
            scan.formatErrors.map((e: string): string => `  • ${e}`).join('\n') +
            '\n\n'
        );
    }

    /**
     * The ORANGES (issue #1053) — above the refusals and everything that says to spawn, because the one move
     * an orange must never get is a reviewer: the round cap is spent. Fixed code plus a recorded fix is the
     * only way past it, and after that finish proceeds and stamps the orange with its resolution.
     */
    private orangeSection(scan: ChecklistScan, oranges: readonly RequiredChecklist[]): string {
        if (oranges.length === 0) return '';
        const independent = oranges.filter((entry): boolean => {
            const result = scan.results.find((value): boolean => value.id === entry.id);
            return (
                result !== undefined &&
                new ReviewContractSelection().policy(scan.summaryPath, entry.id, result.round)
                    .repairAcceptance === 'independent'
            );
        });
        if (independent.length > 0)
            return (
                `INCOMPLETE independent visual acceptance: ${independent.map((entry): string => entry.id).join(', ')}. ` +
                'The frozen maxReviewerRounds budget is exhausted. Author repairs are not independent validation and cannot close this comparison. Preserve original evidence; no extra round is authorized.\n'
            );
        const findings = oranges.map(
            (req: RequiredChecklist): string =>
                `  • ${this.reviewJsonService.orangeError(req, this.reviewJsonService.resolveVerdict(req, scan.results))}`,
        );
        return (
            '🟠 ORANGE — the FINAL review round found these, and nobody will review them again. Do NOT spawn a\n' +
            '   reviewer: fix each finding, commit, and record the fixes with pnpm wp-write-review-fixes.\n\n' +
            findings.join('\n') +
            '\n'
        );
    }

    /**
     * The refusals — above anything that says to spawn a subagent, because a spawn instruction is the
     * one line an agent acts on first, and acting on it here IS the loop.
     */
    private refusedSection(refusals: readonly string[]): string {
        if (refusals.length === 0) return '';
        return (
            '⛔ REFUSED — these reviewers ALREADY ANSWERED. Re-spawning one against unchanged code only buys\n' +
            '   the same answer: fix what it found (or get a HUMAN to authorize an override), THEN review again.\n\n' +
            refusals.map((r: string): string => `  • ${r}`).join('\n\n') +
            '\n\n'
        );
    }

    /**
     * Verdict files that EXIST but do not count (issue #863), each with why — printed before the spawn
     * list so the reader does not mistake them for reviewers that never ran, and so a hand-written verdict
     * is named as what it is. REJECTED: no `wp-write-review` provenance, or edited after submission — a
     * coordinator writing a reviewer's verdict lands here, and that is the forgery this gate exists to
     * refuse. STALE: the checklist's in-scope files changed since it was submitted.
     */
    private discountedSection(scan: ChecklistScan, neverRan: readonly RequiredChecklist[]): string {
        const owed = new Set(neverRan.map((r: RequiredChecklist): string => r.id));
        const discounted = scan.standings.filter(
            (s: VerdictStanding): boolean =>
                owed.has(s.checklistId) &&
                (s.standing === STANDING_REJECTED || s.standing === STANDING_STALE),
        );
        if (discounted.length === 0) return '';
        return (
            '🚫 NOT COUNTED — these verdict files exist, but they are not a current review:\n\n' +
            discounted
                .map(
                    (s: VerdictStanding): string =>
                        `  • ${s.checklistId} — ${s.standing.toUpperCase()}: ${s.reason}`,
                )
                .join('\n') +
            '\n   A reviewer SUBAGENT must submit a fresh verdict with pnpm wp-write-review. Do NOT write or copy the\n' +
            '   file yourself: the bin refuses the coordinating agent, and this gate rejects a verdict it did not write.\n\n'
        );
    }

    /**
     * The reviewers that genuinely never ran — LAST, and listing ONLY these. When there are none this block
     * is absent entirely, which is the whole point: the "You MUST run these N reviewer subagent(s)"
     * imperative must not appear at all on a run whose only problem is a refusal.
     */
    private neverRanSection(scan: ChecklistScan, neverRan: readonly RequiredChecklist[]): string {
        if (neverRan.length === 0) return '';
        return (
            '❓ NO VERDICT YET — nothing that counts has been submitted for these, so they must actually be run:\n\n' +
            `${this.instructions.render(neverRan, scan.summaryPath, scan.context)}\n\n`
        );
    }

    // Re-running stage 2 is normally optional. It stops being optional after a refusal, because the only way
    // past one is to CHANGE the code — which is exactly the condition that makes the extracted diff and every
    // reviewer briefing stale.
    private footer(anyRefused: boolean, anyOrange: boolean): string {
        if (anyOrange && !anyRefused) {
            return (
                'Fix every orange finding, commit, record the fixes with pnpm wp-write-review-fixes, then re-run:\n' +
                'pnpm wp-finish-upsert-pr <tracker> <number>. No further review round runs.'
            );
        }
        if (anyRefused) {
            return (
                'Fix every finding, commit the remediation, record it with pnpm wp-write-review-fixes, then re-run:\n' +
                'pnpm wp-review-upsert-pr <tracker> <number>. The repository round budget decides whether a focused re-review remains.'
            );
        }
        return (
            'Then re-run: pnpm wp-finish-upsert-pr <tracker> <number>\n' +
            "(Each reviewer's generated instructions file is already written — re-running pnpm wp-review-upsert-pr <tracker> <number>\n" +
            ' is only needed if the code changed since it ran.)'
        );
    }
}
