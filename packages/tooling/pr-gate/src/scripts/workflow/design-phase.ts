import { gitCheckout, InformAiError } from '@webpieces/tooling-common';
import { WorkRecordReader } from '@webpieces/repo-workflow-core';
import { ExperimentDeactivation } from './experiment-deactivation';
import { ReviewStageReceiptService } from './review-stage-receipt';
import * as fs from 'fs';
import * as path from 'path';
import { injectable, bindingScopeValues } from 'inversify';
import { PrGateConfig, StartWorkConfig, VisualReviewContract, loadAndValidate } from '@webpieces/rules-config';
import { PHASE_IMPLEMENT, PHASE_DESIGN_UX_DISABLED, WorkRecordService } from '@webpieces/repo-workflow-core';
import { DesignDoc } from './design-doc';
import { DesignLocation } from './design-locator';
import { DESIGN_MD, DesignMarkdown, DesignVerdict } from './design-review-report';
import { WorkPhaseEvent, WorkPhaseLog } from './work-phase-log';

/**
 * The design phase's two shared moves (#1529), used by both `wp-review-design` (a skipped review) and
 * `wp-finish-design` (a finished one) so the two can never leave a design in different states:
 *   - {@link log}: one `work-phases.log` line, stamped with the `cfg=` the decision was made under;
 *   - {@link toImplement}: render design.md, flip the record to IMPLEMENT, and log it.
 *
 * `@injectable(bindingScopeValues.Singleton)` so it is injected by type and drawn in the DI design.
 */
@injectable(bindingScopeValues.Singleton)
export class DesignPhase {
    constructor(
        private readonly records: WorkRecordService,
        private readonly phaseLog: WorkPhaseLog,
        private readonly markdown: DesignMarkdown,
        private readonly receipts: ReviewStageReceiptService,
    ) {}

    /** Append one phase-transition line for this design's work. */
    log(loc: DesignLocation, startWork: StartWorkConfig, event: string, detail: string): void {
        this.phaseLog.append(loc.tree, new WorkPhaseEvent(loc.record.ticket, loc.branch, loc.record.kind,
            this.phaseLog.harness(), this.phaseLog.agentRole(loc.tree), startWork.stamp(), event, detail));
    }

    /** Render design.md beside design.json, move the work to IMPLEMENT, and log it. Returns design.md's path. */
    // eslint-disable-next-line @typescript-eslint/max-params
    async toImplement(loc: DesignLocation, startWork: StartWorkConfig, doc: DesignDoc, verdicts: readonly DesignVerdict[], via: string): Promise<string> {
        const designMd = path.join(loc.designDir, DESIGN_MD);
        fs.mkdirSync(loc.designDir, { recursive: true });
        const disabled = new ExperimentDeactivation().disabled(loc.designPath, this.receipts.readIn(loc.designDir));
        const visual = disabled.length > 0 ? `\nUX experiment disabled/incomplete: ${disabled.join(', ')}. Original findings and evidence retained; deactivation makes no independent acceptance claim.\n` : new VisualReviewContract().resolveDesign(loc.designPath, verdicts);
        fs.writeFileSync(designMd, this.markdown.render(loc.record.ticket, doc, verdicts) + visual);
        const phase = disabled.length > 0 ? PHASE_DESIGN_UX_DISABLED : PHASE_IMPLEMENT;
        await this.records.setPhase(loc.tree, loc.record.ticket, phase);
        this.log(loc, startWork, phase, `via=${via} from=${loc.record.phase}`);
        return designMd;
    }
}


/** New experiments agree at CLI publication and hook edit boundaries; legacy governance is unchanged. */
export class DesignPhaseGate {
    load(root: string): PrGateConfig {
        const loaded = loadAndValidate(root);
        this.assert(root, loaded.commands.startWork);
        return loaded.prGate;
    }

    root(cwd: string, configuredRoot: string): void {
        const actual = gitCheckout.facts(cwd).toplevel;
        if (actual === null || path.resolve(actual) === path.resolve(configuredRoot)) return;
        const config = loadAndValidate(configuredRoot);
        if (config.commands.startWork.experiment || config.commands.startWork.uxReview || config.prGate.uxReview)
            throw new InformAiError(`Target-worktree experiment requires its own ${path.join(actual, 'webpieces.config.json')}; CLI policy cannot borrow ${config.configPath}. Run in the actual configured worktree.`);
    }

    assert(root: string, config: StartWorkConfig): void {
        if (!config.enabled || (config.experiment === undefined && config.uxReview === undefined)) return;
        const branch = gitCheckout.branch(root);
        const record = branch === null ? null : new WorkRecordReader().forBranch(root, branch);
        const uxOff = record?.phase === PHASE_DESIGN_UX_DISABLED && config.uxReview?.mode === 'OFF';
        if (record?.phase === PHASE_IMPLEMENT || uxOff) return;
        const ticket = record?.ticketArgs() ?? '<tracker> <number>';
        throw new InformAiError([
            `Experimental design is ${record?.phase ?? 'unregistered'} for ${branch ?? 'unknown branch'}.`,
            'Resume its original design; original counters and findings remain:',
            `  pnpm wp-review-design ${ticket}`,
            `  pnpm wp-finish-design ${ticket}`,
            'Or explicitly set the design experiment mode OFF, then run:',
            `  pnpm wp-finish-design ${ticket}`,
            'Ordinary engineering/build gates remain active.',
        ].join('\n'));
    }
}
