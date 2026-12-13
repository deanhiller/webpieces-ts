import * as path from 'path';
import * as fs from 'fs';
import { gitCheckout, InformAiError } from '@webpieces/tooling-common';
import { ArtifactJsonReader, BranchExperiment, UxReviewConfig, LoadedConfig, loadAndValidate } from '@webpieces/rules-config';

/** Only the new experimental phase settings follow target policy. Existing rule jurisdiction stays intact. */
export class TargetExperimentPolicy {
    apply(loaded: LoadedConfig, target: string): void {
        const root = gitCheckout.facts(target).toplevel;
        if (root === null || root === path.dirname(loaded.configPath ?? '')) return;
        const file = path.join(root, 'webpieces.config.json');
        if (!fs.existsSync(file)) {
            if (
                loaded.commands.startWork.experiment !== undefined ||
                loaded.commands.startWork.uxReview !== undefined ||
                loaded.prGate.uxReview !== undefined
            )
                throw new InformAiError(
                    `Target-worktree experiment needs its own ${file}; main policy cannot select another tree.`,
                );
            return;
        }
        // Read only to decide whether the new policy is selected; the authoritative loader validates it.
        // webpieces-disable no-any-unknown -- only selection presence is read; loadAndValidate owns structural validation
        const raw = new ArtifactJsonReader().read(file) as TargetExperimentDocument;
        const start = raw.commands?.['start-work'];
        if (
            start?.experiment !== undefined ||
            start?.uxReview !== undefined ||
            loaded.commands.startWork.experiment !== undefined ||
            loaded.commands.startWork.uxReview !== undefined
        )
        {
            const targetConfig = loadAndValidate(root);
            loaded.commands.startWork = targetConfig.commands.startWork;
        }
    }
}


class TargetExperimentStart {
    experiment?: BranchExperiment;
    uxReview?: UxReviewConfig;
}
class TargetExperimentCommands { 'start-work'?: TargetExperimentStart; }
class TargetExperimentDocument { commands?: TargetExperimentCommands; }
