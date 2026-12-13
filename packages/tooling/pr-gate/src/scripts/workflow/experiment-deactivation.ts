import * as fs from 'fs';
import * as path from 'path';
import {
    loadAndValidate,
    ReviewContractSelection,
    ReviewPoolContract,
} from '@webpieces/rules-config';
import { gitCheckout } from '@webpieces/tooling-common';
import { ReviewStageReceipt } from './review-stage-receipt';

/** An explicit OFF releases only newly opted-in experiments and records truthful incompletion. */
export class ExperimentDeactivation {
    disabled(anchor: string, receipt: ReviewStageReceipt | null): string[] {
        if (!receipt) return [];
        const pools = new ReviewPoolContract().read(receipt.pools);
        if (!pools) return [];
        const root =
            gitCheckout.facts(path.dirname(anchor)).toplevel ?? path.dirname(pools.configPath);
        const loaded = loadAndValidate(root);
        const current =
            path.basename(anchor) === 'design.json'
                ? loaded.commands.startWork.uxReview
                : loaded.prGate.uxReview;
        if (
            !current ||
            current.mode !== 'OFF' ||
            current.originalBranch(root) !== pools.originalBranch
        )
            return [];
        const ids = Object.keys(pools.assignments).filter(
            (id): boolean => pools.assignments[id] === 'ux',
        );
        this.audit(anchor, receipt, ids, pools.configPath);
        return ids;
    }

    audit(anchor: string, receipt: ReviewStageReceipt, ids: string[], configPath: string): void {
        const file = path.join(path.dirname(anchor), 'experiment-disabled-incomplete.json');
        if (!fs.existsSync(file))
            fs.writeFileSync(
                file,
                JSON.stringify(
                    {
                        status: 'disabled/incomplete',
                        independentlyAccepted: false,
                        disabledChecklistIds: ids,
                        originalPolicyHash: new ReviewContractSelection().binding(
                            // webpieces-disable no-any-unknown -- declared receipt data is bound by canonical historical hashing; no identities are synthesized
                            receipt as unknown as Record<string, unknown>,
                        ),
                        originalBranch:
                            receipt.pools?.originalBranch ??
                            receipt.designExperiment?.onWhileOnBranch,
                        configPath,
                        disabledAt: new Date().toISOString(),
                    },
                    null,
                    2,
                ) + '\n',
                { flag: 'wx' },
            );
    }
}
