import * as fs from 'fs';
import * as path from 'path';
import { prDirFor, summaryJsonPath, RequiredChecklist, PrGateConfig, ReviewJsonService, SubagentProvenanceService, PROVENANCE_OK, PROVENANCE_MISSING, PROVENANCE_SKIPPED, ProvenanceResult, ReviewerEvidence, ReviewerContext, ExpectedReviewer, ReviewProvenanceService, ProvenanceWriteRequest, ReviewerTranscript, ReviewerPaths, OfferedContext, ReviewerInstructionsService } from '@webpieces/rules-config';
import { InformAiError, claudeConfigDir, CLAUDE_CONFIG_DIR_ENV, GitProcessApi } from '@webpieces/tooling-common';
import { injectable, bindingScopeValues } from 'inversify';
import { AiBranchName } from './git-readAiBranchName';
import { VerdictProvenanceService } from './verdict-provenance';
import { ReviewContextIdentity } from '@webpieces/repo-workflow-core';

/**
 * The provenance outcome: whether each reviewer was VERIFIED to have run (the integrity check, which
 * blocks) plus what each one actually read (the quality signal, which is published). Data-only.
 */
export class ProvenanceReport {
    verified: boolean;
    evidence: ReviewerEvidence[];

    constructor(verified: boolean, evidence: ReviewerEvidence[]) {
        this.verified = verified;
        this.evidence = evidence;
    }
}

/**
 * Proves each checklist verdict came from an independently-run reviewer subagent, and records what
 * each one read.
 *
 * Split out of FinishUpsertPrCommand when that file crossed the 700-line cap, and it is the right seam
 * twice over: this is a self-contained integrity check with its own spec
 * (`finish-provenance-record.spec.ts`), and that spec previously had to reach through
 * `command as unknown as { enforceProvenance(...) }` to get at it. Now `enforce` is simply public.
 *
 * `@injectable(bindingScopeValues.Singleton)` so it is drawn in the DI design and injected by type.
 */
@injectable(bindingScopeValues.Singleton)
export class ProvenanceEnforcer {
    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        private readonly aiBranchName: AiBranchName,
        private readonly provenance: SubagentProvenanceService,
        private readonly provenanceRecord: ReviewProvenanceService,
        private readonly reviewerInstructions: ReviewerInstructionsService,
        private readonly reviewJsonService: ReviewJsonService,
        private readonly verdictProvenance: VerdictProvenanceService,
        private readonly git: GitProcessApi,
    ) {}

    /**
     * Archive this round's provenance.json alongside the archived summary.json, so an archived review keeps
     * the transcript links belonging to the round that produced it — a record overwritten by the NEXT
     * round audits nothing.
     *
     * Here rather than in the command because this class owns the record; the command only knows WHEN to
     * archive, not what the record is.
     */
    archiveRecord(prDir: string): void {
        this.provenanceRecord.archive(prDir);
    }

    // HEAD sha for the audit record. Failure-tolerant ('' rather than a throw): a missing sha degrades
    // the audit trail, and refusing a PR over it would be the wrong trade — see writeProvenanceRecord.
    private async gitOut(args: string[]): Promise<string> {
        const result = await this.git.run(args);
        return result.ok ? result.stdout.trim() : '';
    }

    // Enforce that EACH matched checklist was reviewed by a real reviewer SUBAGENT — the coding agent may
    // not self-certify. Not by one of a particular NAME: see SubagentProvenanceService.isReviewerRun. One run may cover several checklists, because `reviewerAgents` is a
    // required CAP and grouping under it is what the repo configured. A verified set passes silently; any
    // missing reviewer throws so the PR does not open.
    //
    // No Claude session id (Codex, a plain terminal) is NOT a pass on integrity any more (issue #863): by
    // the time this runs the checklist scan has already REJECTED every verdict that `wp-write-review` did
    // not write for a reviewer subagent. What is skipped is only the transcript evidence, and the audit
    // record is filled from the bin's provenance instead — so a Codex reviewer's identity is recorded too.
    // eslint-disable-next-line @typescript-eslint/max-params
    async enforce(required: readonly RequiredChecklist[], branch: string, repoRoot: string, config: PrGateConfig): Promise<ProvenanceReport> {
        const report = new ProvenanceReport(true, []); // no reviewers to verify ⇒ vacuously verified
        // Defense in depth: the scanner normally hands finish an empty set under this project policy, but
        // provenance must never resurrect a reviewer requirement if a caller still passes matched checklists.
        const enforced = config.reviewer.maxAgents === 0 ? [] : required;
        const expected = enforced
            .filter((r: RequiredChecklist): boolean => r.reviewer.agentName.trim() !== '')
            .map((r: RequiredChecklist): ExpectedReviewer => new ExpectedReviewer(r.id, r.reviewer.agentName.trim()));
        const context = await this.contextFor(repoRoot, enforced, branch);
        // verifyReviewers short-circuits to OK on an empty set, so this runs unconditionally: a repo with no
        // checklists still gets a provenance record naming the session and the main agent's own transcript.
        const result = this.provenance.verifyReviewers(expected, context);
        report.verified = result.status === PROVENANCE_OK;
        if (result.status === PROVENANCE_SKIPPED) process.stderr.write(`⚠️  ${result.detail}\n`);
        const skipped = result.status === PROVENANCE_SKIPPED;
        report.evidence = skipped
            ? await this.binEvidence(repoRoot, expected)
            : this.provenance.evidenceFor(context, expected, result.agentIds);
        const anchor = summaryJsonPath(repoRoot, await this.aiBranchName.getFeatureName());
        for (const evidence of report.evidence) {
            const record = this.verdictProvenance.read(anchor, evidence.checklistId, this.reviewJsonService.latestVerdictRound(anchor, evidence.checklistId));
            if (record !== null && record.agentId !== '' && record.sessionId !== '')
                evidence.contextIdentity = new ReviewContextIdentity(record.harness, record.sessionId, record.agentId).key();
        }
        // Bin evidence says WHO submitted, not what they read, so it cannot be judged blind.
        const blind = skipped ? [] : this.blindReviewers(report.evidence, config);
        // BEFORE the throw below, deliberately. A refused round is the one most worth auditing, and a record
        // that only ever appeared on success could not answer what the reviewers did the time it was refused.
        await this.writeProvenanceRecord(repoRoot, enforced, result, report.evidence);
        this.refuse(result, blind, context);
        return report;
    }

    /**
     * Evidence from `review-round<N>-<id>.provenance.json` when there are no Claude transcripts to read: the harness,
     * session and agent `wp-write-review` recorded. Read-counters stay at zero — the bin cannot know them.
     */
    private async binEvidence(repoRoot: string, expected: readonly ExpectedReviewer[]): Promise<ReviewerEvidence[]> {
        const summaryPath = summaryJsonPath(repoRoot, await this.aiBranchName.getFeatureName());
        const out: ReviewerEvidence[] = [];
        for (const want of expected) {
            const record = this.verdictProvenance.read(summaryPath, want.checklistId, this.reviewJsonService.latestVerdictRound(summaryPath, want.checklistId));
            if (record === null) continue;
            out.push(new ReviewerEvidence(
                want.checklistId, record.agentType === '' ? want.agentType : record.agentType, record.agentId));
        }
        return out;
    }

    /**
     * Refuse — with an instruction that matches WHICH failure this is.
     *
     * The count is the number of CHECKLISTS at fault, not the number of message paragraphs. It used to be
     * `errors.length`, which printed "1 checklist(s) require …" above a list of seven names.
     *
     * The split matters more than the count. A checklist with no verdict file needs a reviewer spawned. A
     * checklist WITH one needs the opposite: the reviewer already ran, the verdict is on disk, and only the
     * attribution failed — so telling an agent to "spawn each as its OWN subagent" makes it overwrite seven
     * verdicts with runs that are stamped identically and refused identically. That is a loop that destroys
     * evidence on every iteration, and it is what the previous single message guaranteed.
     *
     * The BLOCK decision is the STATUS, not the length of `missing`. Those agree today — but a
     * `PROVENANCE_MISSING` that arrived carrying no names would otherwise be a silent pass: reported
     * unverified and refused by nothing. Refusing on the status makes the unverified verdict block whatever
     * else is true, and `detail` carries the wording when there are no names to word it from.
     */
    private refuse(result: ProvenanceResult, blind: readonly string[], context: ReviewerContext): void {
        const missing = result.missing;
        const neverRan = missing.filter((t: string): boolean => !fs.existsSync(context.verdictPaths[t] ?? ''));
        const unattributed = missing.filter((t: string): boolean => fs.existsSync(context.verdictPaths[t] ?? ''));
        const paragraphs: string[] = [];
        if (result.status === PROVENANCE_MISSING && missing.length === 0) paragraphs.push(result.detail);
        if (neverRan.length > 0) {
            paragraphs.push(
                'no reviewer subagent ran on this branch for these checklists (spawn the reviewer agent that ' +
                `pnpm wp-review-upsert-pr names — do not self-certify): ${neverRan.join(', ')}`);
        }
        if (unattributed.length > 0) paragraphs.push(this.unattributedMessage(unattributed, context));
        if (blind.length > 0) {
            paragraphs.push(`these reviewers wrote a verdict without opening the diff (pr-gate.requireDiffEvidence is on): ${blind.join(', ')}`);
        }
        if (paragraphs.length === 0) return;
        // The UNION, because one checklist can be both unattributed and blind, and counting the paragraphs
        // is what printed "1 checklist(s) require …" above a list of seven names. Floored at 1 so the
        // nameless-MISSING case above cannot announce "0 checklist(s) failed" and then refuse.
        const atFault = Math.max(new Set([...missing, ...blind]).size, 1);
        throw new InformAiError(
            `${atFault} checklist(s) failed the reviewer-provenance check — fix, then re-run pnpm wp-finish-upsert-pr <tracker> <number>:\n\n` +
            paragraphs.map((e: string): string => `  • ${e}`).join('\n\n'));
    }

    /**
     * The verdict exists but nothing can prove WHICH branch its reviewer looked at — or, in the one case
     * below, provenance never found the session's transcripts AT ALL and this is not about reviewers.
     *
     * The re-spawn warning stays, scoped to what is TRUE: a round's verdict is never overwritten
     * (wp-write-review refuses a second one), so a re-spawn into this round records nothing. What the
     * message no longer says is that the reviewer is unrecoverable (issue #1211). It used to, and that was
     * false for the case that hit it: the reviewer HAD read the diff (relative to its repo-root cwd) and HAD
     * submitted through wp-write-review — provenance just did not look at either. Both are credit channels
     * now, so when this prints, the message names exactly which proofs were missing, and that a reviewer
     * which reads the diff dir or submits through wp-write-review in a later round IS credited.
     *
     * The cwd option stays too: a reviewer stamped with a pinned worktree cwd on this branch is credited
     * on the stamp alone. It is GATED on having found the session, because it was printed for a completely
     * different fault and sent two debugging rounds in the wrong direction: see {@link transcriptRootProblem}.
     */
    private unattributedMessage(unattributed: readonly string[], context: ReviewerContext): string {
        const head = `these reviewers WROTE a verdict for this branch that provenance cannot attribute to them: ${unattributed.join(', ')}\n` +
            `    Do NOT re-spawn them into this round: a round's verdict is never overwritten (wp-write-review refuses\n` +
            `    a second one), so a re-spawn records nothing and cannot change the outcome.\n`;
        const rootProblem = this.transcriptRootProblem();
        if (rootProblem !== '') return head + rootProblem;
        return head +
            `    WHY: each one's harness branch stamp is not ${context.branch}, and its transcript holds none of the\n` +
            `    three branch-specific proofs — it never named its verdict (${context.verdictPaths[unattributed[0]] ?? '<verdict path>'}),\n` +
            `    never read the extracted diff (${context.diffDir}, absolute or relative to its own cwd),\n` +
            `    and no pnpm wp-write-review call of its own matches the agent this branch's verdict provenance records.\n` +
            `    It is not unrecoverable: a reviewer in a later round that reads that diff dir or submits through\n` +
            `    pnpm wp-write-review IS credited wherever it was spawned from, and so is one spawned by a Claude Code\n` +
            `    session whose cwd IS the worktree holding ${context.branch}.`;
    }

    /**
     * The transcript ROOT is wrong — said so, instead of blaming the reviewers. '' when it is not.
     *
     * The test is exact rather than heuristic: the main agent's transcript is located by SESSION ID alone,
     * with no cwd, branch or stamping involved, so a known session id with no transcript anywhere can only
     * mean nothing was searched in the right place. That is a transcript-location problem, and it is not
     * something a reviewer did.
     *
     * It happened, and the cost was the whole point of gating the other message: on a machine with
     * `$CLAUDE_CONFIG_DIR` relocated, provenance searched a hardcoded `~/.claude`, found neither the
     * reviewers' transcripts nor the main agent's, and refused every PR with advice about cwd stamping,
     * worktrees and primary clones — none of which was involved. Two debugging rounds went into that
     * before `provenance.json`'s empty `mainTranscript` settled it.
     */
    private transcriptRootProblem(): string {
        const session = this.provenanceRecord.sessionId();
        if (session === '' || this.provenanceRecord.mainTranscript() !== '') return '';
        const configured = claudeConfigDir.configuredDir();
        return `    Provenance found NO transcripts at all for session ${session} — not even the main agent's own — under:\n` +
            claudeConfigDir.projectsRoots().map((root: string): string => `      ${root}\n`).join('') +
            `    $${CLAUDE_CONFIG_DIR_ENV}=${configured === '' ? '<unset>' : configured}. This is a transcript-LOCATION problem, not a\n` +
            `    reviewer problem — your reviewers' verdicts are intact and must not be re-run. Point this command at the\n` +
            `    config dir that session wrote to.`;
    }

    /**
     * WHERE this branch's review materials live — the paths BOTH provenance passes compare against.
     *
     * One object for crediting and for evidence: they ask different questions of the same files, and
     * building the paths twice is how the two could drift apart.
     */
    private async contextFor(repoRoot: string, required: readonly RequiredChecklist[], branch: string): Promise<ReviewerContext> {
        const featureName = await this.aiBranchName.getFeatureName();
        const summaryPath = summaryJsonPath(repoRoot, featureName);
        const docPaths: Record<string, string> = {};
        const verdictPaths: Record<string, string> = {};
        const submittedBy: Record<string, string> = {};
        for (const req of required) {
            docPaths[req.id] = req.doc.trim() === '' ? '' : path.resolve(repoRoot, req.doc);
            verdictPaths[req.id] = this.reviewJsonService.latestChecklistResultPath(summaryPath, req.id);
            // WHO wp-write-review recorded as this branch's submitter — what ties a transcript's
            // `wp-write-review --checklist <id>` call to THIS branch (see ReviewerContext.submittedBy).
            const record = this.verdictProvenance.read(summaryPath, req.id, this.reviewJsonService.latestVerdictRound(summaryPath, req.id));
            if (record !== null && record.agentId.trim() !== '') submittedBy[req.id] = record.agentId;
        }
        return new ReviewerContext(branch, path.join(prDirFor(repoRoot, featureName), 'diff'), docPaths, verdictPaths, submittedBy);
    }

    /**
     * Write this round's audit record: `.webpieces/pr-review/<featureSlug>/provenance.json`, linking each
     * verdict to the transcript of the subagent that produced it.
     *
     * `<featureSlug>`, not `<branch>`: the dir is named by `AiBranchName.getFeatureName()`, which
     * dash-sanitizes the branch. Calling it `<branch>` is what led a bug reporter to conclude the gate
     * must be comparing a dash-form name against a slash-form git branch — see
     * ProvenanceWriteRequest.featureSlug, whose field carried the same mislabel.
     *
     * A SEPARATE file rather than a field inside summary.json / review-round<N>-<id>.json, for two reasons. The
     * reviewer cannot supply this itself — a subagent's environment exposes the PARENT session id and no
     * agent id, so a self-reported transcript link would be invented — and keeping the AI-authored files
     * byte-untouched means nothing in the record can be mistaken for something a reviewer claimed about
     * itself. Every path here is derived by the tooling from the harness's own artifacts.
     *
     * Never fatal: an unwritable record is a lost audit trail, not a reason to refuse a PR.
     */
    // eslint-disable-next-line @typescript-eslint/max-params
    private async writeProvenanceRecord(repoRoot: string, required: readonly RequiredChecklist[], result: ProvenanceResult, evidence: readonly ReviewerEvidence[]): Promise<void> {
        const featureName = await this.aiBranchName.getFeatureName();
        const prDir = prDirFor(repoRoot, featureName);
        const request = new ProvenanceWriteRequest(prDir, featureName, await this.gitOut(['rev-parse', 'HEAD']), result.status);
        request.offered = new OfferedContext(
            path.join(prDir, 'diff'), this.reviewerInstructions.instructionsDirFor(repoRoot, featureName));
        request.reviewers = evidence.map((e: ReviewerEvidence): ReviewerTranscript =>
            new ReviewerTranscript(e, this.reviewerPathsFor(repoRoot, featureName, required, e.checklistId)));
        const written = this.provenanceRecord.write(request);
        if (written !== '') process.stdout.write(`   transcript provenance → ${written}\n`);
    }

    // Where ONE checklist's verdict, instructions and doc live — keyed by the checklist id, never by the
    // agent type, which every checklist now shares.
    // eslint-disable-next-line @typescript-eslint/max-params
    private reviewerPathsFor(repoRoot: string, featureName: string, required: readonly RequiredChecklist[], checklistId: string): ReviewerPaths {
        const req = required.find((r: RequiredChecklist): boolean => r.id === checklistId);
        const doc = req !== undefined && req.doc.trim() !== '' ? path.resolve(repoRoot, req.doc) : '';
        return new ReviewerPaths(
            this.reviewJsonService.latestChecklistResultPath(summaryJsonPath(repoRoot, featureName), checklistId),
            this.reviewerInstructions.pathFor(repoRoot, featureName, checklistId),
            doc,
        );
    }

    /**
     * The reviewers that wrote a verdict without opening the diff — WARNED about (default) or returned for
     * {@link refuse} to block on (opt-in).
     *
     * Default-warn because the signal is derived from undocumented Claude Code transcript internals: if the
     * format shifts, a blocking check wedges every PR in every consumer repo with no self-service recovery.
     * `requireDiffEvidence` lets a repo that has watched the warning promote it deliberately.
     *
     * Returns the checklist ids rather than a finished sentence so the caller can count CHECKLISTS at fault —
     * a name can appear in this list and in `missing`, and it must be one checklist in the total, not two.
     */
    private blindReviewers(evidence: readonly ReviewerEvidence[], config: PrGateConfig): string[] {
        const blind = evidence.filter((e: ReviewerEvidence): boolean => !e.readDiff);
        if (blind.length === 0) return [];
        const names = blind.map((e: ReviewerEvidence): string => e.checklistId);
        if (config.requireDiffEvidence) return names;
        process.stderr.write(
            `\n⚠️  ${blind.length} reviewer(s) wrote a verdict with no record of opening the extracted diff: ${names.join(', ')}\n` +
            '   Published on the PR as a note. Not blocking — set pr-gate.requireDiffEvidence:true to make it one.\n');
        return [];
    }
}
