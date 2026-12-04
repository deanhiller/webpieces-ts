import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { injectable, bindingScopeValues } from 'inversify';

import { InformAiError } from '@webpieces/tooling-common';
import { toError } from '@webpieces/tooling-common/to-error';
import { DOCUMENTATION_KEYS, HOME_KEY_DOC, HOME_KEY_AI_DOC, HomeDocKeys } from './home-config-doc-keys';
import {
    RetiredHomeConfigKey, RETIRED_HOME_CONFIG_KEYS, EndedExperiment, ENDED_EXPERIMENTS,
} from './home-config-retired-keys';
import {
    ALLOWED_EXPERIMENTAL, ALLOWED_TOP_LEVEL, DEFAULT_MAX_CONCURRENT_BUILDS,
    DEFAULT_KIND_PRIORITY, HOME_KEY_KIND_PRIORITY, HOME_CONFIG_DIR, HOME_CONFIG_FILE, HOME_EXPERIMENTAL_SECTION, HOME_KEY_BUILD_MEMORY_REFUSE_MARK_GB,
    HOME_KEY_BUILD_MEMORY_RESUME_MARK_GB, HOME_KEY_BUILD_MEMORY_KILL_MARK_GB, HOME_KEY_MAX_CONCURRENT_BUILDS, HOME_KEY_DEPLOY_ADMIT_MARK_GB, HOME_KEY_PRIORITY_REPOS,
    HOME_KEY_ALLOW_AGENT_BRANCH_PUSH,
} from './home-config-keys';
import { BuildMemoryMarkOrder } from './build-memory-marks';

export { DOCUMENTATION_KEYS, HOME_KEY_DOC, HOME_KEY_AI_DOC, HomeDocKeys };
export { RetiredHomeConfigKey, RETIRED_HOME_CONFIG_KEYS, EndedExperiment, ENDED_EXPERIMENTS };

/**
 * `~/.webpieces/config.json` — the MACHINE-GLOBAL preference file, and a different thing from the repo's
 * tracked `webpieces.config.json`. It is EXPERIMENTAL and entirely OPTIONAL.
 *
 * ─── ABSENT IS THE NORMAL STATE, AND IT IS NEVER AN ERROR ─────────────────────────────────────────────
 * Essentially every consumer of these packages has no such file, and for them every `wp-*` command must
 * behave byte-for-byte as it did before this file was ever read: no error, no warning, no log line, no
 * extra file, nothing. `load()` therefore treats EVERY failure to READ the bytes — the file missing, the
 * `~/.webpieces` directory missing, a permission error, a path component that is not a directory — as
 * "not opted in", and returns all-defaults silently. That is not a fallback for a wrong shape; it is the
 * definition of "the user did not create this file".
 *
 * ─── THE STANDING RULE, FOR WHOEVER EDITS THIS FILE NEXT ──────────────────────────────────────────────
 * This file is MACHINE-GLOBAL: ONE document on the disk, read by EVERY repo on the machine, and those
 * repos are pinned to DIFFERENT webpieces releases. Two rules follow, and they are not negotiable:
 *
 *   (a) NO KEY MAY EVER BE REQUIRED.  `readOptionalPositiveInteger`, `positiveNumberOrAbsent`,
 *       `stringListOrAbsent` and `readOptionalBoolean` are the ONLY readers, and ALL are optional-by-construction. There is no
 *       `readRequiredBoolean`, no `RequiredHomeFlag`, no `REQUIRED_HOME_FLAGS` — those existed once and were
 *       deleted; do not reintroduce them under any name, in any type.
 *   (b) AN UNKNOWN KEY IS IGNORED, never rejected.  `warnUnknownKeys` warns; nothing throws.
 *
 * Both halves are needed, and either one alone still leaves a file that some installed release rejects:
 *
 *   (a) covers the OLD FILE on a NEW release — a document written before a key existed, missing it.
 *   (b) covers the NEW FILE on an OLD release — a document carrying a key that release never heard of.
 *
 * Break either one and every repo on the machine that is not on the newest release hard-blocks: a
 * rejection here fails config load, and that denies every tool call in that repo until somebody upgrades
 * all of them in lockstep. That is the outage this design exists to make impossible, and it is not
 * hypothetical — it is the shape of the incident recorded at the bottom of this docblock.
 *
 * `home-config.spec.ts` pins both halves, and pins them by ENUMERATING `ALLOWED_EXPERIMENTAL` rather
 * than by a hand-written list, so a key added later is covered by the invariant automatically instead of
 * silently escaping it.
 *
 * ─── PRESENT IS STRICT ABOUT WHAT IT UNDERSTANDS, AND FORWARD-COMPATIBLE ABOUT WHAT IT DOES NOT ───────
 * Once the bytes are readable, someone DELIBERATELY created this file, and two of the four failure
 * modes are REJECTED exactly as webpieces.config.json rejects them (see `retired-config-keys.ts`), with
 * an error naming the exact fix and no `??` fallback anywhere:
 *
 *   UNPARSEABLE   not JSON, or not a single JSON object          → REJECT
 *   RETIRED KEY   listed in RETIRED_HOME_CONFIG_KEYS             → IGNORED, the warning carrying its
 *                 instruction (#1495: a newer release must never reject what an older one wrote)
 *   WRONG TYPE    a KNOWN key holding a value of the wrong type  → REJECT
 *                 (anything but a positive whole number for `maxConcurrentBuilds`, anything but a
 *                  positive number for a GB mark, anything but an array of strings for `priorityRepos`,
 *                  anything but true or false for an `experimental.*` flag)
 *   UNKNOWN KEY   a key no version of this validator has heard of → IGNORED, with a warning
 *   ENDED KEY     an experiment a human ended (ENDED_EXPERIMENTS) → IGNORED, with a one-line notice
 *                 that it can be deleted — never rejected, because OLDER releases on the same machine
 *                 may still read it (issue #1494's hard constraint)
 *
 * ─── WHY THE LAST ROW DIFFERS FROM webpieces.config.json, WHICH STAYS STRICT ──────────────────────────
 * The difference is not a softening of policy; it is that the two files have different CARDINALITY.
 *
 *   webpieces.config.json is REPO-TRACKED. One repo, one file, one pinned @webpieces release, and the
 *   file moves through git in lockstep with the code that reads it. "One version reads this document" is
 *   true by construction, so an unknown key there can only be a typo or a dead key — and rejecting it is
 *   right, because it is the delivery mechanism for the migration.
 *
 *   THIS file is MACHINE-GLOBAL. ONE document, read by EVERY repo on the machine, and those repos pin
 *   DIFFERENT releases — deliberately, since a repo's pin is tracked and moves when its own PR lands.
 *   So "an unknown key" here has a second, entirely legitimate cause that cannot occur in the repo file:
 *   a key a NEWER release added, being read by an OLDER one. Rejecting it means adding any key to this
 *   file hard-blocks every repo on the machine that has not yet been upgraded — an outage produced by
 *   opting IN to an experimental flag, which is the same shape of failure that moved these flags out of
 *   webpieces.config.json in the first place (see the section below).
 *
 * This is the exact mirror of the already-settled rule that no key here may be REQUIRED. Both halves fall
 * out of one fact: the set of valid documents must be non-empty for EVERY release on the machine at once.
 *   • omit a new key → an old release must not demand it   (already true: every key is optional)
 *   • add a new key  → an old release must not reject it   (this change)
 * With only the first half, the set of valid files was still empty the moment a key was added.
 *
 * ─── WHAT THAT COSTS, AND WHAT PAYS FOR IT ────────────────────────────────────────────────────────────
 * The cost is real and worth stating plainly: a TYPO now silently does nothing. `"maxConcurentBuilds"`
 * would once have been a loud rejection; it is now a key nothing reads, so the setting keeps its default
 * and nothing about the machine's behaviour reveals the mistake.
 *
 * A typo therefore costs the author the setting they meant to change. That is the milder of the two
 * failures — nothing they were doing stops working — but it is still invisible without a signal, which is
 * why the warning below is not optional decoration, and why `nearestKnownKey` had to get fuzzier than the
 * case-insensitive match it replaced: a transposition is exactly the class of typo an equality test
 * cannot see.
 *
 * That is mitigated, not eliminated, by making the ignore VISIBLE: every unknown key is printed once per
 * PROCESS as a `[webpieces]` warning on stderr (issue #1507 — see `warn` below), and `nearestKnownKey` upgrades that line with a "did you
 * mean" whenever the key is within a two-character edit of a known one — which is what a typo is, and
 * what a key from a newer release is not. A warning naming a close match is the strongest signal
 * available that does not also block a colleague on an older pin.
 *
 * The trade was taken this way round because the two mistakes are not symmetric. A typo costs its author
 * one flag that did not turn on, discoverable the moment they check whether the feature is doing
 * anything, on their own machine. A rejection costs every repo on the machine every tool call, and the
 * person it blocks is usually not the person who edited the file.
 *
 * An unknown TOP-LEVEL key is ignored on the identical argument, and it is the more important half: a
 * future release adding a second section (`preferences`, say) beside `experimental` would otherwise be
 * unreadable by every older release on the machine, which is precisely the sequencing being deleted here.
 *
 * ─── REJECTING IS STILL SELF-RECOVERABLE, FOR THE TWO ROWS THAT STILL REJECT ──────────────────────────
 * A Write/Edit targeting THIS path is an unconditional PASS in the hook guards (see `isHomeConfigPath`,
 * wired into ai-hook-rules' runner beside the webpieces.config.json pass), so an agent can always repair
 * the file the loader just rejected.
 *
 * ─── WHY A MACHINE-LOCAL SWITCH LIVES HERE AND NOT IN webpieces.config.json ───────────────────────────
 * `whole-repo-build-guard` first shipped as an ordinary validated guard: `mode: 'ON'` by default AND an
 * entry required under `hookGuards`. The consequence on upgrade was an outage — a consumer repo that had
 * not yet added the entry hit fault Y, which blocks EVERY Bash call, for a feature nobody had opted into.
 *
 * The rule that buys back: a switch that lives HERE needs no file, no key and no edit to be in its
 * default state. A repo-tracked config key cannot express that — an entry there is something every
 * consumer must add, on a schedule set by whoever bumps the release.
 *
 * Note which half of that was the outage. It was the REQUIRED KEY: the failure was at config LOAD,
 * before any command was judged. That is why every key here stays OPTIONAL and why an absent file
 * returns all-defaults silently.
 *
 * The DEFAULT is settled separately, by a standing policy this file does not get to re-litigate: EVERY
 * `experimental.*` flag ships OFF and stays OFF for two years, until a HUMAN ends the experiment — as
 * Dean did on issue #1494 for `whole-repo-build-guard` (now always ON, with no key at all). A flag that
 * defaults ON is not an experiment — it is a shipped behaviour that skipped its soak period, and it
 * changes what every agent on every machine can do the moment they upgrade. Low uptake of an opt-in
 * experiment is information ABOUT the experiment; it is not a licence to force it on everybody.
 *
 * ─── WHERE THE KEY NAMES LIVE ─────────────────────────────────────────────────────────────────────────
 * The key constants, the allow-lists and the declared defaults are in `home-config-keys.ts` — split out
 * when this file hit its line limit, exactly as `home-config-doc-keys.ts` and
 * `home-config-retired-keys.ts` were before it. They are RE-EXPORTED below, so `./home-config` remains
 * the one import path and nothing outside this module names the split. The per-key documentation moved
 * WITH the keys; read it there.
 */
export {
    HOME_CONFIG_DIR, HOME_CONFIG_FILE, HOME_EXPERIMENTAL_SECTION,
    HOME_KEY_MAX_CONCURRENT_BUILDS, DEFAULT_MAX_CONCURRENT_BUILDS, HOME_KEY_BUILD_MEMORY_REFUSE_MARK_GB,
    HOME_KEY_BUILD_MEMORY_RESUME_MARK_GB, HOME_KEY_BUILD_MEMORY_KILL_MARK_GB, DEFAULT_REFUSE_MARK_FRACTION,
    DEFAULT_RESUME_MARK_FRACTION, DEFAULT_KILL_MARK_FRACTION,
    HOME_KEY_PRIORITY_REPOS, ALLOWED_TOP_LEVEL_STRING_LISTS, HOME_KEY_DEPLOY_ADMIT_MARK_GB,
    HOME_KEY_KIND_PRIORITY, DEFAULT_KIND_PRIORITY, ALLOWED_TOP_LEVEL, ALLOWED_TOP_LEVEL_NUMBERS, ALLOWED_EXPERIMENTAL,
    HOME_KEY_ALLOW_AGENT_BRANCH_PUSH, ALLOWED_EXPERIMENTAL_BOOLEANS,
} from './home-config-keys';

/**
 * ─── EVERY KEY IS OPTIONAL, AND THAT IS A HARD REQUIREMENT OF WHERE THIS FILE LIVES ───────────────────
 * This file is MACHINE-GLOBAL: one document, read by every repo on the machine, and those repos pin
 * DIFFERENT webpieces releases. A REQUIRED key cannot survive that, because it makes the set of valid
 * files EMPTY:
 *
 *   • omit the new key  → the NEW release rejects the file ("REQUIRED and not set")
 *   • add the new key   → every OLDER release rejects the file ("not a known key")
 *
 * There is no third option, and both rejections block. `whole-repo-build-guard` was once required for
 * the reason recorded in #627 — a flag that decides whether a command RUNS should not be inferred — and
 * that reasoning was sound for a single version and wrong for a shared file. Every key is optional.
 *
 * Absent then reads as each key's declared default, which is byte-for-byte the behaviour of having no
 * file at all.
 *
 * The other half of cross-version safety — an OLD release IGNORING a key a NEW one added, rather than
 * rejecting it — is solved by `warnUnknownKeys` below. The two halves are one invariant: for the set of
 * valid documents to be non-empty across every release installed on the machine, neither omitting a key
 * nor adding one may be an error.
 */

/**
 * A GB mark's value for no file and for a file without the key: null, meaning "the build daemon derives it
 * from this machine's RAM" (`DEFAULT_REFUSE_MARK_FRACTION`, `DEFAULT_RESUME_MARK_FRACTION`,
 * `DEFAULT_KILL_MARK_FRACTION`). The loader never
 * reads RAM itself — that is the daemon's memory edge.
 */
const MARK_FROM_RAM_WHEN_ABSENT = null;
/**
 * An `experimental.*` flag for no file and for a file without the key: OFF. Every experiment ships OFF and
 * stays OFF until a machine writes an explicit `true`, so absent and `false` are the same state.
 */
const EXPERIMENT_OFF_WHEN_ABSENT = false;
/** `priorityRepos` for no file and for a file without the key: no priority lane. */
const NO_PRIORITY_REPOS: readonly string[] = [];
/** The value a rejection of a GB mark shows as an EXAMPLE — never applied as a default. */
const MARK_EXAMPLE_GB = 45;

// Read errors that mean "the file is not there / not reachable" rather than "the file is wrong". Every
// one of these resolves to the all-defaults config, silently. Widened deliberately past ENOENT: the
// parent `~/.webpieces` may not exist (ENOENT), may be a file (ENOTDIR), may be unreadable (EACCES /
// EPERM), and the path itself may be a directory (EISDIR). None of those is a user who opted in.
const ABSENT_ERROR_CODES: readonly string[] = ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EISDIR', 'ELOOP', 'ENAMETOOLONG'];

/** The parsed `~/.webpieces/config.json`. Data-only (per CLAUDE.md — classes, not interfaces, for data). */
export class HomeConfig {
    /**
     * TOP-LEVEL `maxConcurrentBuilds` (#1495): how many builds the build daemon admits at once —
     * `DEFAULT_MAX_CONCURRENT_BUILDS` (20) when absent. An emergency ceiling; memory decides first.
     */
    maxConcurrentBuilds: number;

    /**
     * TOP-LEVEL `buildMemoryRefuseMarkGb` (#1511), or null: the build daemon then uses 56/64 of total RAM. At it
     * the daemon stops admitting; builds wait. Full contract on {@link HOME_KEY_BUILD_MEMORY_REFUSE_MARK_GB}.
     */
    buildMemoryRefuseMarkGb: number | null;

    /**
     * TOP-LEVEL `buildMemoryResumeMarkGb` (#1511), or null: 45/64 of total RAM. After a refusal, admission opens
     * again once used memory cools to it. Full contract on {@link HOME_KEY_BUILD_MEMORY_RESUME_MARK_GB}.
     */
    buildMemoryResumeMarkGb: number | null;

    /**
     * TOP-LEVEL `buildMemoryKillMarkGb` (#1511), or null: 62/64 of total RAM. At it the daemon pre-empts the
     * newest build and raises the desktop alert. Full contract on {@link HOME_KEY_BUILD_MEMORY_KILL_MARK_GB}.
     */
    buildMemoryKillMarkGb: number | null;

    /**
     * TOP-LEVEL `priorityRepos` (#1495): repo basenames or absolute paths whose builds wait ahead of everyone
     * but hotfixes. Empty when absent. Full contract on {@link HOME_KEY_PRIORITY_REPOS}.
     */
    priorityRepos: readonly string[];

    /**
     * TOP-LEVEL `deployAdmitMarkGb` (#1508), or null: the build daemon then uses the resume mark. A NORMAL deploy
     * joining while used memory is at or above it is rejected. Full contract on {@link HOME_KEY_DEPLOY_ADMIT_MARK_GB}.
     */
    deployAdmitMarkGb: number | null;

    /**
     * TOP-LEVEL `kindPriority` (#1504): kinds of work, first listed waits first. `DEFAULT_KIND_PRIORITY` (build,
     * terraform, deploy — #1508) when absent. Full contract on {@link HOME_KEY_KIND_PRIORITY}.
     */
    kindPriority: readonly string[];

    /**
     * EXPERIMENTAL: true lets `pr-creation-or-push-guard` pass ONE narrow shape of plain feature-branch
     * push. False for no file and for a file without `experimental.allowAgentBranchPush`. The allowed
     * shape and why the switch lives only in this file are on {@link HOME_KEY_ALLOW_AGENT_BRANCH_PUSH}.
     */
    allowAgentBranchPush: boolean;

    // ALL EIGHT required, no defaults: a defaulted parameter is an old spelling that still typechecks with a
    // changed meaning, which is exactly the shim this repo does not ship. The arities this class had before
    // issue #1494 ended three experiments and #1495 replaced the build queue with the build daemon are
    // DELETED rather than overloaded, per `.claude/rules/no-backwards-compat.md`: the compile errors ARE the
    // migration. The absent-file state is constructed in exactly one place — load()'s absent-file branch.
    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        maxConcurrentBuilds: number, buildMemoryRefuseMarkGb: number | null, buildMemoryResumeMarkGb: number | null,
        buildMemoryKillMarkGb: number | null, priorityRepos: readonly string[], deployAdmitMarkGb: number | null,
        kindPriority: readonly string[], allowAgentBranchPush: boolean,
    ) {
        this.deployAdmitMarkGb = deployAdmitMarkGb;
        this.kindPriority = kindPriority;
        this.maxConcurrentBuilds = maxConcurrentBuilds;
        this.buildMemoryRefuseMarkGb = buildMemoryRefuseMarkGb;
        this.buildMemoryResumeMarkGb = buildMemoryResumeMarkGb;
        this.buildMemoryKillMarkGb = buildMemoryKillMarkGb;
        this.priorityRepos = priorityRepos;
        this.allowAgentBranchPush = allowAgentBranchPush;
    }
}


/**
 * Loads and validates `~/.webpieces/config.json`, and resolves whether a path IS that file (for the
 * guard carve-out that keeps a rejection repairable).
 *
 * Strict about everything it UNDERSTANDS (a known key of the wrong type, and a document that is not JSON,
 * both throw); forward-compatible about everything else (an unknown key AND a retired key are ignored with
 * a warning — #1495). The class docblock at the top of this file has the reasoning.
 */
@injectable(bindingScopeValues.Singleton)
export class HomeConfigService {
    /** Every notice `warn` has already printed in this process — see `warn` for why it prints each once. */
    private readonly printedNotices = new Set<string>();

    constructor(private readonly docKeys: HomeDocKeys = new HomeDocKeys()) {}

    /** Absolute path to the preference file. `homeDir` is a parameter so specs never touch a real HOME. */
    configPath(homeDir: string = os.homedir()): string {
        return path.join(homeDir, HOME_CONFIG_DIR, HOME_CONFIG_FILE);
    }

    /**
     * The preferences. Returns all-defaults, silently and without touching anything, when the file is not
     * there. THROWS InformAiError, naming the fix, when a file that IS there is wrong in a way this
     * release can be sure about — unparseable, a RETIRED key, or a KNOWN key of the wrong type. A key it
     * simply does not recognise is ignored with a warning, because it may be a newer release's key and
     * this file is shared by every repo on the machine.
     */
    load(homeDir: string = os.homedir()): HomeConfig {
        const raw = this.readIfPresent(this.configPath(homeDir));
        // THE ABSENT-FILE STATE, and the ONE place it is constructed. Every flag is off — the same value
        // a present file that does not name the key gets, so "no file" and "file that ignores this key"
        // can never disagree. Spelled out rather than defaulted in the constructor — see the note there
        // on why a defaulted parameter is a shim.
        if (raw === null) {
            return new HomeConfig(
                DEFAULT_MAX_CONCURRENT_BUILDS, MARK_FROM_RAM_WHEN_ABSENT, MARK_FROM_RAM_WHEN_ABSENT, MARK_FROM_RAM_WHEN_ABSENT,
                NO_PRIORITY_REPOS,
                MARK_FROM_RAM_WHEN_ABSENT, DEFAULT_KIND_PRIORITY, EXPERIMENT_OFF_WHEN_ABSENT);
        }
        return this.validate(this.parse(raw, this.configPath(homeDir)), this.configPath(homeDir));
    }

    /**
     * True when `candidate` names `~/.webpieces/config.json`, in any of the forms an agent writes it:
     * an absolute path, a `~/`-prefixed path, or one still spelled `$HOME/…` / `${HOME}/…`.
     *
     * This is what the hook guards call to grant the file an unconditional Write/Edit PASS. Without it a
     * strict loader could reject the file while the guards blocked the edit that would fix it — the one
     * wedge webpieces.config.json is already immune to, and the reason its own carve-out exists.
     */
    isHomeConfigPath(candidate: string, homeDir: string = os.homedir()): boolean {
        if (candidate.trim() === '') return false;
        return path.resolve(this.expandHome(candidate.trim(), homeDir)) === path.resolve(this.configPath(homeDir));
    }

    // `~`, `$HOME` and `${HOME}` at the FRONT only — a home reference anywhere else is not a home path.
    private expandHome(candidate: string, homeDir: string): string {
        if (candidate === '~') return homeDir;
        for (const prefix of ['~/', '$HOME/', '${HOME}/']) {
            if (candidate.startsWith(prefix)) return path.join(homeDir, candidate.slice(prefix.length));
        }
        return candidate;
    }

    /**
     * The file's bytes, or null meaning "no such file — the user did not opt in".
     *
     * EVERY read failure is null. This is the single most important behaviour in the file: the absent
     * path is the path every consumer of these packages is on, and it may never reach an error branch.
     * An error code outside ABSENT_ERROR_CODES is genuinely exceptional (EIO, EBUSY) and is rethrown,
     * because silently disabling on a failing disk would be its own kind of lie.
     */
    private readIfPresent(file: string): string | null {
        // webpieces-disable no-unmanaged-exceptions -- chokepoint: this catch IS the "you have no such file"
        // decision, and that decision may never surface as a failure to a user who never created the file
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            return fs.readFileSync(file, 'utf8');
        } catch (err: unknown) {
            const error = toError(err);
            if (this.isAbsent(error)) return null;
            throw error;
        }
    }

    private isAbsent(error: Error): boolean {
        // webpieces-disable no-any-unknown -- node attaches `code` to fs errors without typing it on Error
        const code = (error as unknown as Record<string, unknown>)['code'];
        return typeof code === 'string' && ABSENT_ERROR_CODES.includes(code);
    }

    // A readable file that is not a JSON object is a WRONG file, not an absent one — hence the throw.
    // webpieces-disable no-any-unknown -- an unvalidated user-authored document; every field is narrowed below
    private parse(raw: string, file: string): Record<string, unknown> {
        // webpieces-disable no-unmanaged-exceptions -- chokepoint: JSON.parse's own message is useless to an
        // agent on its own, so it is re-thrown as the InformAiError that names the file and the fix
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            // webpieces-disable no-any-unknown -- opaque parsed JSON, narrowed immediately below
            const parsed: unknown = JSON.parse(raw);
            if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
                throw new InformAiError(this.error(file, 'the file must contain a single JSON OBJECT, e.g. {}.'));
            }
            // webpieces-disable no-any-unknown -- narrowed to a non-null, non-array object one line above
            return parsed as Record<string, unknown>;
        } catch (err: unknown) {
            const error = toError(err);
            if (error instanceof InformAiError) throw error;
            throw new InformAiError(this.error(file, `the file is not valid JSON (${error.message}).`), { cause: error });
        }
    }

    // webpieces-disable no-any-unknown -- see parse(); the document is user-authored and unvalidated
    private validate(raw: Record<string, unknown>, file: string): HomeConfig {
        this.docKeys.assertAreStrings(raw, '', (m: string): string => this.error(file, m));
        this.warnUnknownKeys(Object.keys(raw), ALLOWED_TOP_LEVEL, '');
        const section = raw[HOME_EXPERIMENTAL_SECTION];
        if (section !== undefined && (typeof section !== 'object' || section === null || Array.isArray(section))) {
            throw new InformAiError(this.error(file, `"${HOME_EXPERIMENTAL_SECTION}" must be a JSON object.`));
        }
        // webpieces-disable no-any-unknown -- narrowed to a non-null, non-array object one line above
        const experimental = (section ?? {}) as Record<string, unknown>;
        this.docKeys.assertAreStrings(experimental, `${HOME_EXPERIMENTAL_SECTION}.`,
            (m: string): string => this.error(file, m));
        this.warnUnknownKeys(Object.keys(experimental), ALLOWED_EXPERIMENTAL, `${HOME_EXPERIMENTAL_SECTION}.`);
        const refuse = this.positiveNumberOrAbsent(raw, HOME_KEY_BUILD_MEMORY_REFUSE_MARK_GB, file) ?? MARK_FROM_RAM_WHEN_ABSENT;
        const resume = this.positiveNumberOrAbsent(raw, HOME_KEY_BUILD_MEMORY_RESUME_MARK_GB, file) ?? MARK_FROM_RAM_WHEN_ABSENT;
        const kill = this.positiveNumberOrAbsent(raw, HOME_KEY_BUILD_MEMORY_KILL_MARK_GB, file) ?? MARK_FROM_RAM_WHEN_ABSENT;
        // (#1511) Only the marks the file NAMES are compared here; the daemon checks the resolved ones against RAM.
        const outOfOrder = new BuildMemoryMarkOrder().problem(resume, refuse, kill, null);
        if (outOfOrder !== '') {
            throw new InformAiError(this.error(file, `${outOfOrder}. Fix the values, or delete a mark to derive it ` +
                'from this machine\'s RAM (refuse 56/64, resume 45/64, kill 62/64).'));
        }
        const deployAdmit = this.positiveNumberOrAbsent(raw, HOME_KEY_DEPLOY_ADMIT_MARK_GB, file) ?? MARK_FROM_RAM_WHEN_ABSENT;
        // (#1508) Only against a refuse mark the file NAMES; the daemon checks the resolved pair.
        const deployProblem = new BuildMemoryMarkOrder().deployProblem(deployAdmit, refuse);
        if (deployProblem !== '') {
            throw new InformAiError(this.error(file, `${deployProblem}. Fix the values, or delete "${HOME_KEY_DEPLOY_ADMIT_MARK_GB}" ` +
                'to admit deploys below the resume mark.'));
        }
        return new HomeConfig(
            this.readOptionalPositiveInteger(raw, HOME_KEY_MAX_CONCURRENT_BUILDS, file, DEFAULT_MAX_CONCURRENT_BUILDS),
            refuse, resume, kill,
            this.stringListOrAbsent(raw, HOME_KEY_PRIORITY_REPOS, file,
                'repo names or absolute paths', '["monorepo-nx1"]', 'have no priority lane') ?? NO_PRIORITY_REPOS,
            deployAdmit,
            this.stringListOrAbsent(raw, HOME_KEY_KIND_PRIORITY, file, 'kinds of work, first listed waits first',
                JSON.stringify(DEFAULT_KIND_PRIORITY), 'wait builds first, then terraform, then deploys') ??
                DEFAULT_KIND_PRIORITY,
            this.readOptionalBoolean(experimental, HOME_KEY_ALLOW_AGENT_BRANCH_PUSH, file, EXPERIMENT_OFF_WHEN_ABSENT),
        );
    }

    /**
     * The `experimental.*` boolean reader. An absent key falls back to `whenAbsent`, which the caller states
     * OUT LOUD (`EXPERIMENT_OFF_WHEN_ABSENT`) rather than an "absent means false" buried here. A PRESENT key
     * of the wrong type is an ERROR: `"allowAgentBranchPush": "yes"` is a file somebody wrote wrongly, not a
     * file written for a different release, and guessing would turn it into a silent fallback to OFF.
     */
    // webpieces-disable no-any-unknown -- see parse()
    // eslint-disable-next-line @typescript-eslint/max-params
    private readOptionalBoolean(
        experimental: Record<string, unknown>, key: string, file: string, whenAbsent: boolean,
    ): boolean {
        const value = experimental[key];
        if (value === undefined) return whenAbsent;
        if (typeof value !== 'boolean') {
            throw new InformAiError(this.error(file,
                `"${HOME_EXPERIMENTAL_SECTION}.${key}" must be the boolean true or false, not ` +
                `${JSON.stringify(value)}. Remove the quotes, or delete the key.`));
        }
        return value;
    }

    /**
     * The optional numeric reader, and three rules apply: the
     * key is OPTIONAL (absent → `whenAbsent`, stated out loud by the caller), a PRESENT value of the
     * wrong type is an ERROR, and nothing here ever guesses.
     *
     * "Wrong type" is stricter than `typeof value === 'number'`, because for this key the wrong NUMBERS
     * are as meaningless as the wrong types: `0` is a machine that may never build, `-1` and `2.5` are
     * not counts of anything, and `NaN` compares false against every threshold and would silently
     * disable the check. A positive integer is the only value that means something, so it is the only
     * value accepted — and the rejection names the offending value.
     *
     * This does NOT soften the machine-global forward-compatibility rule: an UNKNOWN key is still
     * ignored with a warning. Only a key THIS release understands is type-checked, and no release of
     * webpieces has ever given `maxConcurrentBuilds` a non-numeric meaning.
     */
    // webpieces-disable no-any-unknown -- see parse()
    // eslint-disable-next-line @typescript-eslint/max-params
    private readOptionalPositiveInteger(
        section: Record<string, unknown>, key: string, file: string, whenAbsent: number,
    ): number {
        const value = section[key];
        if (value === undefined) return whenAbsent;
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
            throw new InformAiError(this.error(file,
                `"${key}" must be a POSITIVE WHOLE NUMBER (1 or more), not ${JSON.stringify(value)}. Write it as a ` +
                `bare JSON number, e.g. "${key}": ${String(whenAbsent)} — or delete the key to ` +
                `use the default of ${String(whenAbsent)}.`));
        }
        return value;
    }

    /**
     * `priorityRepos` (#1495) and `kindPriority` (#1504): the list when present and an array of non-empty
     * strings, null when ABSENT, and a REJECTION naming the value for anything else.
     */
    // eslint-disable-next-line @typescript-eslint/max-params
    private stringListOrAbsent(
        // webpieces-disable no-any-unknown -- see parse()
        section: Record<string, unknown>, key: string, file: string, what: string, example: string, absentMeans: string,
    ): readonly string[] | null {
        const value = section[key];
        if (value === undefined) return null;
        if (!Array.isArray(value) || value.some((v: unknown): boolean => typeof v !== 'string' || v.trim() === '')) {
            throw new InformAiError(this.error(file,
                `"${key}" must be a JSON ARRAY of ${what}, not ${JSON.stringify(value)}. ` +
                `Write it as e.g. "${key}": ${example} — or delete the key to ${absentMeans}.`));
        }
        // webpieces-disable no-any-unknown -- elements of a parsed JSON array, every one checked to be a string above
        return value.map((v: unknown): string => String(v).trim());
    }

    /**
     * A build-daemon GB mark (#1511): its value when present and a positive number (a fraction is fine —
     * 44.5 GB is a real mark), null when ABSENT, and a REJECTION naming the value for anything else.
     */
    // webpieces-disable no-any-unknown -- see parse()
    private positiveNumberOrAbsent(section: Record<string, unknown>, key: string, file: string): number | null {
        const value = section[key];
        if (value === undefined) return null;
        if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
            throw new InformAiError(this.error(file,
                `"${key}" must be a POSITIVE NUMBER of GB, not ${JSON.stringify(value)}. Write it as a bare JSON ` +
                `number, e.g. "${key}": ${String(MARK_EXAMPLE_GB)} — or delete the key to derive it from this ` +
                'machine\'s RAM.'));
        }
        return value;
    }

    /**
     * The understood keys AT ONE LEVEL, rendered from the allow-list rather than hand-listed — and
     * rendered at the level the reader's key was actually found, so a mistyped SECTION is answered with
     * the sections and a mistyped FLAG with the flags. The hand-listed version named two keys and went
     * stale the moment a third arrived, telling an agent its brand-new key was not accepted while the
     * validator right above accepted it.
     */
    private quotedKeys(allowed: readonly string[], prefix: string): string {
        if (allowed.length === 0) return 'nothing';
        return allowed.map((key: string): string => `"${prefix}${key}"`).join(', ');
    }

    /**
     * An unknown key is IGNORED — see the class docblock for why this one file cannot reject it — but it
     * is never SILENT. The warning is the entire mitigation for the cost of ignoring, so it says both
     * things a reader needs: that the key did nothing, and what the understood keys are.
     *
     * ─── WHY THIS IS NOT THE "console side channel" SHAPE ────────────────────────────────────────────
     * That shape is a rule or a library reporting a FAILURE — or a cure for one — by printing it instead
     * of throwing a structured value to the one top-level handler. This is the opposite case, and the
     * distinction is the entire subject of this change: an unknown key here is NOT a failure. The load
     * SUCCEEDS, a valid HomeConfig is returned, every caller proceeds normally, and there is no cure the
     * reader is obliged to apply — a key from a newer release is a CORRECT file being read by an older
     * validator. There is no throw this could be, because throwing is precisely the behaviour being
     * deleted here; and returning it would mean inventing a warnings channel through `load()` that no
     * caller has any reason to render.
     *
     * stderr, not stdout, for the usual reason: this runs inside hooks whose stdout is a JSON decision
     * and inside `wp-*` commands whose stdout is their real output, and neither may be polluted. It is
     * the same channel, with the same `[webpieces]` prefix, that `state-dir-migration.announce` already
     * uses in this package for the same category of finding — something a human may want to know about
     * and is not required to act on.
     */
    /**
     * The sentence for a flag a HUMAN ended, or '' when this key is not one.
     *
     * Consulted BEFORE the retired-near-miss hint and before the generic "typo or newer release" line,
     * because for these keys that generic line is actively misleading: it invites the reader to check
     * their spelling or upgrade, when the truth is that they spelled it correctly, they are on a new
     * enough release, and the thing they asked for now happens anyway.
     */
    private endedExperimentHint(dotted: string): string {
        const ended = ENDED_EXPERIMENTS.find((e: EndedExperiment): boolean => e.key === dotted);
        if (ended === undefined) return '';
        return ` That experiment ENDED in @webpieces ${ended.endedIn}. ${ended.note}`;
    }

    private warnUnknownKeys(found: string[], allowed: readonly string[], prefix: string): void {
        // ACCEPTED everywhere, ADVERTISED nowhere. A documentation key is not a setting, so it is
        // skipped here rather than added to the allowed lists: those lists are walked elsewhere to build
        // typed sample documents, and listing `_doc` under "Understood here" — or offering it as the
        // nearest match to a misspelled setting — would send someone hunting for what it configures.
        // It configures nothing.
        for (const key of found) {
            if (allowed.includes(key) || this.docKeys.isDocumentationKey(key)) continue;
            const dotted = `${prefix}${key}`;
            const near = this.nearestKnownKey(key, allowed);
            // A key spelled EXACTLY as an ended experiment or a retired key is that key — answered as such
            // before any did-you-mean, which would otherwise dress it up as a typo of a live key.
            const guess = this.endedExperimentHint(dotted)
                || this.exactRetiredHint(dotted)
                || (near !== '' ? ` Did you mean "${prefix}${near}"?` : '')
                || this.nearRetiredHint(dotted)
                || ' If it is a typo, fix the spelling; if it is from a NEWER @webpieces than this repo pins, upgrade this repo to use it.';
            this.warn(
                `"${prefix}${key}" is not a key this @webpieces release understands, so it was IGNORED ` +
                `and had NO effect.${guess} Understood here: ${this.quotedKeys(allowed, prefix)}.`);
        }
    }

    /**
     * An EXACT retired key (#1495), answered with its migration instruction — or '' when it is not one. It is
     * IGNORED with that instruction, never rejected, because one machine-global file is read by old and new
     * releases at once.
     */
    private exactRetiredHint(dottedKey: string): string {
        const entry = RETIRED_HOME_CONFIG_KEYS.find((e: RetiredHomeConfigKey): boolean => e.key === dottedKey);
        if (entry === undefined) return '';
        const destination = entry.movedTo === '' ? 'it was removed with no replacement' : `it moved to "${entry.movedTo}"`;
        return ` That key is RETIRED: ${destination}. ${entry.instruction}`;
    }

    /**
     * A near-miss of a RETIRED key, pointed at its migration — or '' when nothing retired is close.
     *
     * Without the distance-2 match, `captureBuildGateLogg` — one stray character away, and a far likelier
     * thing to type — would fall through to the generic "IGNORED, might be from a newer release" line.
     *
     * It only ever produces a WARNING, never a throw: this release cannot know whether the reader meant
     * the retired key or a newer one, and guessing wrong in the throwing direction is what the whole
     * change is about. Known keys are matched first, so a typo of a LIVE key is never answered with a
     * dead one.
     */
    private nearRetiredHint(dottedKey: string): string {
        for (const entry of RETIRED_HOME_CONFIG_KEYS) {
            if (this.editDistance(dottedKey.toLowerCase(), entry.key.toLowerCase()) > 2) continue;
            const destination = entry.movedTo === ''
                ? 'it was removed with no replacement'
                : `it moved to "${entry.movedTo}"`;
            return ` Did you mean the RETIRED key "${entry.key}"? If so, ${destination}. ${entry.instruction}`;
        }
        return '';
    }

    // One shape for every non-fatal finding, matching state-dir-migration's `[webpieces] <what>:` prefix
    // so a reader can tell at a glance which subsystem is talking.
    //
    // ONCE PER PROCESS, keyed by the notice's full text (issue #1507). `wp-buildd` lives for hours and
    // re-reads this file on every admission decision, on purpose, so a settings change applies without a
    // restart; printing on every read buried its log under thousands of copies of the same ended-experiment
    // notices. Only the NOTICE is deduplicated — the file is still read and validated live on every load.
    // The text names the key, so a newly added unknown key is a new notice and is still printed. A
    // short-lived `wp-*` command or hook is one process, so it still prints each notice once per run.
    private warn(message: string): void {
        if (this.printedNotices.has(message)) return;
        this.printedNotices.add(message);
        process.stderr.write(`[webpieces] ~/.webpieces/config.json: ${message}\n`);
    }

    /**
     * The closest understood key within two edits, or '' when nothing is close.
     *
     * This used to be a case-insensitive EQUALITY test, which was adequate while an unknown key was a
     * hard error — the error itself was the signal, and the suggestion only saved a reading. Now the
     * suggestion IS the signal, so it has to catch the typos an equality test misses: a doubled letter,
     * a dropped one, a transposition, a stray trailing character (`orphan-dir-sweeped`). Two is the
     * useful threshold — it covers every one of those and still refuses to guess for a genuinely new
     * key, which is the case that must NOT be dressed up as a typo.
     */
    private nearestKnownKey(key: string, allowed: readonly string[]): string {
        let best = '';
        let bestDistance = 3;
        for (const candidate of allowed) {
            const distance = this.editDistance(key.toLowerCase(), candidate.toLowerCase());
            if (distance >= bestDistance) continue;
            bestDistance = distance;
            best = candidate;
        }
        return best;
    }

    /** Ordinary Levenshtein distance, one row at a time — the key names are short and this runs once. */
    private editDistance(a: string, b: string): number {
        let previous: number[] = [];
        for (let j = 0; j <= b.length; j += 1) previous.push(j);
        for (let i = 1; i <= a.length; i += 1) {
            const current: number[] = [i];
            for (let j = 1; j <= b.length; j += 1) {
                const substitution = previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1);
                current.push(Math.min(substitution, previous[j] + 1, current[j - 1] + 1));
            }
            previous = current;
        }
        return previous[b.length];
    }

    // One shape for every rejection: what is wrong, in which file, and the fact that deleting the file is
    // always a legal fix — because the file is optional, and "no file" is a fully supported state.
    private error(file: string, detail: string): string {
        return `[~/.webpieces/config.json] ${detail}\n\n` +
            `File: ${file}\n` +
            `This machine-local preference file is OPTIONAL and EXPERIMENTAL. Editing it is always ` +
            `permitted, even while it is invalid, and deleting it outright is a valid fix — with no such ` +
            `file every webpieces command behaves exactly as it does by default.`;
    }
}
