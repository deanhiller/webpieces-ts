/**
 * One retired `~/.webpieces/config.json` key and the mechanical edit that replaces it. Data-only.
 *
 * This mirrors `RetiredConfigKey` rather than reusing it: that table's entries carry a `scope`
 * (rule-name vs key-in-section) that describes webpieces.config.json's two-level layout and means
 * nothing here, and its `label` convention names that file's sections. One shared class covering both
 * would be a type with fields that are dead for half its instances.
 */
export class RetiredHomeConfigKey {
    // Dotted path exactly as it appears in the file, e.g. `experimental.captureBuildGateLog`.
    key: string;
    // Where the value goes now. Empty when the key is deleted outright.
    movedTo: string;
    // The imperative fix, written for the agent that will apply it verbatim.
    instruction: string;

    constructor(key: string, movedTo: string, instruction: string) {
        this.key = key;
        this.movedTo = movedTo;
        this.instruction = instruction;
    }
}

/**
 * Every retired home-config key — the ONE place in the codebase where a dead home-config key may be
 * named, exactly as `RETIRED_CONFIG_KEYS` is for webpieces.config.json. Newest at the bottom.
 *
 * When you retire a key here, DELETE its read path in the same change. Its value is then IGNORED, and the
 * load prints the key's instruction as a one-line `[webpieces]` notice — it is NEVER rejected (#1495).
 * Dean, on #1495: "`~/.webpieces/config.json` must ALWAYS be fully optional, because many webpieces
 * versions run on one machine at once … a NEWER release seeing a retired key … ignores it and at most prints
 * a one-line notice saying it can be deleted — it must NOT reject the file." `home-config.spec.ts` asserts
 * every entry below loads, has no effect, and prints its instruction.
 */
export const RETIRED_HOME_CONFIG_KEYS: readonly RetiredHomeConfigKey[] = [
    // `captureBuildGateLog` was the working name while the build-log feature was being built, and it
    // appears in the branch history and in in-flight drafts, so it is exactly the spelling an agent
    // reconstructing the file from memory will type. It never shipped in a release; it is listed so that
    // typing it produces the DELETION instruction rather than a bare "unknown key". It used to point at
    // `experimental.buildGateLogCapture`; that key is itself gone now (capture is unconditional), so the
    // destination is "no replacement, delete it" and this entry is the only place either name survives.
    new RetiredHomeConfigKey(
        'experimental.captureBuildGateLog', '',
        'Delete the key. Capturing the build gate\'s output to a log file is no longer optional — every ' +
        'build the PR gate runs writes its full output to a file and prints a "FullLog :" pointer at it.',
    ),
    // #1511 replaced the build daemon's two-mark band (#1495) with three marks. Both old keys SHIPPED, so a
    // machine's file may carry them and older releases on the same machine still read them: a notice, never a
    // rejection, and never an alias — their values are ignored by this release.
    new RetiredHomeConfigKey(
        'buildMemoryLowMarkGb', 'buildMemoryResumeMarkGb',
        'Its value is IGNORED by this release: the build daemon now uses three marks (#1511). Add ' +
        '"buildMemoryResumeMarkGb" — after builds were made to wait, admission resumes once used memory cools to ' +
        'it. Delete the old key once no repo on this machine pins a release from before #1511, which still reads it.',
    ),
    new RetiredHomeConfigKey(
        'buildMemoryHighMarkGb', 'buildMemoryRefuseMarkGb',
        'Its value is IGNORED by this release: the build daemon now uses three marks (#1511). Add ' +
        '"buildMemoryRefuseMarkGb" (new builds wait from here) and "buildMemoryKillMarkGb" (the newest build is ' +
        'stopped from here — the old high mark\'s pre-empting role). Delete the old key once no repo on this machine ' +
        'pins a release from before #1511, which still reads it.',
    ),
    // #1508 deleted #1504's backlog refusal of builds outright (Dean: builds are never refused). It SHIPPED, so a
    // machine's file may carry it and older releases still read it: a notice, never a rejection, never an alias.
    new RetiredHomeConfigKey(
        'maxWaitingBuilds', '',
        'Its value is IGNORED by this release: the build daemon never refuses a build any more (#1508) — builds ' +
        'only wait for memory and slots. Deploys are the work turned away now, by "deployAdmitMarkGb". Delete the ' +
        'key once no repo on this machine pins a release from before #1508, which still reads it.',
    ),
];

/**
 * An experiment a HUMAN ended, and the sentence that says so.
 *
 * Distinct from `RETIRED_HOME_CONFIG_KEYS`, and deliberately not merged with it: a retired key is a
 * HARD FAILURE on exact match, which is too harsh for a machine-global hand-authored file — somebody
 * who opted INTO a behaviour they now get unconditionally must not have their shell broken for saying
 * yes early. So an ended experiment falls through to the unknown-key WARNING, and this table only
 * makes that warning SAY something.
 *
 * The gap it closes is the one that produced this table. `buildGateLogCapture` was deleted and capture
 * made unconditional; its owner's config still said `true`, and every `wp-*` run told him only that the
 * key "is not a key this @webpieces release understands" — which reads like a typo or a version skew,
 * not like an answer. His actual question was "how did that happen?", and nothing on screen answered it.
 */
export class EndedExperiment {
    // Dotted path exactly as it appears in the file.
    key: string;
    // The release in which the experiment ended.
    endedIn: string;
    // What replaced it, and what to do with the key now. Written for whoever reads the warning.
    note: string;

    constructor(key: string, endedIn: string, note: string) {
        this.key = key;
        this.endedIn = endedIn;
        this.note = note;
    }
}

/**
 * The release issue #1494's three endings ship in. The exact number is assigned at publish, so this names
 * the last release that still READ the keys rather than guess the next one.
 */
const AFTER_ISSUE_1494_RELEASE = 'the release after 0.4.1025 (#1494)';
/**
 * The release line the build daemon (#1495) shipped after. The exact release number is assigned at publish,
 * so the note names the last release that still READ the ended keys rather than guess the next one.
 */
const AFTER_BUILD_QUEUE_RELEASE = 'the release after 0.4.1025 (#1495)';

export const ENDED_EXPERIMENTS: readonly EndedExperiment[] = [
    new EndedExperiment(
        'experimental.buildGateLogCapture', '0.4.693',
        'Capturing the build gate\'s output to a log file is UNCONDITIONAL now, so this flag switches ' +
        'nothing — you already have what it asked for. Delete the key.'),
    new EndedExperiment(
        'singleRoundReview', '0.4.816',
        'A human ended this experiment in issue #1045. Delete the machine-local key and set the repository\'s ' +
        'required commands.pr-gate.maxReviewerRounds to 1 for the supported one-review policy.'),
    // ENDED by a human on issue #1494 — Dean, 2026-12-03: "I think all our experiments are done honestly."
    // `whole-repo-build-guard` and `orphan-dir-sweep`: "permanent, always ON for everyone. Delete the flag
    // and its OFF branch". `turnOffAllReviewers`: "DELETE the kill switch. Reviewers can no longer be
    // switched off machine-wide." His constraint on the same issue: a newer release seeing a retired key
    // "ignores it and at most prints a one-line notice saying it can be deleted — it must NOT reject the
    // file", because older releases on the same machine still read it. Hence ENDED_EXPERIMENTS (a notice),
    // never RETIRED_HOME_CONFIG_KEYS.
    new EndedExperiment(
        'experimental.whole-repo-build-guard', AFTER_ISSUE_1494_RELEASE,
        'whole-repo-build-guard is permanent and always ON for everyone, so this key switches nothing. ' +
        'Delete it once no repo on this machine pins 0.4.1025 or older — those releases still read it.'),
    new EndedExperiment(
        'experimental.orphan-dir-sweep', AFTER_ISSUE_1494_RELEASE,
        'wp-sync-main now ALWAYS archives orphan directories (recoverable under .webpieces/trash/), so this ' +
        'key switches nothing. Delete it once no repo on this machine pins 0.4.1025 or older.'),
    new EndedExperiment(
        'experimental.turnOffAllReviewers', AFTER_ISSUE_1494_RELEASE,
        'The reviewer kill switch is DELETED: reviewers can no longer be switched off machine-wide. For an ' +
        'emergency, use a /hotfix/ branch and pnpm wp-upsert-hotfix-pr <tracker> <number>, which never spawns reviewers. ' +
        'Delete the key once no repo on this machine pins 0.4.1025 or older.'),
    // ENDED by a human on #1495 — "Remove (experiment ENDED — Dean's explicit decision, 2026-12-03):
    // `experimental.buildQueueMemoryGuard`, the 0.4.1023 per-repo expected-peak admission … the per-process MEM
    // sampling, and the file-lock queue's admission logic" and "`maxConcurrentBuilds` stops being experimental:
    // a normal top-level `~/.webpieces/config.json` key, default 20 … Not an experiment (Dean): ships ON for
    // everyone." The keys stay READABLE by older releases on the same machine, so they are notices, not errors.
    new EndedExperiment(
        'experimental.maxConcurrentBuilds', AFTER_BUILD_QUEUE_RELEASE,
        'Every build now goes through the build daemon (wp-buildd), on for everyone, so this no longer turns ' +
        'anything on. The emergency cap is the TOP-LEVEL "maxConcurrentBuilds" (default 20). Delete this key once ' +
        'no repo on this machine pins 0.4.1025 or older — those releases still read it to turn their queue on.'),
    new EndedExperiment(
        'experimental.buildQueueMemoryGuard', AFTER_BUILD_QUEUE_RELEASE,
        'The build daemon decides admission by used-memory marks instead (top-level "buildMemoryRefuseMarkGb", ' +
        '"buildMemoryResumeMarkGb" and "buildMemoryKillMarkGb", defaulting to 56/64, 45/64 and 62/64 of RAM). ' +
        'Delete this key once no repo on this machine ' +
        'pins 0.4.1025 or older.'),
];
