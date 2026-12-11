import * as fs from 'fs';
import * as path from 'path';
import { injectable, bindingScopeValues } from 'inversify';
import { StartWorkConfig, VisualReviewContract } from '@webpieces/rules-config';
import { PHASE_IMPLEMENT, WorkRecordService } from '@webpieces/repo-workflow-core';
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
        const visual = new VisualReviewContract().resolveDesign(loc.designPath, verdicts);
        fs.writeFileSync(designMd, this.markdown.render(loc.record.ticket, doc, verdicts) + visual);
        await this.records.setPhase(loc.tree, loc.record.ticket, PHASE_IMPLEMENT);
        this.log(loc, startWork, PHASE_IMPLEMENT, `via=${via} from=${loc.record.phase}`);
        return designMd;
    }
}
