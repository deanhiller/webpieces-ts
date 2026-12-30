import { Rule } from '@webpieces/hook-runtime';
import { StartWorkConfig } from '@webpieces/rules-config';
import { BuildOutputPipeGuardRule } from './rules/build-output-pipe-guard';
import { WaitSpinGuardRule } from './rules/wait-spin-guard';
import { WholeRepoBuildGuardRule } from './rules/whole-repo-build-guard';
import { UnqueuedBuildGuardRule } from './rules/unqueued-build-guard';
import { CommitMessageSubstitutionGuardRule } from './rules/commit-message-substitution-guard';
import { WorkPhaseBashGuardRule } from './rules/work-phase-bash-guard';

// webpieces-disable no-function-outside-class -- existing keyless guard factory moved intact
export function loadKeylessBashRules(affectedBuildCommand: string, startWork: StartWorkConfig): Rule[] {
    const rules: Rule[] = [
        new WholeRepoBuildGuardRule(affectedBuildCommand),
        new UnqueuedBuildGuardRule(),
        new CommitMessageSubstitutionGuardRule(),
        new BuildOutputPipeGuardRule(),
        new WaitSpinGuardRule(),
    ];
    // #1529: the work-record write lock exists only while commands.start-work is ON (maxDesignRounds ≥ 1).
    if (startWork.enabled) rules.push(new WorkPhaseBashGuardRule(startWork));
    return rules;
}
