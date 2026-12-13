import { injectable, bindingScopeValues } from 'inversify';
import { PR_STAGE } from './review-stage';
import { formatFileList } from './checklist-config';
import { ChecklistReviewContext, RequiredChecklist, ReviewJsonService } from './review-json';

/**
 * Renders the ONE block that tells the coding agent which reviewer subagents it must run and exactly what
 * to tell them. There is a single renderer because three callers need the identical text and any drift
 * between them is a correctness bug, not a cosmetic one:
 *
 *   - `wp-review-upsert-pr`            — the AI asks "what review do I owe on this diff?"
 *   - `wp-finish-upsert-pr`     — fails fast, listing ONLY the reviewers that still have not run
 *   - `ReviewJsonService`       — the same list appended to a summary.json validation failure
 *
 * Callers pass ONLY the checklists still needing a verdict. A checklist already reviewed on this branch is
 * never re-listed — re-instructing it invites a redundant second run, and (worse) reads as though the
 * earlier verdict did not count.
 *
 * `@injectable(bindingScopeValues.Singleton)` so it is injected by type and drawn in the DI design.
 */
@injectable(bindingScopeValues.Singleton)
export class ChecklistInstructionsService {
    // Injected so the verdict path comes from the ONE place that knows it. This class used to hand-roll
    // dirname with a regex and a hardcoded '/', a second implementation of ReviewJsonService's
    // checklistResultPath that agreed on POSIX and disagreed on Windows — the same duplicate-logic trap as
    // the two different matched-file truncation caps.
    constructor(private readonly reviewJsonService: ReviewJsonService) {}

    /**
     * The full instruction block, or '' when nothing is pending (so a caller can concatenate it blindly).
     * `summaryPath` is the branch's summary.json — each verdict file sits beside it as review-round<N>-<id>.json.
     */
    render(
        pending: readonly RequiredChecklist[],
        summaryPath: string,
        context: ChecklistReviewContext,
    ): string {
        if (pending.length === 0) return '';
        if (pending[0].reviewer.maxAgents === 0) return this.spawnRule(pending).join('\n');
        const lines: string[] = [...this.spawnRule(pending), ''];
        for (const req of pending) lines.push(...this.oneReviewer(req, summaryPath));
        lines.push('', ...this.verdictFormat());
        lines.push('', ...this.diffLines(context));
        return lines.join('\n');
    }

    /**
     * HOW MANY subagents, of WHICH type: at most `reviewerAgents` of them, with the owed checklists grouped
     * across them as the AI judges best. Every subagent is the repo's ONE reviewer agent type, and every
     * checklist still gets its own verdict file no matter how they were grouped.
     */
    spawnRule(pending: readonly RequiredChecklist[]): string[] {
        if (pending.some((entry): boolean => entry.reviewerPool === 'ux')) {
            const engineering = pending.filter((entry): boolean => entry.reviewerPool !== 'ux');
        const ux = pending.filter((entry): boolean => entry.reviewerPool === 'ux');
            const requiredCount = (entries: readonly RequiredChecklist[]): number => {
                const required = entries.filter((entry): boolean => entry.required);
                return (
                    required.filter(
            (entry): boolean => entry.reviewerAssignment === 'dedicated')
                        .length +
                    (required.some((entry): boolean => entry.reviewerAssignment !== 'dedicated')
                        ? 1
                        : 0)
                );
            };
        return [
                `Required actual reviewer contexts: engineering ${requiredCount(engineering)} / cap ${engineering[0]?.reviewer.maxAgents ?? 0}; UX ${requiredCount(ux)} / cap ${ux[0].reviewer.maxAgents}; total ${requiredCount(engineering) + requiredCount(ux)}.`,
                `These are separate pools. ${pending.length} checklist verdict(s) are not ${pending.length} required contexts.`,
                ...(engineering.length ? this.spawnRule(engineering) : []),
                `UX: use separate dedicated actual contexts for ${ux.map((entry): string => entry.id).join(', ')}. Each differs from author and engineering.`,
                'Each reviewer submits its own verdict with wp-write-review. Never author a reviewer verdict or add optional reviewers.',
            ];
        }
        const reviewer = pending[0].reviewer;
        if (reviewer.maxAgents === 0) {
            return [
                'Reviewer-agent reviews are disabled for this project (commands.pr-gate.reviewerAgents = 0).',
                'Do not spawn reviewer subagents and do not submit checklist verdicts.',
            ];
        }
        const own = [
            "You may NOT review your own work, and you may NOT submit a reviewer's verdict on its behalf — wp-write-review refuses the coordinating agent.",
        ];
        const cap = Math.min(reviewer.maxAgents, pending.length);
        const dedicated = pending.filter(
            (entry): boolean => entry.reviewerAssignment === 'dedicated',
        );
        return [
            `You MUST run these ${pending.length} checklist review(s) using AT MOST ${cap} \`${reviewer.agentName}\` subagent(s)`,
            `(commands.pr-gate.reviewerAgents = ${reviewer.maxAgents}). ${dedicated.length > 0 ? `DEDICATED separate contexts: ${dedicated.map((entry): string => entry.id).join(', ')}. Group only remaining checklists; dedicated reviewers also differ from implementation authors.` : this.groupingHint(pending.length, cap)}`,
            'Give each subagent every checklist it covers (doc, in-scope files); it submits ONE verdict per checklist',
            'it covers through pnpm wp-write-review, and never one for a checklist it was not given.',
            ...own,
        ];
    }

    /**
     * The grouping sentence, with an example that fits THIS round's numbers — a cap of 1 has no choice to
     * make, and saying "group them as you judge best" there would invite a second subagent.
     */
    groupingHint(count: number, cap: number, dedicatedIds: readonly string[] = []): string {
        if (dedicatedIds.length > 0)
            return `Use separate DEDICATED contexts for ${dedicatedIds.join(', ')}; group only other checklists. Dedicated identities must differ from implementation authors and other checklist groups.`;
        if (cap <= 1) return 'Use ONE subagent for all of them.';
        const per = Math.ceil(count / cap);
        return `Group the checklists across them as you judge best — e.g. one subagent for all of them, or ${cap} with about ${per} each.`;
    }

    // Just the checklist IDS, for a caller that wants a one-line summary rather than the whole block.
    names(pending: readonly RequiredChecklist[]): string {
        return pending.map((r: RequiredChecklist): string => r.id).join(', ');
    }

    // What the subagent reviewing ONE checklist must be given: its doc, why it is running + over what, and
    // the file it must write.
    private oneReviewer(req: RequiredChecklist, summaryPath: string): string[] {
        const lines = [`  • checklist ${req.id}`];
        // The doc is REPO-relative by the time it reaches here (see ChecklistDefinition.doc), so a subagent
        // handed this string can actually open it. Printing the raw config value would not resolve.
        if (req.doc.trim() !== '') lines.push(`      doc to read:  ${req.doc}`);
        for (const scopeLine of this.scope(req)) lines.push(`      ${scopeLine}`);
        lines.push(`      submits via:  ${this.reviewJsonService.submitCommand(req.id, PR_STAGE)}`);
        lines.push(
            `      which writes: ${this.reviewJsonService.checklistResultPathTemplate(summaryPath, req.id)}  (N = the round stage ② briefed)`,
        );
        return lines;
    }

    /**
     * WHY this reviewer is running, and over what. NOT every checklist is pattern-matched: one with no
     * `patterns` runs on EVERY PR, and calling its file list "matched" implies the list is a narrow,
     * pre-filtered slice of the diff when it is in fact the whole thing. When patterns DID fire, they are
     * named — the reviewer cannot otherwise tell a precise migrations-only glob from a blanket match-all one.
     */
    private scope(req: RequiredChecklist): string[] {
        if (req.matchedPatterns.length === 0) {
            return [
                `in scope:     ALWAYS RUNS — this checklist has no patterns, so the WHOLE diff is in scope`,
                `              all ${req.matchedFiles.length} changed file(s): ${formatFileList(req.matchedFiles)}`,
            ];
        }
        const globs = req.matchedPatterns.map((p: string): string => `"${p}"`).join(', ');
        return [
            `in scope:     ${req.matchedFiles.length} file(s) matched ${globs}`,
            `              ${formatFileList(req.matchedFiles)}`,
        ];
    }

    // ONE shared format block for every reviewer, rather than repeating the schema under each name — and
    // the schema itself comes from ReviewJsonService, the single renderer, so a change to the verdict shape
    // cannot leave a stale copy in print. (It did once: `success` outlived its own removal in every
    // hand-written agent .md.)
    private verdictFormat(): string[] {
        return [
            'TELL EACH subagent to submit each of its verdicts with EXACTLY this format (there is NO "success" field —',
            'it was removed; "status" is a color so a reviewer can pass a change AND still raise a concern):',
            ...this.reviewJsonService
                .renderVerdictSchema('<the checklist id>', PR_STAGE, '  ')
                .split('\n'),
        ];
    }

    // The diff every reviewer judges. Stated once, here, because path matching is deliberately coarse and a
    // reviewer that only sees filenames cannot make the content-level call the checklist is asking for.
    private diffLines(context: ChecklistReviewContext): string[] {
        // NEVER omit these lines quietly. A reviewer given filenames but no way to read the change cannot make
        // the content-level judgment the checklist asks for, and a silently shorter instruction block is
        // indistinguishable from a complete one — so an unresolvable base is stated as the problem it is.
        if (context.baseSha.trim() === '') {
            return [
                '⚠️  No diff base resolved for this branch, so the exact `git diff` command could not be given.',
                '    Tell each reviewer to diff against main itself (`git diff $(git merge-base origin/main HEAD) HEAD -- <file>`)',
                '    and note that path matching is COARSE — judge the real change, not the path.',
            ];
        }
        const lines = [
            'Also give EACH one the real diff — path matching is COARSE, so judge the change, not the path:',
        ];
        // The MATERIALIZED diff when it exists: it cannot go empty the way a hand-assembled range can. The
        // MANIFEST leads, and ALL.diff follows it, for the same reason the per-reviewer instructions were
        // reordered: whichever one is printed first and framed as "everything" is the only one that gets
        // opened — measured 4/4 — and ALL.diff is the one that can be silently incomplete.
        if (context.diffDir.trim() !== '') {
            lines.push(`  path map, AUTHORITATIVE:        ${context.diffDir}/manifest.json`);
            lines.push(
                '                                  per file: status, bytes, absolute source + diff paths,',
            );
            lines.push('                                  plus what was truncated or excluded');
            lines.push(`  per-file diffs:                 ${context.diffDir}/files/`);
            lines.push(`  combined view (may be capped):  ${context.diffDir}/ALL.diff`);
        }
        // NEVER hand-assemble `<baseSha> HEAD` here. On a dirty tree the changed-file set is base→working
        // tree, so that range is empty and the reviewer is handed a command that shows it nothing — the
        // failure this whole class of field exists to prevent. The command is derived from the same basis
        // the file set was; when it is absent (an older pr-gate wrote the context), say so instead.
        if (context.fileDiffCommand.trim() !== '') {
            lines.push(`  reproduce one file:             ${context.fileDiffCommand}`);
        } else {
            lines.push(
                `  ⚠️  no reproduce command recorded — derive it yourself from base ${context.baseSha},`,
            );
            lines.push(
                '      and check `git status` first: uncommitted work needs `git diff <base>` with NO head.',
            );
        }
        if (context.dirty) {
            lines.push(
                '  ⚠️  this diff INCLUDES uncommitted + untracked work, so it is not what a commit-to-commit',
            );
            lines.push(
                '      range would show. Judge it anyway — it is what the checklist matched against.',
            );
        }
        if (context.prContextPath.trim() !== '') {
            lines.push(`  full changed-file set + base/head sha:  ${context.prContextPath}`);
        }
        return lines;
    }
}
