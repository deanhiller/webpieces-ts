import * as fs from 'fs';
import { DESIGN_STAGE, RepoRootFinder, ReviewStageName, summaryJsonPath } from '@webpieces/rules-config';
import { InformAiError } from '@webpieces/tooling-common';
import { injectable, bindingScopeValues } from 'inversify';
import { AiBranchName } from '../workflow/git-readAiBranchName';
import { DesignDocReader } from '../workflow/design-doc';
import { DesignLocator } from '../workflow/design-locator';
import { DesignRevision } from '../workflow/design-revision';
import { ReviewRoundStateService } from '../workflow/review-round-state';
import { ReviewStageReceiptService } from '../workflow/review-stage-receipt';
import type { PrGateCliStdin } from '../pr-gate-cli-invocation';

export class WriteReviewFixesOptions {
    json: string;
    cwd: string;
    // Which review's round the fixes answer (#1529): the PR flow's, or a design's (`--stage design`).
    stage: ReviewStageName;

    constructor(json: string, cwd: string, stage: ReviewStageName) {
        this.json = json;
        this.cwd = cwd;
        this.stage = stage;
    }
}

/**
 * Coordinator-owned writer for the SHA-bound response to a completed reviewer round: one fix per RED (a round
 * that is not the last, re-reviewed next round) or per ORANGE (the final round, never re-reviewed — finish
 * stamps each on the dashboard with its resolution). Written as `review-round<N>-fixes.json`, once.
 */
@injectable(bindingScopeValues.Singleton)
export class WriteReviewFixesCommand {
    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        private readonly repoRootFinder: RepoRootFinder,
        private readonly aiBranchName: AiBranchName,
        private readonly receipts: ReviewStageReceiptService,
        private readonly rounds: ReviewRoundStateService,
        private readonly designs: DesignLocator,
        private readonly docs: DesignDocReader,
    ) {}

    async run(opts: WriteReviewFixesOptions): Promise<void> {
        if (opts.stage === DESIGN_STAGE) {
            // A design round's fix is a REVISED design.json, not a commit (#1529).
            const loc = this.designs.forBranch(opts.cwd, 'wp-write-review-fixes');
            const receipt = this.receipts.readIn(loc.designDir);
            if (receipt === null) throw new InformAiError('wp-write-review-fixes --stage design: no design review round has started for this work.');
            const written = await this.rounds.writeRemediation(new DesignRevision(loc.designPath, this.docs), loc.designPath, receipt, opts.json);
            process.stdout.write(`✅ design fixes recorded → ${written}\n`);
            return;
        }
        const repoRoot = this.repoRootFinder.resolveRepoRoot(opts.cwd);
        const featureName = await this.aiBranchName.getFeatureName();
        const receipt = this.receipts.read(repoRoot, featureName);
        if (receipt === null) throw new InformAiError('wp-write-review-fixes: no reviewer round has started on this branch.');
        const written = await this.rounds.writeRemediation(this.rounds.gitRevision(repoRoot), summaryJsonPath(repoRoot, featureName), receipt, opts.json);
        process.stdout.write(`✅ SHA-bound fixes recorded → ${written}\n`);
    }
}

@injectable(bindingScopeValues.Singleton)
export class WriteReviewFixesInput {
    read(filePath: string, stdin: PrGateCliStdin): string {
        if (filePath.trim() !== '') {
            if (!fs.existsSync(filePath)) throw new InformAiError(`wp-write-review-fixes: --file ${filePath} does not exist.`);
            return fs.readFileSync(filePath, 'utf8');
        }
        return stdin.read();
    }
}
