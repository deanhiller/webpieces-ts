import { MatchRuleConfig } from '@webpieces/rules-config';
import { Rule } from '@webpieces/hook-runtime';
import { MatchRule } from './rules/match-rule';

// `ownerRelativePath`: see MatchRule — null keeps the governed-root path every other rule reads.
// webpieces-disable no-function-outside-class -- public module entry point for explicit client-authored match rules
export function loadMatchRules(matchRules: readonly MatchRuleConfig[], ownerRelativePath: string | null): Rule[] {
    return matchRules.map((config: MatchRuleConfig) => new MatchRule(config, ownerRelativePath));
}
