import { OwnedRuleDefinition, RULE_SCHEMA_API_VERSION } from '@webpieces/rules-sdk';
import { BranchCreationGuardConfig, PrLifecycleGuardConfig, WorkPhaseGuardConfig } from './configs/rule-configs';
import { BranchStateGuardConfig } from './configs/main-sync-guard-configs';
import { optionalTuning, recommendedSeeds } from './rule-settings';
import { ruleHelp } from './rule-help';

/** The `CommandsConfig` fields a workflow rule may receive. */
export type WorkflowCommandHint = 'upsertPr' | 'mergeComplete' | 'startWork';

export class WorkflowImplementation {
    constructor(
        readonly exportName: string,
        // Which `CommandsConfig` field the implementation receives as its second constructor argument.
        // 'startWork' (#1529) hands it the commands.start-work block — through the commands section, never
        // a new field of the rule's own policy entry, so the byte-locked rule schema is untouched.
        readonly commandHint: WorkflowCommandHint | null,
    ) {}
}

export class WorkflowPolicy {
    constructor(
        readonly definition: OwnedRuleDefinition,
        readonly implementations: readonly WorkflowImplementation[],
    ) {}
}

export const WORKFLOW_POLICIES: readonly WorkflowPolicy[] = [
    new WorkflowPolicy(
        new OwnedRuleDefinition(
            'work-phase-guard', WorkPhaseGuardConfig.SCHEMA, RULE_SCHEMA_API_VERSION,
            optionalTuning['work-phase-guard'], recommendedSeeds['work-phase-guard'],
            'hookGuards', ruleHelp['work-phase-guard'],
        ),
        [new WorkflowImplementation('WorkPhaseGuardRule', 'startWork')],
    ),
    new WorkflowPolicy(
        new OwnedRuleDefinition(
            'branch-creation-guard',
            BranchCreationGuardConfig.SCHEMA,
            RULE_SCHEMA_API_VERSION,
            optionalTuning['branch-creation-guard'],
            recommendedSeeds['branch-creation-guard'],
            'hookGuards',
            ruleHelp['branch-creation-guard'],
        ),
        [new WorkflowImplementation('BranchCreationGuardRule', 'startWork')],
    ),
    new WorkflowPolicy(
        new OwnedRuleDefinition(
            'pr-lifecycle-guard',
            PrLifecycleGuardConfig.SCHEMA,
            RULE_SCHEMA_API_VERSION,
            optionalTuning['pr-lifecycle-guard'],
            recommendedSeeds['pr-lifecycle-guard'],
            'hookGuards',
            ruleHelp['pr-lifecycle-guard'],
        ),
        [
            new WorkflowImplementation('PrCreationOrPushGuardRule', 'upsertPr'),
            new WorkflowImplementation('MergeInProgressGuardRule', 'mergeComplete'),
            new WorkflowImplementation('PrMergeGuardRule', null),
            new WorkflowImplementation('RedirectHowToMergeMainRule', null),
        ],
    ),
    new WorkflowPolicy(
        new OwnedRuleDefinition(
            'branch-state-guard',
            BranchStateGuardConfig.SCHEMA,
            RULE_SCHEMA_API_VERSION,
            optionalTuning['branch-state-guard'],
            recommendedSeeds['branch-state-guard'],
            'hookGuards',
            ruleHelp['branch-state-guard'],
        ),
        [
            new WorkflowImplementation('FeatureBranchGuardRule', 'startWork'),
            new WorkflowImplementation('ReadStaleGuardRule', 'startWork'),
            new WorkflowImplementation('MergedBranchBashGuardRule', 'startWork'),
            new WorkflowImplementation('StaleMainBashGuardRule', 'startWork'),
        ],
    ),
];
