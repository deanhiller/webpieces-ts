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
 * How many builds may be live on this machine at once. The FIRST NUMERIC key in this file — see
 * `readOptionalPositiveInteger` for why "known key, wrong type → REJECT" applies to it.
 * applies to the booleans.
 *
 * ABSENT: `pnpm wp-build` refuses past `DEFAULT_MAX_CONCURRENT_BUILDS` and nothing else is limited —
 * exactly the behaviour before #1474. PRESENT: the machine-wide build queue is ON (`HomeConfig.buildQueue`)
 * and every build path waits for one of this many slots; nothing refuses.
 */
export const HOME_KEY_MAX_CONCURRENT_BUILDS = 'maxConcurrentBuilds';
/**
 * The build queue's MEMORY GUARD (#1477): a positive whole number of MB. EXPERIMENTAL, and OFF unless this
 * machine writes it — absent is OFF, with no default threshold, per `.claude/rules/experiments.md`.
 *
 * PRESENT (and the queue on — it does nothing without `maxConcurrentBuilds`): a free slot is NOT taken
 * while the machine is under memory pressure (WARN or CRITICAL), while swap in use has grown by
 * `MEMORY_GUARD_SWAP_RISE_MB` or more since the last `MEM` row, or while the PROJECTED available memory
 * (#1482) would not stay above THIS many MB: available now, less what the running builds are still expected
 * to grow by, less the new build's expected peak — both from `build-memory.json`'s per-repo+stage profiles
 * (`BuildMemoryProfiles`). The build stays at the head of the queue and re-checks on the next poll; its
 * status line and a `HOLD` ledger row say why. With zero builds running it is always admitted, whatever the
 * memory — a box that is simply low on RAM must still make progress.
 *
 * Read LIVE, like `maxConcurrentBuilds` (#1482): a waiting build re-reads both on every poll
 * (`BuildQueueLimits`), so turning the guard on or off reaches builds that are already waiting.
 *
 * ABSENT: memory is still LOGGED (`MEM` rows, whenever the queue is on) and never decides anything.
 */
export const HOME_KEY_BUILD_QUEUE_MEMORY_GUARD = 'buildQueueMemoryGuard';

/**
 * The default for `maxConcurrentBuilds` when it is absent.
 *
 * Three, because contention between agents running full sweeps at once was measured at ~3.2x total test
 * time (`.claude/rules/build-verification.md` § "What actually makes builds slow"), and a fourth simultaneous build
 * is well past the
 * point where anybody gains anything. It is a NUMBER rather than an on/off flag because the useful
 * machine-to-machine difference here is core count, not opinion. "0 builds allowed" would be a machine
 * that cannot build at all.
 */
export const DEFAULT_MAX_CONCURRENT_BUILDS = 3;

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
export const ALLOWED_TOP_LEVEL: readonly string[] = [HOME_EXPERIMENTAL_SECTION];
/**
 * The understood `experimental.*` keys, by VALUE TYPE — because the spec walks these lists to build a
 * sample document, and a sample that wrote the wrong type into a key would be rejected by the very loader
 * it is testing. Every understood key is numeric today; the boolean list went with the three experiments
 * a human ended on issue #1494. A future boolean key gets its own list beside this one.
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
export const ALLOWED_EXPERIMENTAL_NUMBERS: readonly string[] = [
    HOME_KEY_MAX_CONCURRENT_BUILDS, HOME_KEY_BUILD_QUEUE_MEMORY_GUARD,
];
export const ALLOWED_EXPERIMENTAL: readonly string[] = [...ALLOWED_EXPERIMENTAL_NUMBERS];
