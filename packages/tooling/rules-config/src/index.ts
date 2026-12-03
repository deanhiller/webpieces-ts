export { ResolvedConfig, ResolvedRuleConfig, RuleOptions } from './types';

export { RuleFailError, renderRuleFailForAi, renderRuleFailForHuman } from './rule-fail-error';
// THE one representation of a cure, shared by RuleFailError (build-time) and FixHint (edit-time), plus
// the one renderer that owns the "Fix Option N:" numbering and the "(preferred)" tag.
export { Option, formatFixOptions } from './fix-option';
export { TurnOffRuleCure, LAST_RESORT_TURN_OFF_SECONDS } from './turn-off-rule-cure';
export { CliExitError } from './cli-exit-error';
export { CliUsage, CliFlag, CliArgSet, CliArgsCheck, CliArgs } from './cli-args';
export { runMain } from './run-main';

export { loadAndValidate, assertPolicyTracked, LoadedConfig, ConfigLoader } from './load-config';
// The validation-failure banner: ONE cure (edit the file), plus the marker phrases the validator
// messages embed rather than re-type.
export {
    formatConfigErrorsBanner,
    CONFIG_POLICY_DOC,
    RETIRED_KEY_MARKER,
    RETIRED_TOP_LEVEL_MARKER,
} from './config-error-banner';
export {
    findConfigFile,
    CONFIG_FILENAME,
    ConfigFile,
    ConfigParseAttempt,
    CONFIG_PARSE_ATTEMPTS,
    CONFIG_PARSE_RETRY_MILLIS,
} from './config-file';
// The PARSED-BUT-UNVALIDATED config shape. Exported for readers that walk the file generically rather
// than through the typed config (the pr-gate active-hatch dashboard section reads every rule's hatches).
export { RawConfigFile } from './config-file';
export { RepoRootFinder, INSTRUCT_AI_DIR, INSTRUCT_AI_LEAF } from './repo-root';
// The scoped `.webpieces` resolver. EVERY reader/writer of `.webpieces/...` goes through one of its two
// named methods so the call site declares whether the state is repo-wide or worktree-private.

// There is NO machine-global state root. `MachineStateHome`/`StateHome`/`WEBPIECES_STATE_HOME` and the
// `PrBodyStore` that used them are DELETED: the one artifact that needed a scope above the clone was the
// gated squash body, and GitHub holds it now (it IS the PR description). Every `.webpieces` path a
// webpieces tool writes is `{repo}/.webpieces`, resolved through `DotWebpieces` above. See
// `decisions/0005-the-pr-description-is-the-merge-body.md`.
export { AgedTreeSweeper, SweepCount, RETENTION_DAYS } from './aged-tree-sweep';
export {
    ClaudeEnv,
    claudeEnv,
    CLAUDE_PROJECT_DIR_ENV,
    CLAUDE_PROJECT_DIR_UNSET,
} from './claude-env';

// The ONE formatter for a remedy that must run in a named directory: `cd '<root>' && <command>`.
// Single-quoted so a repo path containing a space is still runnable (and still un-smuggleable).
export { atRoot } from './at-root';
export { RulesConfigDesign } from './rules-config-design';
export { DocumentDesign, isDocumentDesign, DESIGN_METADATA_KEYS } from './di';
export { ExcludePaths, isWebpiecesStateDir } from './exclude-hook-paths';
export { isPathExcluded, matchesAnyGlob } from './exclude-paths';
export { globMatches } from './glob-matches';
// Framework-applied path exclusions for a rule run (#1253): the dispatcher enters the scope, DiffScope's
// file listings honour it, so no rule filters its own files.
export { RuleFileScope, RuleFileExclusions } from './rule-file-scope';
// The machine-generated trees a line-count rule never fires on. A FLOOR, not a default value:
// `max-file-lines.excludePaths` adds to it, so configuring your own tree cannot lose it.
export { GENERATED_CODE_PATHS } from './generated-code-paths';
// THE one `no-custom-css` path exemption. Both engines that enforce the rule (the edit-time hook and the
// CI validator) consult this class, so `allowGlobs` cannot be honoured by one half and ignored by the other.
export { NoCustomCssScope, PathScopeConfig } from './no-custom-css-scope';
export {
    loadTemplate,
    writeTemplateIfMissing,
    writeTemplate,
    TemplateWriter,
} from './load-template';
// The instruct-ai docs are delivered as a SET: writing one writes the transitive closure of the docs it
// links to, so a doc and everything it points at always land together. See instruct-ai-docs.ts.
export {
    GIT_WORKFLOW_DOC,
    GitWorkflowDoc,
    InstructAiDoc,
    InstructAiDocSet,
    MergeProcessDoc,
} from './instruct-ai-docs';
export {
    MERGE_PROCESS_DOC,
    MergeProcessText,
    MergeRun,
    ReferenceMergeRun,
} from './merge-process-doc';
export { BUILD_LOG_DOC } from './build-log-doc';
export {
    validateWebpiecesConfig,
    validatePrGateSection,
    validateChecklistsSection,
    validateExcludePaths,
    validateMatchRulesSection,
    allRuleNames,
    recommendedSeedMode,
    recommendedSeedModeFor,
    seedEntryForRule,
} from './validate-config';
export { validateCommandsSection } from './commands-section-validators';
export {
    unknownKeyErrors,
    validateTopLevelKeys,
} from './config-key-rules';
export { CONFIG_DOCUMENTATION_KEY, CONFIG_DOCUMENTATION_PATH } from './config-documentation';
// The retired-key table + the no-back-compat policy it enforces. Exported so the installer can migrate
// what the errors instruct, and so consumers can enumerate retirements.
export {
    RETIRED_CONFIG_KEYS,
    RETIRED_SCOPE_KEY,
    RETIRED_SCOPE_RULE,
    isRetiredKey,
    retiredEntry,
    retiredKeyError,
    retiredKeyErrorsIn,
    retiredRuleFor,
} from './retired-config-keys';
// The MECHANICAL cure the unknown-rule error and the banner both name: strip every key no validator has a
// schema for, so cleanliness is one command rather than a judgement call made while every Bash call is
// blocked. `PRUNE_UNKNOWN_COMMAND` (constants.ts) is the single spelling of that command.
export { ConfigPruner, PruneResult, PrunedKey } from './config-pruner';
export { validateChecklistDocs } from './checklist-docs-validator';
// The OPTIONAL machine-local `~/.webpieces/config.json`: absent (the normal state for every consumer) means
// each key's declared default, silently; present means STRICT about what it understands and FORWARD-COMPATIBLE
// about what it does not. A retired key (its own retirement table), a known key of the wrong TYPE and an
// unparseable document all REJECT; a key this release simply does not recognise is IGNORED with a warning,
// because the file is machine-global and the repos reading it pin different releases — rejecting a newer
// release's key would hard-block every repo on the machine that is not yet on it. See home-config.ts.
// `isHomeConfigPath` is what grants the file its unconditional Write/Edit PASS in the hook guards, which is
// what keeps a rejection repairable. Every `experimental.*` key is an OPT-IN that defaults OFF, including
// `whole-repo-build-guard`: ON requires an explicit `true`, and there is no per-key default to export.
export {
    HomeConfig,
    HomeConfigService,
    RetiredHomeConfigKey,
    RETIRED_HOME_CONFIG_KEYS,
    HOME_CONFIG_DIR,
    HOME_CONFIG_FILE,
    HOME_EXPERIMENTAL_SECTION,
    HOME_KEY_ORPHAN_DIR_SWEEP,
    HOME_KEY_WHOLE_REPO_BUILD_GUARD,
    HOME_KEY_MAX_CONCURRENT_BUILDS,
    HOME_KEY_BUILD_QUEUE_MEMORY_GUARD,
    HOME_KEY_TURN_OFF_ALL_REVIEWERS,
    DEFAULT_MAX_CONCURRENT_BUILDS,
    HOME_KEY_DOC,
    HOME_KEY_AI_DOC,
    DOCUMENTATION_KEYS,
} from './home-config';
// The MACHINE-WIDE build ledger, `~/.webpieces/builds.log`. THE one carve-out from
// `no-machine-global-state.spec.ts`'s rule that webpieces writes only under `{repo}/.webpieces` — the
// argument is in `decisions/0006-the-build-ledger-is-machine-global.md`, and the short form is that "how
// many builds are burning this box's CPU" is a fact about the MACHINE, is not a cache of anything a
// remote owns, and cannot be answered from a per-repo file because every linked worktree has its own
// `.webpieces/` and would be blind to the sibling it is contending with. See builds-log.ts.
export {
    BuildsLog,
    BuildTicket,
    BuildTermination,
    RunningBuild,
    QueuedPlacement,
    MemoryReading,
    MemoryRowDto,
    BUILD_MEM,
    BUILD_HOLD,
    MEM_EVENT_START,
    MEM_EVENT_DONE,
    MEM_EVENT_TICK,
    BUILDS_LOG_FILE,
    BUILDS_LOCK_FILE,
    BUILD_QUEUED,
    BUILD_START,
    BUILD_DONE_SUCCESS,
    BUILD_DONE_FAIL,
    REASON_SUCCESS,
    REASON_TASKS_FAILED,
    REASON_SIGNAL,
    REASON_NOT_STARTED,
    REASON_EXIT_CODE,
    REASON_RELEASED,
    MAX_BUILDS_LOG_BYTES,
    BUILDS_LOG_GENERATIONS,
    MAX_ROW_BYTES,
    PID_START_TOLERANCE_MS,
    RELEASED_EXIT_CODE,
    ReleaseOutcome,
    RELEASE_WRITTEN,
    RELEASE_UNKNOWN,
    RELEASE_AMBIGUOUS,
    RELEASE_ALREADY_DONE,
    RELEASE_LIVE,
    RELEASE_NOT_WRITTEN,
} from './builds-log';
export type { TerminationReason } from './builds-log';
export type { ReleaseKind } from './builds-log';
// The machine-wide build QUEUE (#1474), beside the ledger it reads and for the same machine-scoped
// reason. ON only while `experimental.maxConcurrentBuilds` is set in `~/.webpieces/config.json`
// (`HomeConfig.buildQueue`); a machine that never opted in never touches any of these files.
export { BuildQueueFile, QueueEntry, QueueState, BUILD_QUEUE_FILE, BUILD_QUEUE_LOCK_FILE, NO_SWAP_BASELINE } from './build-queue-file';
export { BuildQueueView, BuildQueueSnapshot, ETA_SAMPLE_SIZE } from './build-queue-view';
export {
    BuildQueue,
    QueueRequest,
    QueueSlot,
    QUEUE_PLACE_FIFO,
    QUEUE_PLACE_HOTFIX_FIRST,
    QUEUE_PLACE_SKIP,
    BUILD_QUEUE_STATUS_FILE,
    BUILD_DETAIL_DIR,
    BUILD_DETAIL_KEEP,
    QUEUE_POLL_MS,
    QUEUE_STATUS_EVERY_MS,
    MEM_SAMPLE_EVERY_MS,
    HOLD_ROW_EVERY_MS,
    RSS_SAMPLE_EVERY_MS,
} from './build-queue';
// The queue's LIVE limits (#1482): re-read from ~/.webpieces/config.json under the queue lock on every
// decision, and the per-repo+stage memory profiles admission projects with.
export { BuildQueueLimits, QueueLimits } from './build-queue-limits';
export {
    BuildMemoryProfiles, BuildMemoryProfile, BuildMemoryProfilesDoc, ExpectedPeak, BUILD_MEMORY_FILE, BUILD_MEMORY_WINDOW,
} from './build-memory-profiles';
export type { QueuePlace } from './build-queue';
// The queue's view of MEMORY (#1477): MEM rows at every transition and once a minute while full, and the
// opt-in memory guard (`experimental.buildQueueMemoryGuard`) that holds a free slot while the box swaps.
export { BuildQueueMemory, MEMORY_GUARD_SWAP_RISE_MB } from './build-queue-memory';
// The orphan-directory sweep: the corpse an `nx g move` leaves on every clone, which git cannot remove
// because an ignored dist/ or node_modules/ outlives every tracked file under it. See orphan-dir-scan.ts
// for why the predicate is git's own `clean -Xdn` answer rather than a hand-rolled ignore walk.
export { OrphanDirScanner, OrphanCandidate } from './orphan-dir-scan';
export {
    OrphanDirArchiver,
    ArchivedOrphan,
    FailedOrphan,
    OrphanSweepResult,
    OrphanSweepManifest,
    TRASH_STATE_DIR,
    TRASH_MANIFEST_FILE,
    TRASH_RETENTION_DAYS,
} from './orphan-dir-archive';
export { OrphanDirSweeper, OrphanSweepReport } from './orphan-dir-sweep';
export {
    MatchRuleConfig,
    MatchRuleViolation,
    findMatchRuleViolations,
    isMatchRuleAllowedPath,
    compileMatchRulePatterns,
    renderMatchRuleMessage,
    DEFAULT_MATCH_RULES,
} from './match-rules-config';
export type { ConfigSection } from './sections';
export { schemaFieldNames } from './rule-schemas';
export { isHookGuard, sectionForRule } from './sections';
export { shouldSkipRule, HOTFIX_BUILD_COMMAND, HOTFIX_AUDIT_BANNER } from './skip-rule';
export { SkipRuleResult } from './skip-rule';
export { HotfixCheckout } from './hotfix-checkout';
export {
    detectBase,
    resolveBase,
    getChangedFiles,
    getFileDiff,
    getChangedLineNumbers,
    findNewMethodSignaturesInDiff,
    hasChangesInRange,
    isNewOrModified,
    DiffScope,
    DiffRange,
    ChangedFilesOptions,
} from './diff-scope';
export { AbstractRule } from './abstract-rule';
export {
    WEBPIECES_DISABLE,
    hasDisable,
    MERGE_INFO_DIR,
    MERGE_IN_PROGRESS_FILE,
    MERGE_EXPLANATION_FILE,
    PUSH_DEV_STATE_FILE,
    PRUNE_UNKNOWN_COMMAND,
    UPGRADE_SHIM_COMMAND,
} from './constants';
export { WebpiecesRulesConfig } from './WebpiecesRulesConfig';
export {
    SyncFlowGuidance,
    WP_START_UPDATE,
    WP_FINISH_UPDATE,
    WP_START_UPSERT_PR,
    WP_FINISH_UPSERT_PR,
    WP_START_PUSH_DEV,
    WP_BUILD_PUSH_DEV,
    WP_FINISH_PUSH_DEV,
} from './sync-flow-guidance';

// Mode unions + their value arrays — the single source of truth shared with code-rules.

// The `no-state-paths-in-templates` config, in its own module for the same reason no-client-creation is:
// rule-configs.ts is at its file-size cap and a rule that carries real defaults belongs beside them.

export {
    GateDefinition,
    PrGateConfig,
    DEFAULT_BUILD_COMMAND,
    LandPrConfig,
    DevDeployConfig,
    DEFAULT_DEV_BRANCH_NAMESPACE,
    DEFAULT_DEV_BRANCH,
    DEFAULT_DEV_REMOVE_NAMESPACE,
    ReviewContextEntry,
    defaultGates,
    defaultPrGateConfig,
    defaultLandPrConfig,
    defaultDevDeployConfig,
    buildPrGateConfig,
    buildLandPrConfig,
    buildDevDeployConfig,
    MERGE_MODE_AUTO,
    MERGE_MODE_NONE,
    MERGE_MODES,
} from './pr-gate-config';
export {
    ChecklistDefinition,
    ReviewerAgentPolicy,
    REVIEWER_AGENTS_PLACEHOLDER,
    DEFAULT_REVIEWER_AGENT_NAME,
    toChecklist,
    normalizeChecklistDoc,
    formatFileList,
} from './checklist-config';
export type { RawChecklistItem } from './checklist-config';
export { ChecklistValidator } from './checklist-validator';
export { ChecklistInstructionsService } from './checklist-instructions';
export {
    ReviewerInstructionsService,
    ReviewerBriefing,
    BriefedFile,
    ContextEntry,
    READ_TRUNCATION_LINES,
    ALL_DIFF_ONE_READ_LINES,
} from './reviewer-instructions';
export {
    GateTokenService,
    computeGateToken,
    gateTokenMarker,
    extractGateToken,
    verifyGateToken,
} from './gate-token';
export {
    SubagentProvenanceService,
    ReviewerEvidence,
    ReviewerContext,
    ExpectedReviewer,
    TranscriptScan,
    ProvenanceResult,
    PROVENANCE_OK,
    PROVENANCE_MISSING,
    PROVENANCE_SKIPPED,
} from './subagent-provenance';

export {
    ReviewProvenanceService,
    ReviewProvenance,
    ReviewerTranscript,
    ReviewerPaths,
    OfferedContext,
    ProvenanceWriteRequest,
    DEFAULT_RETENTION_DAYS,
} from './review-provenance';
export {
    PrSummary,
    AddressedIssue,
    PrContext,
    ChecklistResult,
    ChecklistVerdict,
    ChecklistOverride,
    ChecklistOverrideService,
    checklistOverrideService,
    CK_PASS,
    CK_WARN,
    CK_OVERRIDDEN,
    CK_ORANGE_FIXED,
    CK_ORANGE,
    CK_FAIL,
    CK_MISSING,
    CK_BAD_FORMAT,
    VERDICT_GREEN,
    VERDICT_YELLOW,
    VERDICT_ORANGE,
    VERDICT_RED,
    VERDICT_STATUSES,
    RequiredChecklist,
    ChecklistReviewContext,
    ReviewJsonService,
    prDirFor,
    summaryJsonPath,
    summaryJsonSchemaHint,
} from './review-json';

export {
    CommandsConfig,
    PushDevConfig,
    buildCommandsConfig,
    DEFAULT_UPSERT_PR_COMMAND,
    DEFAULT_MERGE_COMPLETE_COMMAND,
} from './commands-config';
export { StaleBinRemoval, StaleBinSweeper, staleBinSweeper } from './stale-bin-sweep';
export { RepoScratchDirs, SCRATCH_DIR_NAME } from './repo-scratch-dirs';
export {
    TmpScratchSweeper,
    TMP_SCRATCH_RETENTION_DAYS,
    TMP_SCRATCH_PREFIX,
} from './tmp-scratch-sweep';

export * from './hook-fault-codes';
export * from './hook-config-diagnostics';
export {
    RulePackRegistry,
    NodeRulePackModuleLoader,
    RulePackDiscovery,
    RulePackModuleLoader,
} from './rule-pack-registry';

export {
    prepareLegacyUpgrade,
    LegacyConfigDocument,
    LegacyUpgradeResult,
} from './legacy-config-upgrade';
export {
    PackPolicyDeclaration,
    SelectedPolicyPack,
    PackPolicyFilesResult,
    PackPolicyFiles,
} from './pack-policy-files';
export { RulePackSync } from './rule-pack-sync';
export { ConfigRepairAccess } from './config-repair-access';
export { ConfigRepairBootstrap } from './config-repair-probe';
export {
    ConfigRepairCure,
    ConfigRepairError,
    EditFileCure,
    RunCommandCure,
    RepositoryLayoutRepair,
} from './config-repair-error';
export { UntrackedPolicyError } from './policy-tracking';
export {
    RuleRuntimeModules,
    RuleRuntimeModuleLoader,
    NodeRuleRuntimeModuleLoader,
    RuntimeContributionGroup,
} from './rule-runtime-modules';

export { FirstPathMatch, FirstPathMatchResult, PathMatchCandidate } from './first-path-match';
// A `node` Activity Monitor names `wp-<…>` (#1483, #1493): ONE implementation for a build's processes
// (pr-gate's BuildProcessName) and an agent session's (agent-workflow-rules' wp-session-env-hook).
export { NodeProcessName, NamedNodeDir, NODE_NAME_BIN_DIR, MAX_PROCESS_NAME } from './node-process-name';
