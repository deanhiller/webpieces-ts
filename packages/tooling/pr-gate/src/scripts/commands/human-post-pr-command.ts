import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { BranchIdentity, MainSyncStatus, MainSyncStatusService } from '@webpieces/repo-workflow-core';
import { CliExitError, GateTokenService, PrSummary, RepoRootFinder, ReviewJsonService, TICKET_ARGS, loadAndValidate } from '@webpieces/rules-config';
import { NativeProcessApi } from '@webpieces/tooling-common';
import { bindingScopeValues, injectable } from 'inversify';
import { AiBranchName } from '../workflow/git-readAiBranchName';
import { BranchNaming } from '../workflow/branch-naming';
import { GatedPrPublisher, PrBodyDraft } from '../workflow/gated-pr-publisher';
import { GitExec } from '../workflow/git-exec';
import { MergeState } from '../workflow/merge-state';
import { SquashSettingsEnforcer } from '../workflow/squash-settings-enforcer';
import { QueuePriority } from '../buildd/build-daemon-protocol';
import { BuildCommand, BuildOptions } from './build-command';
import { WorkTicket } from '../workflow/work-ticket';
import { IssueReferences } from '../../dashboard/issue-references';
import { PostedBranch, PostedPrArchive } from '../workflow/posted-pr-archive';

const RETRY_COMMAND = `pnpm wp-human-post-pr ${TICKET_ARGS}`;

/** The PR identity returned by GitHub after posting. Data-only, per CLAUDE.md. */
export class HumanPostedPr {
    number: string;
    url: string;

    constructor(number: string, url: string) {
        this.number = number;
        this.url = url;
    }
}

/**
 * Interactive, human-attested PR escape hatch.
 *
 * The first answer is an attestation, not identity detection: a process cannot prove who typed it. The
 * fail-closed ordering is the security property here — every answer except the literal normalized
 * `human` returns before repository discovery, git, GitHub, or any write.
 */
@injectable(bindingScopeValues.Singleton)
export class HumanPostPrCommand {
    constructor(
        private readonly repoRootFinder: RepoRootFinder,
        private readonly branchIdentity: BranchIdentity,
        private readonly branchNaming: BranchNaming,
        private readonly aiBranchName: AiBranchName,
        private readonly gitExec: GitExec,
        private readonly mergeState: MergeState,
        private readonly reviewJsonService: ReviewJsonService,
        private readonly mainSyncStatus: MainSyncStatusService,
        private readonly gateTokenService: GateTokenService,
        private readonly publisher: GatedPrPublisher,
        private readonly squashSettings: SquashSettingsEnforcer,
        private readonly buildCommand: BuildCommand,
        private readonly processes: NativeProcessApi,
        private readonly postedArchive: PostedPrArchive,
    ) {}

    async run(ticket: WorkTicket): Promise<void> {
        const answer = (await this.question('Are you human or AI (human/AI)?\n'))
            .trim()
            .toLowerCase();
        if (answer !== 'human') {
            throw new CliExitError(
                1,
                'wp-human-post-pr requires an explicit human attestation. Nothing was changed.',
            );
        }

        const repoRoot = this.repoRootFinder.resolveRepoRoot(process.cwd());
        const currentBranch = this.branchIdentity.current();
        if (currentBranch === '' || currentBranch === 'HEAD') {
            throw new CliExitError(
                1,
                'wp-human-post-pr requires a checked-out feature branch; detached HEAD is not publishable.',
            );
        }
        if (currentBranch === 'main') {
            throw new CliExitError(
                1,
                'wp-human-post-pr refuses main. Check out a clean feature branch and rerun it.',
            );
        }
        const baseBranch = this.branchNaming.baseBranchName(currentBranch);
        await this.gitExec.assertCleanTree(repoRoot);
        await this.assertNoUnvalidatedMerge(repoRoot);
        await this.fetchMain(repoRoot);

        const forkPoint = await this.git(
            ['merge-base', 'origin/main', 'HEAD'],
            repoRoot,
            'Could not resolve the pure-main fork point against freshly fetched origin/main.',
        );
        const summaryPath = this.reviewJsonService.summaryJsonPath(
            repoRoot,
            await this.aiBranchName.getFeatureName(),
        );
        await this.ensureSummary(summaryPath, forkPoint);
        const summary = this.reviewJsonService.loadSummaryJson(summaryPath, [], '', {}, RETRY_COMMAND);
        // FAIL FAST on a hand-written closing reference (issue #1310), before the human is asked to build.
        new IssueReferences().assertNoStrayClosingReferences(summary.summary, summary.addressesIssues, RETRY_COMMAND);

        const status = await this.mainSyncStatus.computeMainSyncStatus(repoRoot);
        this.assertCurrentMain(status);
        const buildRan = await this.askToBuild(ticket);
        if (buildRan) await this.gitExec.assertCleanTree(repoRoot);

        await this.post(repoRoot, baseBranch, summaryPath, summary, buildRan);
    }

    /** The safe body-before-push publication shared with the automated flow via GatedPrPublisher. */
    private async post(
        repoRoot: string,
        baseBranch: string,
        summaryPath: string,
        summary: PrSummary,
        buildRan: boolean,
    ): Promise<void> {
        const headSha = await this.git(
            ['rev-parse', 'HEAD'],
            repoRoot,
            'Could not resolve feature HEAD.',
        );
        const gateSalt = this.gateSalt(repoRoot);
        const initialRef = await this.resolvePr(baseBranch);
        const initialBody = this.renderBody(summary, initialRef.url, gateSalt, headSha, buildRan);
        for (const warning of new IssueReferences().closeWarnings(summary.addressesIssues)) process.stdout.write(`${warning}\n`);
        const bodyFile = path.join(
            this.reviewJsonService.prDirFor(repoRoot, await this.aiBranchName.getFeatureName()),
            'pr-body.md',
        );
        fs.mkdirSync(path.dirname(bodyFile), { recursive: true });
        fs.writeFileSync(bodyFile, initialBody + '\n');

        const render = (prUrl: string): string => this.renderBody(summary, prUrl, gateSalt, headSha, buildRan);
        const published = await this.publisher.publish(
            baseBranch,
            this.titleFrom(summary, baseBranch),
            new PrBodyDraft(bodyFile, initialBody, render),
            RETRY_COMMAND,
        );
        if (published.createFailed) {
            throw new CliExitError(
                1,
                `gh pr create failed. The validated body remains at ${bodyFile}; summary.json was not consumed.`,
            );
        }

        const finalRef = await this.resolvePr(baseBranch);
        if (finalRef.number === '') {
            throw new CliExitError(
                1,
                'The branch was pushed but GitHub did not return its open PR; summary.json was not consumed.',
            );
        }
        this.publisher.reportPredictedLink(published, finalRef.number);
        const finalBody = render(finalRef.url);
        if (finalBody !== published.body) await this.backfillBody(finalRef.number, bodyFile, finalBody);
        await this.squashSettings.ensure();
        const archive = this.reviewJsonService.archiveSummaryJson(summaryPath);
        if (archive !== '')
            process.stdout.write(`Archived this run's summary.json → ${archive} (audit only) ✓\n`);
        process.stdout.write(
            `✅ Human-attested PR posted (${buildRan ? 'local wp-build passed; automated review skipped' : 'local build/review skipped'}): ${finalRef.url}\n`,
        );
        // The LAST step, as in wp-finish-upsert-pr: carry a linked worktree's state into the primary clone
        // now that a PR is up (issue #1530). A no-op in the primary clone.
        const featureName = await this.aiBranchName.getFeatureName();
        process.stdout.write(this.postedArchive.archive(repoRoot, new PostedBranch(finalRef.number, baseBranch, featureName), 'wp-human-post-pr'));
    }

    private async askToBuild(ticket: WorkTicket): Promise<boolean> {
        const answer = (
            await this.question('Run ' + 'wp-build here (If no, CI will run it in the cloud) Y/N?\n')
        )
            .trim()
            .toLowerCase();
        if (answer === 'n' || answer === 'no') return false;
        if (answer !== 'y' && answer !== 'yes') {
            throw new CliExitError(1, 'Please answer Y or N. No PR was pushed or edited.');
        }
        await this.buildCommand.runStreaming(new BuildOptions(QueuePriority.NORMAL, ticket, []));
        return true;
    }

    private async assertNoUnvalidatedMerge(repoRoot: string): Promise<void> {
        const home = this.mergeState.mergeDirFor(repoRoot, await this.aiBranchName.getFeatureName());
        const active = this.mergeState.findActiveMergeRunDir(home);
        const marker = active === null ? null : this.mergeState.readMergeMarker(active);
        if (marker === null || marker.validated) return;
        throw new CliExitError(
            1,
            'wp-human-post-pr refuses an active, unvalidated 3-point merge. Resolve it and run the supported ' +
                'Webpieces finish/update flow before posting.',
        );
    }

    protected fetchMain(repoRoot: string): Promise<void> {
        return this.gitExec.runGitChecked(
            ['fetch', 'origin', 'main'],
            'Could not refresh origin/main; wp-human-post-pr will not evaluate or publish against a stale ref',
        );
    }

    protected gateSalt(repoRoot: string): string {
        return loadAndValidate(repoRoot).prGate.gateSalt;
    }

    private async ensureSummary(summaryPath: string, forkPoint: string): Promise<void> {
        if (fs.existsSync(summaryPath)) return;
        process.stdout.write(
            '\nCopy/paste the following instruction into AI:\n\n' +
                `Write ONLY ${summaryPath}.\n` +
                `Do not run pnpm wp-review-upsert-pr ${TICKET_ARGS}, pnpm wp-finish-upsert-pr ${TICKET_ARGS}, push, or create/update a PR.\n` +
                `Summarize exactly: git diff ${forkPoint} HEAD\n` +
                `Changed files: git diff --name-only ${forkPoint} HEAD\n\n` +
                this.reviewJsonService.summaryJsonSchemaHint(summaryPath) +
                '\n\n',
        );
        const answer = (
            await this.question(
                "I don't see summary.json and we at least need that to short circuit pushing.\n" +
                    'Please paste the instructions above into AI. When it is done generating summary.json, continue? (Y/N)\n',
            )
        )
            .trim()
            .toLowerCase();
        if (answer !== 'y' && answer !== 'yes') {
            throw new CliExitError(
                1,
                `No PR was pushed or edited. Rerun ${RETRY_COMMAND} when summary.json is ready.`,
            );
        }
    }

    private assertCurrentMain(status: MainSyncStatus): void {
        if (!status.hasForkPoint || status.forkPoint === null) {
            throw new CliExitError(
                1,
                'Could not establish a pure-main fork point. Use the Webpieces update process; do not merge or rebase manually.',
            );
        }
        if (status.forkPoint === status.originMain) return;
        const conflicts =
            status.conflictFiles.length === 0
                ? 'Conflicts: (none predicted)'
                : 'Conflicts (files changed on both sides; conservative prediction):\n' +
                  status.conflictFiles.map((file: string): string => `  - ${file}`).join('\n');
        const update =
            status.openPr === ''
                ? '  pnpm wp-start-update\n  # if conflicts are reported, resolve them, then:\n  pnpm wp-finish-update'
                : `  pnpm wp-start-upsert-pr\n  pnpm wp-review-upsert-pr ${TICKET_ARGS}\n  pnpm wp-finish-upsert-pr ${TICKET_ARGS}`;
        throw new CliExitError(
            1,
            'Your branch is behind origin/main.\n\n' +
                `Ask AI to run the Webpieces update process, then rerun ${RETRY_COMMAND}.\n` +
                'This is usually very quick unless you have conflicts.\n\n' +
                update +
                '\n\n' +
                conflicts,
        );
    }

    private renderBody(
        summary: PrSummary,
        prUrl: string,
        gateSalt: string,
        headSha: string,
        buildRan: boolean,
    ): string {
        const lines: string[] = [];
        if (prUrl !== '') lines.push(prUrl, '');
        lines.push(`Risk: ${summary.riskScore}/100 ${summary.riskEmoji} (${summary.riskLevel})`);
        lines.push(`Summary authored by ${summary.agent} (${summary.model})`);
        lines.push('');
        lines.push(
            buildRan
                ? 'Flags: ⚠️ HUMAN ESCAPE HATCH — local wp-build passed; automated reviewer stages were explicitly skipped.'
                : 'Flags: ⚠️ HUMAN ESCAPE HATCH — local build and automated reviewer stages were explicitly skipped; cloud CI will run.',
        );
        const issues = new IssueReferences();
        const text = issues.withoutBlockLines(summary.summary.trim(), summary.addressesIssues);
        if (text !== '') lines.push('', text);
        // The same `Fixes <url>` / `Part of <url>` block wp-finish-upsert-pr renders (issue #1310).
        const ticketLines = issues.blockLines(summary.addressesIssues);
        if (ticketLines.length > 0) lines.push('', ...ticketLines);
        lines.push(
            '',
            `Generated by webpieces-ts wp-human-post-pr (human-attested; ${buildRan ? 'local wp-build passed, automated review skipped' : 'local build/review skipped'})`,
        );
        const marker = this.gateTokenService.gateTokenMarker(gateSalt, headSha);
        if (marker !== '') lines.push('', marker);
        const body = lines.join('\n').replace(/\|/g, '\u00a6').replace(/#{2,}/g, '#');
        issues.assertNoStrayClosingReferences(body, summary.addressesIssues, RETRY_COMMAND);
        return body;
    }

    private titleFrom(summary: PrSummary, branch: string): string {
        return summary.title === '' ? branch.replace(/[-/]+/g, ' ').trim() : summary.title;
    }

    protected async resolvePr(branch: string): Promise<HumanPostedPr> {
        const result = await this.processes.run(
            'gh',
            ['pr', 'view', branch, '--json', 'number,url', '--jq', '"\\(.number)\\t\\(.url)"'],
        );
        if (!result.ok) return new HumanPostedPr('', '');
        const parts = result.stdout.trim().split('\t');
        return new HumanPostedPr(parts[0] ?? '', parts[1] ?? '');
    }

    protected async backfillBody(prNumber: string, bodyFile: string, body: string): Promise<void> {
        fs.writeFileSync(bodyFile, body + '\n');
        if (await this.editPrBody(prNumber, bodyFile) !== 0) {
            throw new CliExitError(
                1,
                `Could not update PR #${prNumber} with its final human-bypass body. The validated body remains at ${bodyFile}. ` +
                    `Fix GitHub access, then re-run ${RETRY_COMMAND}; summary.json was not consumed.`,
            );
        }
    }

    protected async editPrBody(prNumber: string, bodyFile: string): Promise<number> {
        return (await this.processes.passThrough('gh', ['pr', 'edit', prNumber, '--body-file', bodyFile])).code;
    }

    protected git(args: string[], cwd: string, failure: string): Promise<string> {
        return this.gitExec.gitQuery(args, cwd, failure);
    }

    // Seam: overridden in specs. EOF resolves to '' and therefore fails closed.
    protected question(prompt: string): Promise<string> {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        return new Promise<string>((resolve: (value: string) => void): void => {
            let answered = false;
            rl.question(prompt, (answer: string): void => {
                answered = true;
                rl.close();
                resolve(answer);
            });
            rl.on('close', (): void => {
                if (!answered) resolve('');
            });
        });
    }
}
