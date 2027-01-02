/**
 * The KEY NAMES, the ALLOW-LISTS and the DEFAULTS of `~/.webpieces/config.json` — split out of
 * `home-config.ts` for the same reason `home-config-doc-keys.ts` and `home-config-retired-keys.ts`
 * already were: the loader and the vocabulary it validates against are two different things, and only
 * one of them grows every time somebody adds a flag.
 *
 * `home-config.ts` RE-EXPORTS every name here, so this file is an implementation detail of that module
 * and NOT a second import path. The barrel (`src/index.ts`) still exports these from `./home-config`,
 * which is the one public spelling.
 *
 * Read `home-config.ts`'s own class docblock FIRST. It carries the two rules that govern everything
 * below and are not negotiable: no key here may ever be REQUIRED, and an unknown key is IGNORED rather
 * than rejected — because this document is MACHINE-GLOBAL and the repos reading it pin different
 * releases.
 */
export const HOME_CONFIG_DIR = '.webpieces';
export const HOME_CONFIG_FILE = 'config.json';
// The `experimental` section and its keys. Named as constants because both the validator and its error
// text must spell them identically — a validator whose message names a different key than the one it
// checks is worse than no message.
export const HOME_EXPERIMENTAL_SECTION = 'experimental';
// `whole-repo-build-guard`, `orphan-dir-sweep` and `turnOffAllReviewers` used to be the boolean keys here.
// A human ended all three experiments on issue #1494: the first two are permanent and always ON, the
// third (the reviewer kill switch) is deleted. They are recorded in ENDED_EXPERIMENTS
// (`home-config-retired-keys.ts`), so a file still carrying one loads and prints a one-line notice
// that it can be deleted — never a rejection, because older releases on the same machine still read it.
/**
 * TOP-LEVEL, NOT experimental (#1495): how many builds the build daemon (`wp-buildd`) admits at once on this
 * machine. A positive whole number; absent → `DEFAULT_MAX_CONCURRENT_BUILDS` (20). It is an EMERGENCY HANDLE
 * to force the pool small — the daemon's real admission control is the used-memory marks below.
 *
 * It used to be `experimental.maxConcurrentBuilds`, whose PRESENCE turned the file-lock build queue on. That
 * experiment was ENDED by its owner on #1495 (the daemon is on for everyone); the old spelling is now an
 * `ENDED_EXPERIMENTS` entry — ignored with a one-line notice, never rejected, because releases up to 0.4.1025
 * still read it from the same machine-global file.
 */
export const HOME_KEY_MAX_CONCURRENT_BUILDS = 'maxConcurrentBuilds';
/**
 * TOP-LEVEL (#1511): the build daemon's REFUSE mark, in GB of USED memory (total minus what the OS can reclaim
 * without swapping — never swap). When used memory reaches it the daemon stops admitting new builds: they WAIT
 * (a wait — a build is never refused, #1508). A positive number; absent → 56/64 of
 * this machine's RAM (56 GB on a 64 GB box), so one default fits every box size.
 *
 * The three marks must be in order — resume < refuse < kill < this machine's RAM. A file whose marks are out
 * of order is REJECTED, naming all three values. They replaced the two-mark band of #1495 outright, with no
 * alias: the old keys are `RETIRED_HOME_CONFIG_KEYS` entries, ignored with a notice naming the new key.
 */
export const HOME_KEY_BUILD_MEMORY_REFUSE_MARK_GB = 'buildMemoryRefuseMarkGb';
/**
 * TOP-LEVEL (#1511): the build daemon's RESUME mark, in GB of used memory. After the refuse mark was reached,
 * admission opens again only once used memory has cooled down to this mark — hysteresis, so admission does not
 * flap around one line. From cold (no refusal yet) admission is open anywhere below the refuse mark. A positive
 * number; absent → 45/64 of this machine's RAM (45 GB on a 64 GB box).
 */
export const HOME_KEY_BUILD_MEMORY_RESUME_MARK_GB = 'buildMemoryResumeMarkGb';
/**
 * TOP-LEVEL (#1511): the build daemon's KILL mark, in GB of used memory. When used memory reaches it the daemon
 * stops (pre-empts) the most recently started build to keep the machine out of swap, and raises the desktop
 * alert. A positive number; absent → 62/64 of this machine's RAM (62 GB on a 64 GB box).
 */
export const HOME_KEY_BUILD_MEMORY_KILL_MARK_GB = 'buildMemoryKillMarkGb';
/**
 * TOP-LEVEL (#1495, "Priority lanes"): the repos whose builds wait AHEAD of everyone else's. A JSON array of
 * strings, each a repo's directory basename (`monorepo-nx1`) or an absolute path, matched against the build's
 * MAIN repo root — so every linked worktree of a priority repo is priority too. Absent → no priority lane.
 *
 * Priority only REORDERS the waiting line: hotfix first, then priority repos, then everyone else, FIFO within
 * each. It never pre-empts a running build and never bypasses the memory marks, and a pre-empted build still
 * goes back to the very front.
 */
export const HOME_KEY_PRIORITY_REPOS = 'priorityRepos';
/**
 * TOP-LEVEL (#1508): the build daemon's DEPLOY ADMIT mark, in GB of used memory. A NORMAL deploy joining the line
 * while used memory is AT OR ABOVE it is REJECTED at once instead of queued — one deploy carries every change
 * merged before it, so a deploy turned away now ships with the next one, while a refused build is only lost
 * developer time (Dean, #1508: builds are never refused). Below the mark the deploy queues and is admitted like
 * everything else (2 slots, never pre-empted). A HIGH, HOTFIX or EMERGENCY deploy is never rejected for it.
 * Terraform work is never rejected either; it always queues.
 *
 * A positive number; absent → the resume mark — `buildMemoryResumeMarkGb`, else 45/64 of this machine's RAM.
 * It must be ≤ the refuse mark: a file naming both out of order is REJECTED, naming both values.
 *
 * It replaced #1504's backlog refusal of builds, whose key is now a `RETIRED_HOME_CONFIG_KEYS` entry.
 */
export const HOME_KEY_DEPLOY_ADMIT_MARK_GB = 'deployAdmitMarkGb';
/**
 * TOP-LEVEL (#1504): which KINDS of work wait first in the build daemon's line — a JSON array of kinds, first
 * listed goes first, e.g. `["build", "terraform", "deploy"]`. Absent → `DEFAULT_KIND_PRIORITY` (builds first,
 * #1508). A kind the list does not name waits after every kind it does; a name the daemon does not know is
 * ignored, so a newer release's kind is never an error here.
 *
 * Precedence in the waiting line, highest first (#1508): EMERGENCY and (#1584) HOTFIX work (admitted at once,
 * never in line), HIGH work, then pre-empted builds, then hotfixes, then THIS kind order, then `priorityRepos`
 * within each kind, then first-come first-served. A level is set with `--priority NORMAL|HIGH|HOTFIX|EMERGENCY` on
 * the command or with `pnpm wp-build-queue --priority <id> <LEVEL>`. Only EMERGENCY and HOTFIX bypass the memory
 * marks; EMERGENCY also bypasses the slots, and HOTFIX pre-empts the newest running builds for its slots.
 */
export const HOME_KEY_KIND_PRIORITY = 'kindPriority';

/**
 * ─── ONE PERSON'S OPT-IN TO LET THEIR AGENT PUSH ITS OWN FEATURE BRANCH ──────────────────────────────
 *
 * When a machine writes `{"experimental": {"allowAgentBranchPush": true}}` into
 * `~/.webpieces/config.json`, `pr-creation-or-push-guard` lets through ONE shape of push, written as the
 * WHOLE Bash command:
 *
 *     git [-C <dir>] push [-u | --set-upstream] origin <branch>
 *
 * and only when `<branch>` is a plain feature branch: not `main`/`master`/`production`, not the dev branch, not
 * the dev-deploy namespace, not a `/hotfix/` branch, not `HEAD`, and never a refspec (`a:b`, `:b`,
 * `+b`). Force, `--no-verify`, `--delete`, `--all`, `--mirror`, `--tags`, a `-c` override, an env-var
 * prefix and a chained command stay blocked. So do `gh pr create` and `gh pr edit`: opening a PR still
 * goes through the gated flow. Every allowed push is a decision-log line naming this key.
 *
 * Why it exists: in some setups the agent pushes its own new feature branch, and the guard left two
 * ways to do that: a human typing the push, or a `git -c … push` that slipped past the pattern (the
 * guard now catches that form too). It is configurable per user, so the switch is HERE and only here: a
 * key in the TRACKED `webpieces.config.json` rides in a branch, and a branch must not be able to relax
 * the guard that judges its own push.
 *
 * It is an `experimental.*` flag, so `.claude/rules/experiments.md` applies in full: it ships OFF, an AI
 * never deletes it, renames it, widens what it allows or flips its default, and the guard never names it
 * to an agent on a machine that has not opted in. A HUMAN sets it, by hand.
 */
export const HOME_KEY_ALLOW_AGENT_BRANCH_PUSH = 'allowAgentBranchPush';

/**
 * `maxConcurrentBuilds` when absent (#1495): 20 — deliberately high, because the build daemon admits by
 * used MEMORY and the count is only an emergency ceiling (Dean's decision on #1495). It is not an experiment,
 * and "0 builds allowed" would be a machine that cannot build at all.
 */
export const DEFAULT_MAX_CONCURRENT_BUILDS = 20;
/** `kindPriority` when absent (#1508, Dean): builds wait first, then terraform, then deploys. */
export const DEFAULT_KIND_PRIORITY: readonly string[] = ['build', 'terraform', 'deploy'];
/** The build daemon's default refuse mark as a fraction of total RAM (#1511): 56 GB of a 64 GB box. */
export const DEFAULT_REFUSE_MARK_FRACTION = 56 / 64;
/** The build daemon's default resume mark as a fraction of total RAM (#1511): 45 GB of a 64 GB box. */
export const DEFAULT_RESUME_MARK_FRACTION = 45 / 64;
/** The build daemon's default kill mark as a fraction of total RAM (#1511): 62 GB of a 64 GB box. */
export const DEFAULT_KILL_MARK_FRACTION = 62 / 64;

/**
 * The complete UNDERSTOOD shape. A key not on these lists is ignored with a warning rather than
 * rejected (see the class docblock: this document is machine-global and older releases must survive
 * meeting a newer release's key), so adding a key still means adding it here — a key absent from these
 * lists is never read at all, and the flag it was meant to set keeps the default above.
 *
 * EXPORTED so `home-config.spec.ts` can ENUMERATE them rather than restate them. The cross-version
 * invariant ("every key is independently omittable") is only as good as the list the test walks, and a
 * hand-written copy of that list means a NEW key silently escapes the invariant on the day it is added —
 * which is the one failure mode nobody would notice until an older release started rejecting files.
 * Walking the real constant makes the test cover a new key the moment it appears here.
 */

/**
 * The SETTINGS only. Documentation keys are deliberately NOT here: these lists are walked to build
 * sample documents and to assert cross-version invariants, and every entry is assumed to be a setting
 * with a typed value. `warnUnknownKeys` accepts the documentation keys separately, everywhere.
 */
/**
 * The NUMERIC top-level settings (#1495). Split out for the same reason the experimental lists are split by
 * type: the spec walks it to build a sample document with a valid value for every key.
 */
export const ALLOWED_TOP_LEVEL_NUMBERS: readonly string[] = [
    HOME_KEY_MAX_CONCURRENT_BUILDS, HOME_KEY_BUILD_MEMORY_REFUSE_MARK_GB, HOME_KEY_BUILD_MEMORY_RESUME_MARK_GB,
    HOME_KEY_BUILD_MEMORY_KILL_MARK_GB, HOME_KEY_DEPLOY_ADMIT_MARK_GB,
];
/** The STRING-ARRAY top-level settings (#1495), walked by the spec with a sample `["some-repo"]`. */
export const ALLOWED_TOP_LEVEL_STRING_LISTS: readonly string[] = [HOME_KEY_PRIORITY_REPOS, HOME_KEY_KIND_PRIORITY];
export const ALLOWED_TOP_LEVEL: readonly string[] = [
    HOME_EXPERIMENTAL_SECTION, ...ALLOWED_TOP_LEVEL_NUMBERS, ...ALLOWED_TOP_LEVEL_STRING_LISTS,
];
/**
 * The understood `experimental.*` keys, by VALUE TYPE — because the spec walks these lists to build a
 * sample document, and a sample that wrote the wrong type into a key would be rejected by the very loader
 * it is testing. The boolean list's three earlier keys went with the experiments a human ended on issue #1494,
 * and the numeric list with the two a human ended on #1495 (`maxConcurrentBuilds` moved to the top level);
 * the boolean list now holds `allowAgentBranchPush` alone. A key of another type gets its own typed list beside
 * it, and the section itself stays allowed so a file that still carries ended keys loads.
 *
 * `ALLOWED_EXPERIMENTAL` stays the ONE list the validator warns against — derived, never hand-maintained
 * beside the typed list, so it cannot fall out of step.
 */
/**
 * ─── ONLY A HUMAN ENDS AN EXPERIMENT ──────────────────────────────────────────────────────────────
 *
 * An AI agent may ADD a flag to these lists. It may NEVER DELETE one, and may never make a flagged
 * behaviour unconditional — however settled it looks, however old the flag is, however good the
 * reasoning. Ending an experiment judges evidence that lives on someone else's machine.
 *
 * From a live incident: PR #711 deleted `buildGateLogCapture` and made capture unconditional. Its
 * owner's config said `true`, and after that release the opt-in silently meant nothing. Note the
 * shape — that file says "AI: DO NOT EDIT this file!!", and the agent never touched it; it deleted
 * the key from the CODE, which has the identical effect from the owner's seat. A rule protecting a
 * FILE does not protect the SETTING it selects.
 *
 * If you believe an experiment should end, SAY SO and leave the flag alone.
 * `.claude/rules/experiments.md` §"ONLY A HUMAN ENDS AN EXPERIMENT" carries the full rule and what a
 * human-ended retirement looks like — issue #1494 is one: Dean's decision, recorded on the issue, ended
 * `whole-repo-build-guard`, `orphan-dir-sweep` and `turnOffAllReviewers` (see ENDED_EXPERIMENTS).
 */
/** The understood BOOLEAN `experimental.*` keys, walked by the spec with a sample `true`. */
export const ALLOWED_EXPERIMENTAL_BOOLEANS: readonly string[] = [HOME_KEY_ALLOW_AGENT_BRANCH_PUSH];
export const ALLOWED_EXPERIMENTAL: readonly string[] = [...ALLOWED_EXPERIMENTAL_BOOLEANS];
