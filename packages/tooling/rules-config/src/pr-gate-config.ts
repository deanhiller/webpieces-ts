import { BranchExperimentConfig, UxReviewConfig } from './branch-experiment';
import { BRANCH_RETENTION_ARCHIVE_TAG, BRANCH_RETENTIONS } from '@webpieces/repo-workflow-core';
import {
    ChecklistDefinition,
    DEFAULT_REVIEWER_AGENT_NAME,
    RawChecklistItem,
    REVIEWER_AGENTS_PLACEHOLDER,
    ReviewerAgentPolicy,
    ReviewerAgentTier,
    toChecklist,
} from './checklist-config';

// PrGateConfig is the "special section" for the pr-gate dashboard. It does NOT live in the
// validated `rules` map (the FieldDef schema can't express nested object arrays), but as a
// top-level `pr-gate` key in webpieces.config.json. It is built and validated by
// loadAndValidate (load-config.ts); this module holds only the data classes + defaults + toGate.

/**
 * The build the pr-gate runs when a repo configures no `commands.pr-gate.buildCommand` — and the ONE
 * definition of it, because two things now need it: the gate that RUNS it (pr-gate's BuildAffected)
 * and the guard that REFUSES a whole-monorepo build and prints it instead (ai-hook-rules'
 * whole-repo-build-guard). A second copy in either package is a message that can teach a command the
 * gate does not run.
 *
 * `--base=$(git merge-base origin/main HEAD)` — the FORK POINT, not `origin/main`: basing on
 * origin/main marks projects touched by other people's already-merged PRs as affected. The `$(…)`
 * resolves because the gate spawns with `shell: true`; the guard resolves it itself before printing,
 * so the AI is never handed a template it might paste somewhere without a shell.
 */
export const DEFAULT_BUILD_COMMAND =
    'pnpm nx affected --target=ci --base=$(git merge-base origin/main HEAD)';

export class GateDefinition {
    name: string;
    patterns: string[];
    // The warning color shown on the dashboard WHEN this gate's patterns match a changed file. Green
    // is implicit (shown when nothing matched), so it is never configured. warningColor is purely
    // visual — even 'red' never fails/blocks the PR (only the build gate can). 'yellow' = caution,
    // 'red' = louder "look here" flag (e.g. DB schema / migration changes). REQUIRED on every gate.
    warningColor: string; // 'yellow' | 'red'
    // Example/inactive gate: parsed and kept in the file (JSON has no comments) but skipped at
    // compute/render time. Other projects flip this to false and tune patterns/warningColor.
    disabled: boolean;

    constructor(name: string, patterns: string[], warningColor: string, disabled = false) {
        this.name = name;
        this.patterns = patterns;
        this.warningColor = warningColor;
        this.disabled = disabled;
    }
}

// How wp-finish-upsert-pr should try to LAND the PR once it has posted it. GitHub's auto-merge queue
// is a REPO-level setting (`allow_auto_merge`) that many orgs turn OFF as a policy control, and it
// CANNOT be forced from the client: `gh pr merge --auto` calls the enablePullRequestAutoMerge GraphQL
// mutation, which hard-errors with "Auto merge is not allowed for this repository" when the repo says
// no. So the only lever a config knob has is WHICH PATHS WE ATTEMPT — never whether the queue exists.
export const MERGE_MODE_AUTO = 'AUTO';
export const MERGE_MODE_NONE = 'NONE';
export const MERGE_MODES = [MERGE_MODE_AUTO, MERGE_MODE_NONE];

/**
 * `pr-gate.landPr` — what happens to the LOCAL branch once its PR has landed.
 *
 * A rich object rather than a bare string (the `commands.pr-gate` precedent) so the next knob about
 * landing has a home, and so the rationale can sit beside the setting as a `*Why` sibling: JSON has no
 * comments, and `<key>Why` is how this repo documents non-obvious config.
 */
/**
 * One `pr-gate.reviewContext` entry: a human label and a repo-relative path a reviewer is handed instead of
 * having to find it. Data-only (per CLAUDE.md).
 */
export class ReviewContextEntry {
    label: string;
    path: string; // repo-relative in config; resolved to absolute when written into an instructions file

    constructor(label: string, entryPath: string) {
        this.label = label;
        this.path = entryPath;
    }
}

export class LandPrConfig {
    // One of BRANCH_RETENTIONS. Defaults to 'archive-tag' — see BranchArchiver for why a tag beats
    // keeping the branch, storing a patch, or trusting the reflog.
    branchRetention: string;

    constructor(branchRetention: string = BRANCH_RETENTION_ARCHIVE_TAG) {
        this.branchRetention = branchRetention;
    }
}

// webpieces-disable no-function-outside-class -- module-level config default, matches defaultGates/defaultPrGateConfig in this file
export function defaultLandPrConfig(): LandPrConfig {
    return new LandPrConfig(BRANCH_RETENTION_ARCHIVE_TAG);
}

// The literal ref names the dev-deploy flow derives everything else from. Defaults, not policy —
// `pr-gate.devDeploy` overrides each, because a consumer whose shared environment is called `staging`
// must not be forced onto webpieces' vocabulary.
export const DEFAULT_DEV_BRANCH_NAMESPACE = 'dev-include';
export const DEFAULT_DEV_BRANCH = 'dev';
export const DEFAULT_DEV_REMOVE_NAMESPACE = 'dev-remove';

/**
 * `pr-gate.devDeploy` — where `wp-finish-push-dev` publishes the throwaway copy of a feature branch, and which
 * ref is the shared dev branch itself.
 *
 * WHY A NAMESPACE AT ALL, i.e. why the copy is not just the feature branch: the feature branch is the PR
 * head, and landing that PR ships whatever is on it. The moment a conflict between two devs has to be
 * resolved SOMEWHERE for the shared environment to build, that resolution needs a home that is not the PR
 * branch — otherwise "test it in dev" silently ships another dev's unreviewed work to production. The
 * `<branchNamespace>/<feature>` copy is that home, and it is disposable by construction.
 *
 * `devBranch` is REFUSED as a source branch (you never push the composed branch back into itself); it is
 * written by the consumer's CI only, which recomputes it from `origin/main` on every run.
 *
 * `removeNamespace` holds the `--remove` MARKER (#1395): `wp-finish-push-dev --remove` deletes the copy AND
 * pushes `<removeNamespace>/<feature>` at the `origin/main` tip. A deletion alone can only be heard by a
 * workflow's `on: delete:`, which GitHub cannot filter by branch, so every branch deletion in the repo
 * started a dev-deploy run; a PUSH to the marker is filterable (`on: push: branches: ['dev-remove/**']`).
 */
export class DevDeployConfig {
    // Literal prefix on the feature branch name: `dev-include/dean/ONE-2275`. Git refs allow slashes, and
    // nobody ever types this — the command derives it.
    branchNamespace: string;
    // The composed, CI-owned branch that actually deploys. Never a source, never pushed to by this flow.
    devBranch: string;
    // Prefix of the `--remove` marker ref: `dev-remove/dean/ONE-2275`. Carries no content — its PUSH is
    // the signal the consumer's dev workflow triggers on, and that workflow deletes it again.
    removeNamespace: string;

    constructor(
        branchNamespace: string = DEFAULT_DEV_BRANCH_NAMESPACE,
        devBranch: string = DEFAULT_DEV_BRANCH,
        removeNamespace: string = DEFAULT_DEV_REMOVE_NAMESPACE,
    ) {
        this.branchNamespace = branchNamespace;
        this.devBranch = devBranch;
        this.removeNamespace = removeNamespace;
    }

    /** `<branchNamespace>/<branch>` — the remote ref holding the disposable copy of `branch`. */
    copyRefFor(branch: string): string {
        return `${this.branchNamespace}/${branch}`;
    }

    /** The `git ls-remote --heads origin <pattern>` pattern matching every live copy. */
    copyRefGlob(): string {
        return `${this.branchNamespace}/*`;
    }

    /** `<removeNamespace>/<branch>` — the marker ref `--remove` pushes so the dev workflow rebuilds without `branch`. */
    removeMarkerRefFor(branch: string): string {
        return `${this.removeNamespace}/${branch}`;
    }
}

// webpieces-disable no-function-outside-class -- module-level config default, matches defaultGates/defaultPrGateConfig in this file
export function defaultDevDeployConfig(): DevDeployConfig {
    return new DevDeployConfig(DEFAULT_DEV_BRANCH_NAMESPACE, DEFAULT_DEV_BRANCH, DEFAULT_DEV_REMOVE_NAMESPACE);
}

export class PrGateConfig {
    uxReview?: UxReviewConfig;
    mode: string;
    /**
     * The nx-affected build gate command, shared by the two commands that can run it.
     *
     * It is NOT finish-only any more, and the change is the point. It used to run once, in
     * wp-finish-upsert-pr, which meant reviewers were spawned against a branch nobody had built — they could
     * spend a full review on code that does not compile, or on an unresolved 3-point merge.
     *
     * Now `wp-review-upsert-pr` finalizes the merge and runs this gate BEFORE briefing any reviewer, and
     * records the passing HEAD sha in the stage receipt. `wp-finish-upsert-pr` re-runs it only when HEAD has
     * moved since — so the flow gained a gate where it mattered without paying for two full builds.
     *
     * Empty string => BuildAffected falls back to DEFAULT_BUILD_COMMAND.
     */
    buildCommand: string;
    gates: GateDefinition[];
    /**
     * REQUIRED — every repo must state its policy; there is deliberately no default, because the two
     * answers are a real policy decision and guessing it either merges when a team did not want that,
     * or silently stops landing PRs on a team that relied on it.
     *
     * AUTO — wp-finish-upsert-pr LANDS the PR: squash-merge it right away when it is mergeable, else
     *   enable GitHub auto-merge so it lands when the checks pass. Both carry an explicit --subject /
     *   --body-file, which is the ONLY way main's history gets the PR title plus the compact
     *   risk/flags body — no repo setting can produce that. Requires allow_auto_merge on the repo.
     * NONE — wp-finish-upsert-pr only opens/updates the PR and stops; a human merges. NOTE the cost:
     *   a UI merge cannot use the compact body, so main's commit falls back to the repo's
     *   squash_merge_commit_title/message settings. Set squash_merge_commit_title=PR_TITLE there, or
     *   commits land as the internal "Squash merge of <branch>" subject.
     */
    mergeMode: string;
    // This repo's review checklists, straight from the `pr-gate.checklists` ARRAY in webpieces.config.json —
    // the ONLY accepted shape (`patterns` is a path-glob dispatch table and `id` the checklist's name, so both
    // are config). Every def carries {@link reviewer}. [] = no checklists. The removed `{ doc }` manifest
    // form is a hard config error; see validateChecklistsSection.
    checklists: ChecklistDefinition[];
    /**
     * The ONE agent type every checklist is reviewed by — `webpieces-reviewer` unless
     * `overrideReviewerAgent` is true, in which case `reviewerAgentName` — and `reviewerAgents`, the most such
     * subagents a round may use. The same instance is bound into every {@link checklists} entry, so a caller
     * holding only a checklist still knows what to spawn. Field-with-default because the constructor is at
     * max-params; the agent name defaults to the webpieces reviewer, exactly what a config that says nothing
     * gets, while the CAP is a required field, so the placeholder here is only ever overwritten by the real
     * number buildPrGateConfig reads.
     */
    reviewer: ReviewerAgentPolicy = new ReviewerAgentPolicy(DEFAULT_REVIEWER_AGENT_NAME, REVIEWER_AGENTS_PLACEHOLDER);
    /**
     * REQUIRED positive integer: the maximum number of complete global reviewer rounds a PR review state
     * may start. This is deliberately repository policy rather than a machine-local preference.
     */
    maxReviewerRounds!: number;
    // Whether wp-finish-upsert-pr publishes each reviewer's full `output` as ONE combined PR comment
    // (idempotently updated on every push). Defaults to true. Set false to keep the PR body-only.
    checklistComments: boolean;
    /**
     * Shared secret used to mint the server-verifiable gate token. `wp-finish-upsert-pr` writes it after
     * the automated gate passes; `wp-human-post-pr` writes the same token after explicit human attestation
     * and visibly labels review as skipped plus whether its optional local build ran. A CI check
     * recomputes it from the PR head + salt.
     *
     * Optional, defaults to '' — empty means "no token minted, no CI enforcement" (byte-identical to
     * before this field existed). This is COMMITTED, obscurity-grade: it stops unhooked teammates who
     * push + open a PR in the web UI, but is readable in-repo and therefore forgeable by a determined
     * reader. It is deliberately NOT cryptographically sound; nothing local can stop a filesystem-reading
     * agent. See RESPONSE-pr-gate-ci-enforcement / the design memo for the full tradeoff.
     */
    gateSalt: string;
    /**
     * What `wp-land-pr` (and `wp-cleanup`, which reaps the same branches) does with the LOCAL branch
     * once its PR is in main. Field-with-default rather than another positional constructor param —
     * this constructor is already at the max-params limit, and every existing `new PrGateConfig(...)`
     * call site correctly wants the default.
     */
    landPr: LandPrConfig = defaultLandPrConfig();
    /**
     * Globs whose diffs are NOT extracted into `.webpieces/pr-review/<feature>/diff/` — regenerated noise a
     * reviewer should not spend context reading (lockfiles, generated graphs). Default [].
     *
     * They are still MATCHED against checklists and still listed in the manifest, with a stub naming the
     * command that gets the real diff. Removing them from the changed-file set would read as "this file did
     * not change", which is a different and false claim.
     *
     * Fields-with-defaults rather than constructor params: that constructor is already at max-params, and
     * every existing `new PrGateConfig(...)` correctly wants the defaults.
     */
    reviewDiffExclude: string[] = [];
    /**
     * Globs naming GENERATED files that must not count toward the changed-line size that picks a reviewer
     * tier (issue #1579). REQUIRED when `reviewerAgents` is a tier array and REJECTED when it is a number,
     * so the [] here is only ever what a number-form config (which never measures) carries. They ADD to the
     * built-in floor — design.json/.md/.html, the architecture artifacts, lockfiles, `reviewDiffExclude` —
     * which no config can switch off, so one regenerated artifact cannot push a 20-line fix into the top tier.
     */
    generatedPatterns: string[] = [];
    /**
     * Repo-specific places a reviewer would otherwise hunt for, as `{label, path}` — e.g.
     * `{"label":"Cloud Tasks queue names","path":"terraform/services/"}`. Resolved to absolute paths in each
     * generated instructions file; a configured-but-missing path is printed as missing, never dropped.
     */
    reviewContext: ReviewContextEntry[] = [];
    /**
     * Installed packages to resolve and hand reviewers by absolute directory. This is the knob aimed at a
     * measured failure: one reviewer burned three separate greps into `node_modules/@webpieces` looking for
     * a scanner the tooling could have pointed at directly.
     */
    reviewContextPackages: string[] = [];
    /**
     * Promote "this reviewer wrote a verdict without ever opening the diff" from a warning to a refusal.
     * Default false, and it should stay false until a repo has watched the warning for a while: the signal
     * is derived from undocumented Claude Code transcript internals, so a format change would otherwise
     * wedge every PR in the repo with no self-service way out.
     */
    requireDiffEvidence = false;
    /**
     * Where `wp-finish-push-dev` publishes the disposable copy. Omitted ⇒ `dev-include` / `dev` / `dev-remove`, which is what
     * makes the whole flow work with NO config edit at all.
     */
    devDeploy: DevDeployConfig = defaultDevDeployConfig();

    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        mode: string,
        buildCommand: string,
        gates: GateDefinition[],
        mergeMode: string,
        checklists: ChecklistDefinition[] = [],
        gateSalt = '',
        checklistComments = true,
    ) {
        this.mode = mode;
        this.buildCommand = buildCommand;
        this.gates = gates;
        this.mergeMode = mergeMode;
        this.checklists = checklists;
        this.gateSalt = gateSalt;
        this.checklistComments = checklistComments;
    }
}

// Default infra gates — path-pattern based, tuned for this monorepo. Clients override the
// whole list via the `pr-gate.gates` array in webpieces.config.json.
export function defaultGates(): GateDefinition[] {
    return [
        new GateDefinition('API Changed', ['libraries/apis/**', '**/*Api.ts'], 'yellow'),
        new GateDefinition(
            'Config Files Changed',
            ['**/package.json', '**/tsconfig*.json', 'nx.json', '**/*.config.*'],
            'yellow',
        ),
        new GateDefinition(
            'Dependency Graph Changed',
            ['architecture/dependencies.json'],
            'yellow',
        ),
        new GateDefinition(
            'Claude / Rules Changed',
            ['**/CLAUDE.md', '**/claude.*.md', '.claude/**', 'webpieces.config.json'],
            'yellow',
        ),
    ];
}

export function defaultPrGateConfig(): PrGateConfig {
    // No default checklists — the extension point is opt-in; the default monorepo ships none.
    return new PrGateConfig('ON', '', defaultGates(), MERGE_MODE_AUTO, []);
}

interface RawGate {
    name?: string;
    patterns?: string[];
    warningColor?: string;
    disabled?: boolean;
}

interface RawPrGateSection {
    mode?: string;
    buildCommand?: string;
    gates?: RawGate[];
    mergeMode?: string;
    // An ARRAY, always. validateChecklistsSection rejects every other shape (including the removed { doc }).
    checklists?: RawChecklistItem[];
    overrideReviewerAgent?: boolean;
    reviewerAgentName?: string;
    // webpieces-disable no-any-unknown -- optional client JSON validated before building its explicit UX config
    uxReview?: unknown;
    // A number, or (issue #1579) an array of size tiers. validateReviewerAgentKeys has narrowed it already.
    reviewerAgents?: number | RawReviewerAgentTier[];
    generatedPatterns?: string[];
    maxReviewerRounds?: number;
    gateSalt?: string;
    checklistComments?: boolean;
    landPr?: RawLandPr;
    reviewDiffExclude?: string[];
    reviewContext?: RawReviewContext[];
    reviewContextPackages?: string[];
    requireDiffEvidence?: boolean;
    devDeploy?: RawDevDeploy;
}

interface RawReviewerAgentTier {
    maxChangedLines?: number;
    maxChangedFiles?: number;
    agents?: number;
}

interface RawDevDeploy {
    branchNamespace?: string;
    devBranch?: string;
    removeNamespace?: string;
}

interface RawLandPr {
    branchRetention?: string;
}

interface RawReviewContext {
    label?: string;
    path?: string;
}

function toGate(raw: RawGate): GateDefinition {
    return new GateDefinition(
        raw.name ?? '',
        raw.patterns ?? [],
        raw.warningColor ?? 'yellow',
        raw.disabled ?? false,
    );
}

/**
 * Build a PrGateConfig from the already-parsed top-level `pr-gate` section, falling back to defaults
 * for any field the consumer omits. Pure transform — the file read + structural validation happen in
 * loadAndValidate (load-config.ts) so every consumer goes through one validated path. Pass undefined
 * (no `pr-gate` key / no config file) to get full defaults.
 */
// webpieces-disable no-any-unknown -- `section` is opaque consumer JSON until narrowed here
export function buildPrGateConfig(section: unknown): PrGateConfig {
    const defaults = defaultPrGateConfig();
    if (section === undefined || section === null || typeof section !== 'object') return defaults;

    const raw = section as RawPrGateSection;
    const mode = raw.mode ?? defaults.mode;
    const buildCommand = raw.buildCommand ?? defaults.buildCommand;
    const gates = raw.gates !== undefined ? raw.gates.map(toGate) : defaults.gates;
    // REQUIRED — validatePrGateSection rejects an omitted/unknown value, so this fallback only ever
    // applies to the no-config-file path that defaultPrGateConfig() serves.
    const mergeMode = raw.mergeMode ?? defaults.mergeMode;
    // Optional extension point — omitted ⇒ [] ⇒ no checklists computed anywhere downstream. A non-array here
    // cannot reach us: validateChecklistsSection has already failed the load.
    // The webpieces reviewer unless `overrideReviewerAgent` is true, in which case `reviewerAgentName` names the
    // agent (validatePrGateSection rejects a name without the override, and the override without a name).
    // Required nonnegative integer: 0 disables reviewer-agent reviews; positive values cap the round.
    const agentName =
        raw.overrideReviewerAgent === true
            ? (raw.reviewerAgentName ?? '').trim()
            : DEFAULT_REVIEWER_AGENT_NAME;
    const reviewer = buildReviewerAgentPolicy(agentName, raw.reviewerAgents);
    const checklists = Array.isArray(raw.checklists)
        ? raw.checklists.map(
              (item: RawChecklistItem): ChecklistDefinition => toChecklist(item, reviewer),
          )
        : defaults.checklists;
    // Optional — omitted ⇒ '' ⇒ no gate token minted and CI enforcement is a no-op (back-compat).
    const gateSalt = raw.gateSalt ?? defaults.gateSalt;
    // Optional — omitted ⇒ true ⇒ reviewer output published as a PR comment.
    const checklistComments = raw.checklistComments ?? defaults.checklistComments;
    const built = new PrGateConfig(
        mode,
        buildCommand,
        gates,
        mergeMode,
        checklists,
        gateSalt,
        checklistComments,
    );
    built.landPr = buildLandPrConfig(raw.landPr);
    built.reviewer = reviewer;
    built.maxReviewerRounds = raw.maxReviewerRounds as number;
    built.uxReview = new BranchExperimentConfig().build(raw.uxReview, true) as
        | UxReviewConfig
        | undefined;
    // Review-context knobs. All optional and all defaulted, so a config that omits every one of them (which
    // is every consumer's config today) behaves exactly as it did before they existed.
    built.reviewDiffExclude = Array.isArray(raw.reviewDiffExclude)
        ? raw.reviewDiffExclude
        : defaults.reviewDiffExclude;
    // Required with tiers and rejected without them (validateReviewerAgentKeys), so nothing is defaulted here.
    built.generatedPatterns = Array.isArray(raw.generatedPatterns) ? raw.generatedPatterns : [];
    built.reviewContextPackages = Array.isArray(raw.reviewContextPackages)
        ? raw.reviewContextPackages
        : defaults.reviewContextPackages;
    built.reviewContext = Array.isArray(raw.reviewContext)
        ? raw.reviewContext.map(
              (e: RawReviewContext): ReviewContextEntry =>
                  new ReviewContextEntry(e.label ?? '', e.path ?? ''),
          )
        : defaults.reviewContext;
    built.requireDiffEvidence = raw.requireDiffEvidence ?? defaults.requireDiffEvidence;
    built.devDeploy = buildDevDeployConfig(raw.devDeploy);
    return built;
}

/**
 * The reviewer policy from `reviewerAgents`. It is REQUIRED and validated (a nonnegative integer, or tiers) before
 * this runs, so the placeholder is unreachable in a loaded config and exists only to keep this total for a
 * structure-only caller. The TIER form (issue #1579) holds the largest tier's count until wp-review-upsert-pr
 * measures the diff.
 */
// webpieces-disable no-function-outside-class -- module-level config transform, matches buildPrGateConfig above
function buildReviewerAgentPolicy(agentName: string, raw: number | RawReviewerAgentTier[] | undefined): ReviewerAgentPolicy {
    const tiers = Array.isArray(raw)
        ? raw.map(
              (t: RawReviewerAgentTier): ReviewerAgentTier =>
                  new ReviewerAgentTier(t.agents as number, t.maxChangedLines, t.maxChangedFiles),
          )
        : [];
    const max =
        tiers.length > 0
            ? Math.max(...tiers.map((t: ReviewerAgentTier): number => t.agents))
            : typeof raw === 'number'
              ? raw
              : REVIEWER_AGENTS_PLACEHOLDER;
    const reviewer = new ReviewerAgentPolicy(agentName, max);
    reviewer.tiers = tiers;
    return reviewer;
}

/**
 * Build the `pr-gate.devDeploy` block. Omitted (the state of every consumer config today) ⇒ the
 * `dev-include` / `dev` / `dev-remove` defaults. An invalid value cannot reach here — validateDevDeploySection has
 * already failed the load.
 */
// webpieces-disable no-function-outside-class -- module-level config transform, matches buildPrGateConfig above
export function buildDevDeployConfig(raw: RawDevDeploy | undefined): DevDeployConfig {
    const defaults = defaultDevDeployConfig();
    if (raw === undefined || raw === null || typeof raw !== 'object') return defaults;
    const namespace =
        typeof raw.branchNamespace === 'string' && raw.branchNamespace.trim() !== ''
            ? raw.branchNamespace.trim()
            : defaults.branchNamespace;
    const devBranch =
        typeof raw.devBranch === 'string' && raw.devBranch.trim() !== ''
            ? raw.devBranch.trim()
            : defaults.devBranch;
    const removeNamespace =
        typeof raw.removeNamespace === 'string' && raw.removeNamespace.trim() !== ''
            ? raw.removeNamespace.trim()
            : defaults.removeNamespace;
    return new DevDeployConfig(namespace, devBranch, removeNamespace);
}

/**
 * Build the `pr-gate.landPr` block. Omitted (the current state of every consumer's config) ⇒ the
 * 'archive-tag' default, which is what makes this feature work with NO config edit at all. An invalid
 * value cannot reach here — validatePrGateSection has already failed the load.
 */
// webpieces-disable no-function-outside-class -- module-level config transform, matches buildPrGateConfig above
export function buildLandPrConfig(raw: RawLandPr | undefined): LandPrConfig {
    const defaults = defaultLandPrConfig();
    if (raw === undefined || raw === null || typeof raw !== 'object') return defaults;
    const retention = raw.branchRetention;
    if (typeof retention !== 'string' || !BRANCH_RETENTIONS.includes(retention)) return defaults;
    return new LandPrConfig(retention);
}
