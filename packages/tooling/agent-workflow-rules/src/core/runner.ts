import { TargetExperimentPolicy } from './target-experiment-policy';
import { runRuleCheck, runEditRules, runFileRules, runBashRules } from '@webpieces/hook-runtime';
import * as path from 'path';

import {
    loadAndValidate,
    LoadedConfig,
    ConfigRepairAccess,
    RulePackRegistry,
    WebpiecesRulesConfig,
    isHookGuard,
    HomeConfigService,
    RepoRootFinder,
    seedEntryForRule,
    CONFIG_FILENAME,
    renderRuleFailForAi,
} from '@webpieces/rules-config';

import { buildContexts, buildBashContext } from '@webpieces/hook-runtime';
import { DeleteScopedRules } from '@webpieces/hook-runtime';
import { VersionSyncGuard } from './version-sync';
import { EffectiveTree, EffectiveTreeResolver } from '@webpieces/hook-runtime';
import { GovernedPath, TargetTreeResolver } from '@webpieces/hook-runtime';
import { bashGovernedPath, filterByExcludedPaths } from '@webpieces/hook-runtime';
import { ExcludedPathEscapeHint } from './excluded-path-escape';
import { gitFromSubdirBlock } from './force-to-root';
import { loadKeylessBashRules } from './load-rules';
import { WorkflowHookRules } from './workflow-hook-rules';
import { missingDirectoryBlock } from './missing-directory';
import { branchStateHangTimeout, maybeRefreshMainSync } from './main-sync-timeout';
import { logGuardDecision, logL1Decision, GuardDecision, branchForLog, MatrixRef, Verdict, MATRIX_L0_ALLOW, MATRIX_L2_UNROWED } from './decision-log';
import { toError } from '@webpieces/tooling-common/to-error';
import { formatReport, READ_SUBJECT, BASH_SUBJECT } from '@webpieces/hook-runtime';
import { ReadOnlyInspectionScan } from './read-only-inspection';
import { L0_CURE_ALLOW_JS, isAllowed } from '../bin/shim';
import { isRootManifest } from '@webpieces/hook-runtime';
import { AiType } from '@webpieces/hook-runtime';
import { L0_FAULT_CONFIG_MISSING, L0_FAULT_CONFIG_OUT_OF_SYNC, L0_FAULT_NONE } from '@webpieces/rules-config';
import { CONFIG_MISSING_REPORT, CONFIG_OUT_OF_SYNC_HEADER } from '@webpieces/rules-config';
import { writeGuardMatrixDoc, guardMatrixPointer } from './l0-matrix';
import { L1Classification, firstMatchingL1Row, L1_PRESTAGE_ROW } from './l1-rows';
import { withLocationMatrixPointer } from './l1-matrix-doc';
import { ToolKind, NormalizedToolInput, BlockedResult, HookMode, Rule, Violation, RuleGroup, EditContext, FileContext, BashContext } from '@webpieces/hook-runtime';
import { RuleFailError } from '@webpieces/rules-config';
import { InformAiError } from '@webpieces/tooling-common';

// Restrict loaded rules to the category this hook invocation runs. The two split hooks each pass a
// disjoint category ('rules' = code-style, 'guards' = the hookGuards section); 'all' runs both (the
// openclaw plugin adapter, a single before_tool_call hook). isHookGuard is the shared classifier in
// @webpieces/rules-config.
// isHookGuard is asked about the rule's CONFIG KEY, never its name. Since the collapse those differ
// for every class behind a policy key — `feature-branch-guard` is a rule NAME whose key is
// `branch-state-guard` — and asking about the name would classify all eight collapsed guards as
// code-style rules, i.e. run them in the wrong hook and never in the guards hook at all.
// webpieces-disable no-function-outside-class -- existing stateless module helper moved intact with its callers; ownership extraction preserves its functional API
function filterByMode(rules: readonly Rule[], mode: HookMode, registry: RulePackRegistry): readonly Rule[] {
    if (mode === 'all') return rules;
    if (mode === 'guards') return rules.filter((r: Rule): boolean => isHookGuard(r.configKey, registry));
    return rules.filter((r: Rule): boolean => !isHookGuard(r.configKey, registry));
}

// The cwd a command actually runs from, after its own leading `cd`/`pushd` run. Thin delegate kept
// for the callers (and specs) that only need the directory; the full tree classification — primary
// clone vs linked worktree vs nested clone vs outside any repo — is EffectiveTreeResolver.resolve().
// webpieces-disable no-function-outside-class -- sibling of the module-scope runner helpers; the whole file is functions and a lone class here would break its shape
export function effectiveBashCwd(command: string, cwd: string): string {
    return new EffectiveTreeResolver().effectiveCwd(command, cwd);
}

// A git or gh invocation anywhere in the command (start, or after a ;/&&/|| separator or pipe).
const GIT_OR_GH_RE = /(?:^|[;&|]\s*)(?:git|gh)\b/;
// webpieces-disable no-function-outside-class -- existing stateless module helper moved intact with its callers; ownership extraction preserves its functional API
export function isGitOrGhCommand(command: string): boolean {
    return GIT_OR_GH_RE.test(command);
}

// Fault C (webpieces.config.json missing) — the deny text lives in ./l0-matrix beside the rest of the
// L0 fault table, so the message and the allowlist can never prescribe different cures. `cwd` is used
// only to drop the matrix doc where the AI can read it (the config root does not exist yet here).
//
// THE ALLOWLIST ESCAPE IS THE CALLER'S (moved out 2026-09-01): behind an optional `command` it could
// not see the harness, so the gated half of the list was unreachable under C while
// CONFIG_MISSING_REPORT promised it. See l0FaultAllows. This has one job now: build the block.
// webpieces-disable no-function-outside-class -- sibling of the module-scope runner helpers; the whole file is functions and a lone class here would break its shape
function configMissingBlock(cwd: string): BlockedResult {
    const root = new RepoRootFinder().resolveRepoRoot(cwd);
    // Stamped with its L0 letter so the block is greppable as fault C wherever it is recorded — the
    // adapter carries it to the audit line rather than re-deriving it from the report text.
    return new BlockedResult(CONFIG_MISSING_REPORT + guardMatrixPointer(writeGuardMatrixDoc(root)), L0_FAULT_CONFIG_MISSING);
}

// webpieces-disable no-function-outside-class -- existing stateless module helper moved intact with its callers; ownership extraction preserves its functional API
export function run(
    toolKind: ToolKind,
    input: NormalizedToolInput,
    cwd: string,
    mode: HookMode = 'all',
): BlockedResult | null {
    return runInternal(toolKind, input, cwd, mode);
}

// The pre-config pass: an edit whose every path — BOTH sides of a Move — is a repair file, a root
// manifest or the home config. Checking the source is what stops a rename of ordinary code ONTO a
// recovery file from deleting that code with nothing judging it (#1448).
// webpieces-disable no-function-outside-class -- sibling of runInternal in this module-scope runner
function isPreConfigRecoveryEdit(toolKind: ToolKind, input: NormalizedToolInput, cwd: string): boolean {
    if (toolKind === 'Delete') return false;
    const root = new RepoRootFinder().resolveRepoRoot(cwd);
    return [input.filePath, input.sourcePath].every(
        (target: string): boolean =>
            new ConfigRepairAccess().isRepairFile(root, target) ||
            isRootManifest(target) ||
            new HomeConfigService().isHomeConfigPath(target),
    );
}

// webpieces-disable no-function-outside-class -- existing stateless module helper moved intact with its callers; ownership extraction preserves its functional API
function runInternal(
    toolKind: ToolKind,
    input: NormalizedToolInput,
    cwd: string,
    mode: HookMode,
): BlockedResult | null {
    if (isPreConfigRecoveryEdit(toolKind, input, cwd)) return null;
    const loaded = loadAndValidate(cwd);
    if (loaded.configPath === null) return configMissingBlock(cwd);

    const workspaceRoot = path.dirname(loaded.configPath);

    // Always allow edits to webpieces.config.json — it's the fix target when out of sync — and the same
    // PASS for the machine-local `~/.webpieces/config.json` (a bad key there fails a `wp-*` command with
    // an instruction to edit it, so blocking the edit would wedge the agent inside the failure) and for
    // the two ROOT MANIFESTS a pin lives in — L1 row 8 PROMISED that edit and its cure IS it.
    // isRootManifest, never a basename: this returns EARLY, so basename would unrule every package.json
    // in the repo. It admits any tree's root (the config sits beside it), which is what a worktree's own
    // cure needs. IN PLACE ONLY: a Move onto one of these still deletes its source, which is judged (#1448).
    if (
        input.sourcePath === input.filePath &&
        (path.resolve(input.filePath) === path.resolve(loaded.configPath) ||
            isRootManifest(input.filePath) ||
            new HomeConfigService().isHomeConfigPath(input.filePath))
    )
        return null;

    // Built-in/custom rules PLUS the client-authored match-rules (content guards). Match-rules run only
    // in the file-edit path (they are code-style, so filterByMode keeps them out of the bash/guards path).
    const target = new TargetTreeResolver().resolve(input.filePath, workspaceRoot);
    if (
        input.sourcePath === input.filePath &&
        path.resolve(input.filePath) === path.join(target.root, 'webpieces.config.json')
    )
        return null;
    if (target.kind !== 'foreign') new TargetExperimentPolicy().apply(loaded, target.root);
    const allRules = [...new WorkflowHookRules().load(loaded).rules];
    const modeRules = filterByMode(allRules, mode, loaded.ruleRegistry);
    if (modeRules.length === 0) return null;

    // Suppress enforcement for files under this category's excludePaths (e.g. vendored repos under
    // repositories/**). Exclusion is all-or-nothing per category, so an excluded file drops the whole
    // rule set and is fully hands-off — no violations AND no config-sync nag on those files.
    const governed = new TargetTreeResolver().governedPath(input.filePath, workspaceRoot);
    const relativePath = governed.relativePath;
    const rules = new DeleteScopedRules().narrow(
        toolKind,
        filterByExcludedPaths(modeRules, governed, loaded.excludePaths),
    );
    if (rules.length === 0) return null;

    const contexts = buildContexts(toolKind, input, workspaceRoot, governed);

    const editGroups = runEditRules(rules, contexts.editContexts);
    const fileGroups = runFileRules(rules, contexts.fileContext);
    const allGroups = [...editGroups, ...fileGroups];

    if (allGroups.length === 0) return null;

    const report = formatReport(relativePath, allGroups);
    return new BlockedResult(report);
}

// SINGLETON, deliberately: WebpiecesVersions memoizes per root, and the same two roots are asked for on
// every Bash call. A fresh instance per call would spawn `git worktree list` and re-read two manifests
// on the hook's blocking path each time.
const VERSION_SYNC = new VersionSyncGuard();

// There is deliberately NO agent parameter. It existed only for CoordinatorWorktreeGuard, which asked
// WHO was calling; that guard is gone and its replacement asks WHICH TREE the command acts on. Agent
// identity was measured untrustworthy for that question anyway — a worktree-isolated agent auto-reaped
// at a turn boundary silently resumes with its cwd on the primary clone — so a guard must never infer
// a tree from who is asking.
// webpieces-disable no-function-outside-class -- sibling of run()/runRead() in this module; the whole runner is module-scope functions and a lone class for this one entry point would break the file's shape
export function runBash(command: string, cwd: string, mode: HookMode, aiType: AiType): BlockedResult | null {
    return runBashInternal(command, cwd, mode, aiType);
}

// The name of the ONLY rule permitted to block a Read. Reads are the highest-blast-radius tool
// there is, so this path is an explicit single-rule allowlist rather than the general rule loop.
const READ_SCOPED_GUARDS: ReadonlySet<string> = new Set(['read-stale-guard']);

/**
 * The Read path. Deliberately NOT `run()`:
 *
 *  - NO config-sync check. A rule present in code but missing from webpieces.config.json blocks
 *    every Write/Edit/Bash by design — but applying that to Read would mean an upgrade that adds
 *    any new rule instantly blocks the agent from reading the very config file it must edit to fix
 *    it. Reads must never carry that failure mode.
 *  - NO general rule loop. Only READ_SCOPED_GUARDS run, so no code-style rule can ever see a Read.
 *  - Fails OPEN everywhere, including on a thrown rule (the caller catches and allows).
 *
 * Returns null (allow) unless the one guard fires.
 */
// webpieces-disable no-function-outside-class -- sibling of run()/runBash() in this module; the whole runner is module-scope functions and a lone class for this one entry point would break the file's shape
export function runRead(
    filePath: string,
    cwd: string,
    mode: HookMode = 'all',
): BlockedResult | null {
    // Code-style mode has nothing to say about a read.
    if (mode === 'rules') return null;

    let loaded: LoadedConfig;
    // eslint-disable-next-line @webpieces/no-unmanaged-exceptions -- broken configuration must remain readable without enabling any mutating policy
    try {
        loaded = loadAndValidate(cwd);
    // webpieces-disable no-any-unknown -- external JSON or runtime exports are validated before policy execution
    } catch (err: unknown) {
        const error = toError(err);
        if (error instanceof InformAiError) return null;
        throw error;
    }
    // No config → nothing to enforce. Unlike the edit path we do NOT block: an unconfigured repo
    // must still be readable.
    if (loaded.configPath === null) return null;

    const workspaceRoot = path.dirname(loaded.configPath);

    // Same git-repo-boundary governance as bash, through the SAME resolver: a read inside a different
    // clone is out of scope. (No command to parse here, so the shell cwd IS the effective cwd.)
    if (new EffectiveTreeResolver().resolve('', cwd, workspaceRoot).kind === 'foreign') return null;

    const governed = new TargetTreeResolver().governedPath(filePath, workspaceRoot);
    const relativePath = governed.relativePath;
    const all = new WorkflowHookRules().load(loaded).rules;
    const rules = filterByExcludedPaths(
        all.filter((r: Rule): boolean => READ_SCOPED_GUARDS.has(r.name)),
        governed,
        loaded.excludePaths,
    );
    if (rules.length === 0) return null;

    const ctx = new FileContext('Read', filePath, relativePath, workspaceRoot, null, 0, 0, 0, 0);
    const groups = runFileRules(rules, ctx);
    if (groups.length === 0) return null;

    return new BlockedResult(formatReport(relativePath, groups, READ_SUBJECT));
}

// L0 cure bypass — every command on THE L0 allowlist passes here, ahead of any config load. A
// webpieces.config.json that is ahead of the installed validator (new rule tokens the published
// binary doesn't know yet) makes loadAndValidate() throw and would deny `pnpm install` — the very
// command that updates the validator (deadlock).
//
// This used to test INSTALLER_ALLOW_JS alone, which made the config faults (C = config missing,
// Y = config out of sync) accept a bare `pnpm install` while denying `rm -rf node_modules && pnpm
// install` — the one cure that works when node_modules is CORRUPT rather than merely stale. Same
// intent, opposite verdict, for no reason anyone recorded. Each alternative is still anchored at both
// ends, so `pnpm install && rm -rf /` still falls to the guards.
//
// It tests the CURE subset (L0_CURE_ALLOW_JS), not the whole list, and the distinction matters here
// and nowhere else: this call site runs BEFORE any fault has been established, so whatever it accepts
// is waved past the L1 guards on a perfectly healthy repo too. A repair command has to be waved past —
// it runs before the config can be loaded at all. Read-only ORIENTATION does not: it fixes nothing, and
// letting `git status` through here would delete force-to-root as a side effect of adding `pwd`. Under
// an actual fault, l0FaultAllows() below consults the WHOLE list.
// webpieces-disable no-function-outside-class -- sibling of the module-scope runner helpers; the whole file is functions and a lone class here would break its shape
function isL0CureCommand(command: string): boolean {
    return L0_CURE_ALLOW_JS.test(command.trim());
}

// The FULL L0 list, asked only where this file has actually detected an L0 fault (C = config missing,
// Y = config out of sync). D/X/U/K are decided in the shim, which greps the same union.
// IT ASKS `isAllowed()`, not a regex: that is the ONE question both halves of L0 ask, and the only
// place harness-gated entries are consulted. Testing `L0_ALLOW_JS` directly (which is what this did)
// dropped the Codex read under C and Y while D/X/U/K honoured it — a per-fault carve-out again.
// webpieces-disable no-function-outside-class -- sibling of the module-scope runner helpers; the whole file is functions and a lone class here would break its shape
function l0FaultAllows(command: string, aiType: AiType): boolean {
    return isAllowed('Bash', command.trim(), '', aiType) !== null;
}

// The L0 cure bypass's audit line. Anchored at the repo root that owns `.webpieces` — RepoRootFinder
// (config-walk-up first, then git toplevel) is the authority for that, and it is correct in a linked
// worktree because each worktree checks out its own webpieces.config.json. This runs BEFORE
// loadAndValidate, which is why it resolves the root itself rather than using workspaceRoot.
// webpieces-disable no-function-outside-class -- sibling of the module-scope runner helpers; the whole file is functions and a lone class here would break its shape
function logL0CureBypass(command: string, cwd: string): void {
    const root = new RepoRootFinder().resolveRepoRoot(cwd);
    logGuardDecision(root, new GuardDecision('-', 'Bash', command, branchForLog(root), 'ALLOW', 'L0 cure bypass (always allowed)', '-', L0_FAULT_NONE, MATRIX_L0_ALLOW));
}

/**
 * Load the config for the bash path — but do NOT let an unloadable config trap the tools needed to
 * repair it.
 *
 * loadAndValidate throws an InformAiError when webpieces.config.json is unparseable (a real syntax
 * error, or leftover `<<<<<<< HEAD` markers mid-merge) or fails validation. That throw propagates to
 * the hook adapter, which fails CLOSED and denies the command — correct for work, since a config that
 * did not load means no guards ran. But it denied `cat`/`grep`/`sed -n` on webpieces.config.json too,
 * i.e. it blocked the only way to see the problem it was reporting. Observed live, twice.
 *
 * So: on a load failure, a provably-inert INSPECTION command is allowed through (returns null, "no
 * block"), matching the escape hatch every other layer already grants this file. Everything else —
 * every write, every git/gh command, every build — still hits the same hard failure as before. The
 * bypass cannot be widened by accident; see ReadOnlyInspectionScan for how narrow "inert" is.
 *
 * Returns the loaded config, or null meaning "allow this command without guards".
 */
// webpieces-disable no-function-outside-class -- sibling of the module-scope runner helpers; the whole file is functions and a lone class here would break its shape
function loadConfigOrAllowInspection(command: string, cwd: string): LoadedConfig | null {
    // eslint-disable-next-line @webpieces/no-unmanaged-exceptions -- rethrown unchanged unless the command is provably inert
    try {
        return loadAndValidate(cwd);
    // webpieces-disable no-any-unknown -- external JSON or runtime exports are validated before policy execution
    } catch (err: unknown) {
        const error = toError(err);
        if (error instanceof InformAiError && new ReadOnlyInspectionScan().isReadOnlyInspection(command)) {
            return null;
        }
        throw error;
    }
}

// Version skew: this worktree pins a different @webpieces than the MAIN tree that governs it. The guard
// hooks are absolute, so the main tree's binary judges every tree — which is fine until the two trees
// disagree about which release that should be. L1 row 8; guards/L1-location.md carries the table.
// webpieces-disable no-function-outside-class -- sibling of the other module-scope runner helpers; the whole file is functions and a lone class here would break its shape
function versionSkewBlock(command: string, tree: EffectiveTree, aiType: AiType): BlockedResult | null {
    const report = VERSION_SYNC.block(command, tree, aiType);
    return report === null ? null : new BlockedResult(report);
}

// Where the command lands in L1's five dimensions (K/A/R/G/P). The ONE place the runner's view of the
// world is translated into the matrix's vocabulary — see L1Classification.forEnforcement for why
// TreeKind 'outside' currently classifies as `p`.
// webpieces-disable no-function-outside-class -- sibling of the other module-scope runner helpers; the whole file is functions and a lone class here would break its shape
function l1Classify(command: string, tree: EffectiveTree): L1Classification {
    return L1Classification.forEnforcement(
        tree.kind,
        VERSION_SYNC.skewed(tree),
        new ReadOnlyInspectionScan().isReadOnlyInspection(command),
        isGitOrGhCommand(command),
        path.resolve(tree.effectiveCwd) === path.resolve(tree.root),
    );
}

// The structural L1 blocks, in order: the misplaced-`cd` PRE-STAGE, then version skew (row 8), then
// force-to-root (row 5). None is a configurable rule — they are decided from the command text, the
// resolved tree and the caller, so they run as one step here rather than as three near-identical
// stanzas in runBashInternal.
//
// For the two TREE-BASED blocks the ORDER and the CHOICE are not written here: they come from L1_ROWS
// (l1-rows.ts), the same array guards/L1-location.md is rendered from. Classify, take the first
// matching row, dispatch on its blockId — so a row deleted from the array is a block that stops firing,
// and the doc cannot describe a table the guard does not consult. The two report builders below still
// own their own predicates and their deny strings; l1-matrix.spec.ts asserts the row lookup and those
// predicates agree.
//
// misplacedCdBlock is deliberately OUTSIDE that lookup, and runs ahead of it, for the reason its own
// docblock gives: it decides from command TEXT, before a tree has been resolved, and the other two
// reason FROM the resolved tree. Classifying it would mean asking L1_ROWS a question whose answer the
// classification itself depends on. It is the same shape as L2's `bareCheckoutOfMain` pre-stage. It is
// therefore ROW 0 — "pre-stage, decided from command text" — rather than a row among 1-6, which keeps
// it IN the table (the drift this table exists to prevent) without pretending it is classified over the
// same five dimensions. `L1_PRESTAGE_ROW` is the number the doc prints and `row=` logs, so the two join.
//
// THIS FUNCTION IS THE ONE PLACE L1 REPORTS. It is the only scope holding the classification, the
// matched row, the resolved tree and the agent at once — so logging here, BEFORE the early return,
// is what finally records the outcomes that were previously invisible: the exempt row and the three
// hand-downs wrote nothing at all, which is why "L1 had no objection" could not be observed and
// "show me every L1 decision" had no answer. The three block helpers no longer log for themselves —
// and, for the same reason, none of them knows about the matrix POINTER either: every deny is stamped
// with it HERE, from the same scope and the same row number, so deny and log line cannot disagree.
// webpieces-disable no-function-outside-class -- sibling of the other module-scope runner helpers; the whole file is functions and a lone class here would break its shape
function l1LocationBlock(command: string, tree: EffectiveTree, aiType: AiType): BlockedResult | null {
    const misplacedCd = misplacedCdBlock(command, tree);
    if (misplacedCd !== null) {
        logL1(tree, command, 'BLOCK_AI_CURE', L1_PRESTAGE_ROW, 'cd-must-be-first', 'cd not leading/literal');
        return withLocationMatrixPointer(misplacedCd, tree.root, L1_PRESTAGE_ROW);
    }

    const row = firstMatchingL1Row(l1Classify(command, tree));
    const rowNum = String(row.num);
    if (row.blockId === null) {
        // ALLOW_EXEMPT stops here; ALLOW means "no objection, handed down to L2". Recording the
        // difference is the point — see Verdict. Neither claims the call RAN: the other parallel hook
        // may still have denied it.
        logL1(tree, command, row.action.kind === 'exempt' ? 'ALLOW_EXEMPT' : 'ALLOW', rowNum, '-', row.why);
        return null;
    }
    logL1(tree, command, 'BLOCK_AI_CURE', rowNum, row.blockId, row.why);
    if (row.blockId === 'missing-directory') return withLocationMatrixPointer(missingDirectoryBlock(command, tree), tree.root, rowNum);
    if (row.blockId === 'trinary-version-skew') return withLocationMatrixPointer(versionSkewBlock(command, tree, aiType), tree.root, rowNum);
    return withLocationMatrixPointer(gitFromSubdirBlock(command, tree, isGitOrGhCommand(command)), tree.root, rowNum);
}

// One L1 line, into L1's OWN stream. `row` is the number the generated doc prints, so a reader who sees
// `row=5` can open the L1 matrix at row 5 — the deny for that same call names it by absolute path.
// eslint-disable-next-line @typescript-eslint/max-params -- the six fields of one log line, and a class here would break this file's shape
// webpieces-disable no-function-outside-class -- sibling of the module-scope runner helpers; the whole file is functions
function logL1(tree: EffectiveTree, command: string, verdict: Verdict, row: string, rule: string, why: string): void {
    logL1Decision(tree.root, new GuardDecision(
        rule, 'Bash', command, branchForLog(tree.root), verdict, why, '-', L0_FAULT_NONE, new MatrixRef('L1', row),
    ));
}

/**
 * ONE legal shape for relocating a command: `cd <literal path> && <work>`. Anything else — a `cd` after
 * another command or after a `VAR=…` assignment, or a `cd "$DIR"` the guard cannot expand — is refused
 * here instead of being silently judged from the shell cwd.
 *
 * This changes no verdict: every command it refuses was ALREADY judged from the shell cwd, so nothing
 * it blocks was previously being allowed on the strength of its `cd`. What changes is that the agent
 * finds out. Two PRs of increasingly precise near-miss wording (#596, #597) still left the fact in a
 * paragraph appended to an unrelated block; the rule is simpler stated as a rule.
 *
 * FIRST in the L1 chain deliberately. version skew and force-to-root both reason from the
 * resolved tree, and if the `cd` did not resolve, that tree is not the one the agent thinks they are
 * in — so their remedies would be steering from a location the command does not actually run in.
 */
// webpieces-disable no-function-outside-class -- sibling of the other module-scope runner helpers; the whole runner is module-scope functions
function misplacedCdBlock(command: string, tree: EffectiveTree): BlockedResult | null {
    const reason = new EffectiveTreeResolver().misplacedCd(command);
    if (reason === null) return null;
    const report =
        `❌ A \`cd\` must come FIRST in the command, with a LITERAL path.\n` +
        `   Why this one was rejected: ${reason}.\n` +
        `   \`cd <literal path> && <work>\` is the ONE shape that moves where webpieces judges a command.\n` +
        `   Any other \`cd\` cannot be resolved, so the command would be judged against ${tree.root}\n` +
        `   — not where you think it runs. That used to happen silently; this block is that silence, spoken.\n` +
        `   Fix Option 1: put the \`cd\` first, literal path, SAME command:  cd /abs/path && <the rest>\n` +
        `   Fix Option 2: drop the \`cd\` — ${tree.root} is where the command is judged anyway.\n` +
        `   Fix Option 3: if the SECOND \`cd\` was there to point a tool at a directory, use that tool's own\n` +
        `                 directory flag instead — \`git -C <dir>\`, \`tar -C <dir>\`, \`npm --prefix <dir>\`,\n` +
        `                 \`npm pack --pack-destination <dir>\`, \`pnpm --dir <dir>\`. One \`cd\`, same result.\n` +
        `                 ONLY for a dir INSIDE this tree. \`git -C <another tree>\` is REFUSED to a subagent,\n` +
        `                 and is never the cure for a version skew — for that, tell the MAIN agent.\n` +
        `   Fix Option 4: split it — run the work in one call, the \`cd\` in another (a \`cd\` alone still\n` +
        `                 moves nothing the guards judge; see EffectiveTree on why cwd cannot be assumed).`;
    return new BlockedResult(report);
}

/**
 * The KEYLESS bash guards, deliberately kept OUT of the config-driven rule set. They have no
 * webpieces.config.json entry at all, so passing them through checkConfigSync would make every
 * consumer's next Bash call a fault-Y block ("this rule has no entry") for a feature nobody opted into
 * — which is exactly what whole-repo-build-guard did on its first release. All of them act
 * unconditionally (whole-repo-build-guard's machine-local opt-in was ended by a human on issue #1494).
 * They still honour excludePaths, and they do not run in `rules` mode (code-style-only hook).
 */
// webpieces-disable no-function-outside-class -- sibling of the module-scope runner helpers; the whole file is functions and a lone class here would break its shape
function keylessBashRules(loaded: LoadedConfig, mode: HookMode, governed: GovernedPath): readonly Rule[] {
    if (mode === 'rules') return [];
    return filterByExcludedPaths(
        loadKeylessBashRules(loaded.prGate.buildCommand, loaded.commands.startWork), governed, loaded.excludePaths,
    );
}

// webpieces-disable no-function-outside-class -- sibling of run()/runBash() in this module; the whole runner is module-scope functions and a lone class for this one entry point would break the file's shape
function runBashInternal(
    command: string,
    cwd: string,
    mode: HookMode,
    aiType: AiType,
): BlockedResult | null {
    if (isL0CureCommand(command)) {
        logL0CureBypass(command, cwd);
        return null;
    }

    const loaded = loadConfigOrAllowInspection(command, cwd);
    // null = the config would not load AND this command only inspects → allow, see the helper.
    if (loaded === null) return null;
    if (loaded.configPath === null)
        return l0FaultAllows(command, aiType) ? null : configMissingBlock(cwd);

    const workspaceRoot = path.dirname(loaded.configPath);

    // WHICH TREE does this command act on? Not the shell's cwd: a `cd` OUT of the workspace is reset
    // by the harness and one INSIDE it persists, so neither can be assumed (see EffectiveTree).
    // ONE resolver answers this for the guards AND for force-to-root below, so the two can never
    // disagree about which tree you are in.
    const tree = new EffectiveTreeResolver().resolve(command, cwd, workspaceRoot);

    if (allowForeignTree(command, tree, workspaceRoot)) return null;

    // Honour excludePaths on the bash path too (not just Read/Edit): a command whose effective
    // cwd sits under an excluded tree (e.g. repositories/**) drops the whole guard set — matching how
    // runInternal/runRead treat file paths. The relative path is '' when there is no `cd` (root), which
    // matches no exclusion glob, so a plain command at the repo root is unaffected.
    const governedCwd = bashGovernedPath(tree, workspaceRoot);
    new TargetExperimentPolicy().apply(loaded, tree.root);
    const rules = filterByExcludedPaths(
        filterByMode(new WorkflowHookRules().load(loaded).rules, mode, loaded.ruleRegistry),
        governedCwd,
        loaded.excludePaths,
    );
    const keyless = keylessBashRules(loaded, mode, governedCwd);
    if (rules.length === 0 && keyless.length === 0) return null;

    const locationBlock = l1LocationBlock(command, tree, aiType);
    if (locationBlock) return locationBlock;

    // Keep the feature-branch-guard cache warm on EVERY command (not just Write/Edit): the AI runs
    // far more bash than edits, so refreshing here means the guard's next file-edit check reads a
    // fresh status. Detached + fire-and-forget — never blocks the command. Only when the guard is
    // loaded (guards/all mode) and enabled, so a project that opted out never triggers git fetches.
    // Keyed on the JUDGED tree, so a worktree's cache is refreshed rather than the primary clone's.
    maybeRefreshMainSync(rules, tree.root, branchStateHangTimeout(loaded.rulesConfig));

    const groups = runBashRules([...rules, ...keyless], buildBashContext(command, tree));
    return bashPolicyResult(command, tree, loaded, groups);
}

// The bash report's subject line. It used to be the literal string `<bash>`, which told the agent
// nothing; the command itself is what was blocked, so name it — truncated, because a heredoc-bearing
// command can run to thousands of characters and the violation lines already carry the detail.
// webpieces-disable no-function-outside-class -- sibling of the module-scope runner helpers; the whole file is functions and a lone class here would break its shape
function commandLabel(command: string): string {
    const oneLine = command.replace(/\s+/g, ' ').trim();
    const MAX = 100;
    return oneLine.length <= MAX ? oneLine : oneLine.slice(0, MAX) + '…';
}

// When a push/PR block fires AND the config exempts vendored/nested trees, surface the escape hatch the
// AI cannot otherwise discover: git/gh run UNGUARDED inside those trees if it cd's there first (each is
// governed by its own repo, not this one). Scoped to pr-creation-or-push-guard — for the other guards
// "cd into an exempt tree" is not the remedy — and emitted only when such trees are actually configured,
// so a repo without exemptions never sees the noise.
//
// The hint MUST state the precondition, not just the remedy. "cd into it first" is true only for a
// LITERAL cd at the FRONT of the same command; `D=…; cd "$D"; git push` lands in the identical
// directory and does NOT relocate the verdict. That used to be silent, then a near-miss paragraph
// appended here; it is now misplacedCdBlock, which refuses the command outright — so by the time this
// footer is reached, any `cd` in the command is already known to be leading and literal. The wording
// still states the shape, because this is where an agent LEARNS it, before writing the next command.
// webpieces-disable no-function-outside-class -- sibling of the module-scope runner helpers; the whole file is functions and a lone class here would break its shape
function exemptTreesHint(groups: readonly RuleGroup[], exemptGuards: readonly string[]): string {
    if (exemptGuards.length === 0) return '';
    if (!groups.some((g: RuleGroup): boolean => g.ruleName === 'pr-creation-or-push-guard'))
        return '';

    return (
        `\n\nℹ️  Working in a nested repo under one of these exempt trees (${exemptGuards.join(', ')})? ` +
        `Put a LITERAL \`cd\` at the FRONT of the SAME command — \`cd /abs/path/to/repo && git push\` — and git/gh ` +
        `run normally there: the webpieces guards do NOT govern them (each is its own repo).` +
        `\n   \`cd <literal path> && <work>\` is the ONE shape that moves where a command is judged. A \`cd\` ` +
        `anywhere else in the line, or a non-literal target like \`cd "$DIR"\`, is refused outright rather than ` +
        `judged from somewhere you did not intend.`
    );
}

// webpieces-disable no-function-outside-class -- runner result assembly is a pure orchestration helper
function bashPolicyResult(command: string, tree: EffectiveTree, loaded: LoadedConfig, groups: readonly RuleGroup[]): BlockedResult | null {
    const workspaceRoot = path.dirname(loaded.configPath!);
    if (groups.length === 0) {
        // Record the ALLOW only for git/gh commands — the operations the bash guards actually reason
        // about (branch create, commit, push, merge, PR). Skipping ls/cat/grep keeps the audit log
        // focused (the whole point of the log is "why did/didn't a guard fire?"). Blocks are always
        // logged below.
        if (/\b(?:git|gh)\b/.test(command)) {
            logGuardDecision(
                tree.root,
                new GuardDecision(
                    '-',
                    'Bash',
                    command,
                    branchForLog(tree.root),
                    'ALLOW',
                    'no bash-guard block',
                    '-',
                    L0_FAULT_NONE,
                    MATRIX_L2_UNROWED,
                ),
            );
        }
        return null;
    }

    const ruleNames = groups.map((g: RuleGroup): string => g.ruleName).join(',');
    logGuardDecision(
        tree.root,
        new GuardDecision(
            ruleNames,
            'Bash',
            command,
            branchForLog(tree.root),
            'BLOCK_AI_CURE',
            'bash-guard block',
            '-',
            L0_FAULT_NONE,
            MATRIX_L2_UNROWED,
        ),
    );
    const report =
        new ExcludedPathEscapeHint(workspaceRoot, tree.effectiveCwd).render(
            command,
            loaded.excludePaths,
        ) +
        formatReport(commandLabel(command), groups, BASH_SUBJECT) +
        exemptTreesHint(groups, loaded.excludePaths.paths);
    return new BlockedResult(report);
}

// webpieces-disable no-function-outside-class -- orchestration helper for the explicit foreign-repository exemption
function allowForeignTree(command: string, tree: EffectiveTree, workspaceRoot: string): boolean {
    if (tree.kind === 'foreign') {
        logGuardDecision(
            workspaceRoot,
            new GuardDecision(
                '-',
                'Bash',
                command,
                branchForLog(workspaceRoot),
                'ALLOW_EXEMPT',
                'foreign git repo (out of scope)',
                '-',
                L0_FAULT_NONE,
                new MatrixRef('L1', '1'),
            ),
        );
        return true;
    }

    return false;
}
