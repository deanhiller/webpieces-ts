import { Rule } from '@webpieces/hook-runtime';
import { StartWorkConfig } from '@webpieces/rules-config';
import { BuildOutputPipeGuardRule } from './rules/build-output-pipe-guard';
import { WaitSpinGuardRule } from './rules/wait-spin-guard';
import { WholeRepoBuildGuardRule } from './rules/whole-repo-build-guard';
import { CommitMessageSubstitutionGuardRule } from './rules/commit-message-substitution-guard';
import { WorkPhaseGuardRule } from './rules/work-phase-guard';
import { WorkPhaseBashGuardRule } from './rules/work-phase-bash-guard';

// webpieces-disable no-function-outside-class -- existing keyless guard factory moved intact
export function loadKeylessBashRules(affectedBuildCommand: string, startWork: StartWorkConfig): Rule[] {
    const rules: Rule[] = [
        new WholeRepoBuildGuardRule(affectedBuildCommand),
        new CommitMessageSubstitutionGuardRule(),
        new BuildOutputPipeGuardRule(),
        new WaitSpinGuardRule(),
    ];
    // #1529: the work-record write lock exists only while commands.start-work is ON (maxDesignRounds ≥ 1).
    if (startWork.enabled) rules.push(new WorkPhaseBashGuardRule(startWork));
    return rules;
}

/**
 * The KEYLESS file rules — today only the DESIGN-phase lock (#1529). `[]` while
 * `commands.start-work.maxDesignRounds` is 0, so with the feature OFF no rule is constructed, nothing is
 * read and the hook's report bytes are identical to the release before it.
 */
// webpieces-disable no-function-outside-class -- sibling of loadKeylessBashRules above, the keyless guard factory module
export function loadKeylessFileRules(startWork: StartWorkConfig): Rule[] {
    return startWork.enabled ? [new WorkPhaseGuardRule(startWork)] : [];
}
