import * as path from 'path';

import { SourceRuleRuntime } from '../rule-runtime';
import {
    loadAndValidate,
    LoadedConfig,
    ConfigRepairAccess,
    HomeConfigService,
    CONFIG_MISSING_REPORT,
    L0_FAULT_CONFIG_MISSING,
    RepoRootFinder,
    writeGuardMatrixDoc,
    guardMatrixPointer,
    HotfixCheckout,
} from '@webpieces/rules-config';
import {
    Rule,
    isRootManifest,
    HookPolicyContributions,
    HookRuleSet,
    HookFileEvaluation,
    ToolKind,
    NormalizedToolInput,
    HookMode,
    BlockedResult,
    TargetTreeResolver,
    WorktreeLocator,
    AiType,
} from '@webpieces/hook-runtime';
import { gitCheckout } from '@webpieces/tooling-common';
import { loadMatchRules } from './load-rules';
import { MatchRuleOwnerPath } from './match-rule-owner-path';

// One per process, like the shared-tree guard's: it reads git bookkeeping files, never spawns git.
const MATCH_RULE_OWNER_PATH = new MatchRuleOwnerPath(new WorktreeLocator(gitCheckout));

export class SourceHookRuleSet extends HookRuleSet {
    constructor(
        readonly contributedRules: readonly Rule[],
        readonly matchRules: readonly Rule[],
    ) {
        super([...contributedRules, ...matchRules]);
    }
}

export class SourceHookRules {
    // `matchRuleOwnerPath` is what the match-rules' owner allowlists read in place of the governed-root
    // path (MatchRuleOwnerPath, issue #1451); null leaves every rule on the governed-root path.
    load(loaded: LoadedConfig, matchRuleOwnerPath: string | null): SourceHookRuleSet {
        const builtIns = new HookPolicyContributions(
            new Map([['@webpieces/ai-hook-rules/rule-runtime', new SourceRuleRuntime()]]),
        ).load(loaded, 'source-hook');
        return new SourceHookRuleSet(builtIns, loadMatchRules(loaded.matchRules, matchRuleOwnerPath));
    }
}

// webpieces-disable no-function-outside-class -- preserves the existing source runner entry point
export function run(
    toolKind: ToolKind,
    input: NormalizedToolInput,
    cwd: string,
    mode: HookMode,
    aiType: AiType,
): BlockedResult | null {
    if (mode === 'guards') return null;
    // A Move (apply_patch `*** Move to:`) is exempt only when its SOURCE is exempt too: otherwise a
    // rename of ordinary code ONTO a recovery file would delete that code with nothing judging it (#1448).
    if (
        toolKind !== 'Delete' &&
        [input.filePath, input.sourcePath].every(
            (target: string): boolean =>
                new ConfigRepairAccess().isRepairFile(new RepoRootFinder().resolveRepoRoot(cwd), target) ||
                isRootManifest(target) ||
                new HomeConfigService().isHomeConfigPath(target),
        )
    )
        return null;
    const loaded = loadAndValidate(cwd);
    if (loaded.configPath === null)
        return new BlockedResult(
            CONFIG_MISSING_REPORT +
                guardMatrixPointer(writeGuardMatrixDoc(new RepoRootFinder().resolveRepoRoot(cwd))),
            L0_FAULT_CONFIG_MISSING,
        );
    // A file checked out on a `/hotfix/` branch runs no edit-time code rule, matching `hotfix-ci` (compile +
    // tests only; issue #1371). The branch is the one in the tree that OWNS the file, never the session's.
    const owner = new TargetTreeResolver().resolve(input.filePath, path.dirname(loaded.configPath));
    if (new HotfixCheckout().isHotfix(owner.root)) return null;
    // Codex only: a file in a registered worktree has its match-rule owner globs judged against THAT
    // worktree's root. Policy is still the coordinator's `loaded`; null (Claude Code, or no registered
    // worktree) keeps every path exactly as it was.
    const matchRuleOwnerPath = MATCH_RULE_OWNER_PATH.resolve(aiType, input.filePath, path.dirname(loaded.configPath));
    return new HookFileEvaluation().evaluate(
        toolKind,
        input,
        loaded,
        new SourceHookRules().load(loaded, matchRuleOwnerPath),
    );
}
