import { RuleHelp } from '@webpieces/rules-sdk';

/** Owner-authored guidance consumed by the registry catalog. */
export const ruleHelp: Readonly<Record<string, RuleHelp>> = {
    'work-phase-guard': new RuleHelp(
        'Lock registered DESIGN work while choosing how to migrate unregistered in-flight branches.',
        'In {configFile}, explicitly choose mode ON or OFF and unregisteredWork ALLOW or BLOCK. ' +
        'ALLOW enforces phases prospectively without inventing records; start-work still governs new branches. ' +
        'BLOCK requires adoption on original feature branches. For an old stranded Squash merge, set only ' +
        'this rule mode OFF, finish the recorded merge, then restore ON. Keep commands.start-work and pr-gate enabled.',
    ),
    'branch-creation-guard': new RuleHelp(
        'Create feature branches from the approved base and respect branch/worktree limits.',
        'Apply this policy in source, or review its explicit settings in {configFile}. An intentional opt-out requires complete OFF settings.',
    ),
    'pr-lifecycle-guard': new RuleHelp(
        'Use the reviewed PR flow and complete merge recovery through its prescribed commands.',
        'Apply this policy in source, or review its explicit settings in {configFile}. An intentional opt-out requires complete OFF settings.',
    ),
    'branch-state-guard': new RuleHelp(
        'Work in a current eligible feature tree and keep main synchronization explicit.',
        'Apply this policy in source, or review its explicit settings in {configFile}. An intentional opt-out requires complete OFF settings.',
    ),
};
