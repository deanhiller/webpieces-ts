import { specTempDirs } from '@webpieces/tooling-testkit';
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { InformAiError } from '@webpieces/tooling-common';
import { toError } from '@webpieces/tooling-common/to-error';
import {
    DEFAULT_MAX_CONCURRENT_BUILDS, HomeConfig, HomeConfigService, RETIRED_HOME_CONFIG_KEYS, ENDED_EXPERIMENTS,
    HOME_EXPERIMENTAL_SECTION,
    HOME_KEY_MAX_CONCURRENT_BUILDS,
    HOME_KEY_BUILD_MEMORY_REFUSE_MARK_GB, HOME_KEY_BUILD_MEMORY_RESUME_MARK_GB, HOME_KEY_BUILD_MEMORY_KILL_MARK_GB,
    HOME_KEY_PRIORITY_REPOS,
    HOME_KEY_ALLOW_AGENT_BRANCH_PUSH, ALLOWED_EXPERIMENTAL_BOOLEANS,
    ALLOWED_EXPERIMENTAL, ALLOWED_TOP_LEVEL, ALLOWED_TOP_LEVEL_NUMBERS, ALLOWED_TOP_LEVEL_STRING_LISTS,
    HOME_KEY_DOC, HOME_KEY_AI_DOC, DOCUMENTATION_KEYS,
} from './home-config';


const dirs: string[] = [];

afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** A fake HOME. Nothing in this suite may touch the real `~/.webpieces/config.json`. */
function fakeHome(): string {
    const dir = specTempDirs.make('wp-homeconf-');
    dirs.push(dir);
    return dir;
}

/**
 * A sample value for an understood `experimental.*` key that the loader cannot be reading by accident, so a
 * key read correctly beside an unknown one is actually proven. Every such key today is an OFF-by-default
 * boolean, so the sample is `true`; a key of another type walks through here automatically.
 */
function nonDefaultValueFor(key: string): boolean {
    void key;
    return true;
}

/**
 * A sample of the right type for every TOP-LEVEL setting (#1495) — walked off the exported lists, so a new
 * top-level key is covered by the cross-version invariants the moment it is added.
 */
// webpieces-disable no-any-unknown -- a JSON document under construction
function topLevelSample(omit = ''): Record<string, unknown> {
    // webpieces-disable no-any-unknown -- ditto
    const doc: Record<string, unknown> = {};
    // The three memory marks must stay in order (resume < refuse < kill, #1511), so they get ordered samples.
    const ordered: Record<string, number> = {
        [HOME_KEY_BUILD_MEMORY_RESUME_MARK_GB]: 6, [HOME_KEY_BUILD_MEMORY_REFUSE_MARK_GB]: 7, [HOME_KEY_BUILD_MEMORY_KILL_MARK_GB]: 8,
    };
    for (const key of ALLOWED_TOP_LEVEL_NUMBERS) if (key !== omit) doc[key] = ordered[key] ?? 7;
    for (const key of ALLOWED_TOP_LEVEL_STRING_LISTS) if (key !== omit) doc[key] = ['some-repo'];
    return doc;
}

function writeConfig(home: string, contents: string): string {
    const p = path.join(home, '.webpieces', 'config.json');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, contents);
    return p;
}

/**
 * Everything the loader wrote to stderr while `body` ran. The unknown-key WARNING is now the entire
 * mitigation for ignoring a key, so it is a behaviour with tests, not incidental logging — which means
 * the suite has to read the channel it actually goes to.
 */
function captureWarnings(body: () => void): string {
    const original = process.stderr.write.bind(process.stderr);
    let captured = '';
    // webpieces-disable no-any-unknown -- matching node's own overloaded write() signature to restore it
    process.stderr.write = ((chunk: unknown): boolean => { captured += String(chunk); return true; }) as
        typeof process.stderr.write;
    // webpieces-disable no-unmanaged-exceptions -- chokepoint: stderr MUST be restored even when body throws
    // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
    try {
        body();
    } finally {
        process.stderr.write = original;
    }
    return captured;
}

function loadError(home: string): InformAiError {
    let caught: Error | null = null;
    // webpieces-disable no-unmanaged-exceptions -- chokepoint: the rejection IS the assertion subject
    // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
    try {
        new HomeConfigService().load(home);
    } catch (err: unknown) {
        const error = toError(err);
        caught = error;
    }
    if (caught === null) throw new Error('the home config was expected to be REJECTED and was not');
    expect(caught).toBeInstanceOf(InformAiError);
    return caught as InformAiError;
}

/**
 * ══ THE CASE THAT PROTECTS EVERY OTHER USER OF THESE PACKAGES ═══════════════════════════════════════
 *
 * `~/.webpieces/config.json` is OPTIONAL and EXPERIMENTAL, and essentially nobody has one. For all of
 * them the loader must return all-defaults SILENTLY: no throw, no warning, no file created, no
 * behaviour change of any kind. Absence is not a wrong format — it is the normal, supported state, and
 * it is the one path that may never reach an error branch.
 *
 * If any test in this block goes red, the change is wrong regardless of what else passes.
 */
describe('ABSENT ~/.webpieces/config.json — the default state, and never an error', () => {
    it('returns all-defaults when the file does not exist', () => {
        expect(new HomeConfigService().load(fakeHome()).maxConcurrentBuilds).toBe(DEFAULT_MAX_CONCURRENT_BUILDS);
    });

    it('returns all-defaults when the ~/.webpieces DIRECTORY does not exist either', () => {
        const home = fakeHome();
        expect(fs.existsSync(path.join(home, '.webpieces'))).toBe(false);
        expect(new HomeConfigService().load(home).maxConcurrentBuilds).toBe(DEFAULT_MAX_CONCURRENT_BUILDS);
    });

    it('returns all-defaults when ~/.webpieces is a FILE rather than a directory (ENOTDIR)', () => {
        const home = fakeHome();
        fs.writeFileSync(path.join(home, '.webpieces'), 'not a directory\n');
        expect(new HomeConfigService().load(home).maxConcurrentBuilds).toBe(DEFAULT_MAX_CONCURRENT_BUILDS);
    });

    it('returns all-defaults when a DIRECTORY sits where config.json belongs (EISDIR)', () => {
        const home = fakeHome();
        fs.mkdirSync(path.join(home, '.webpieces', 'config.json'), { recursive: true });
        expect(new HomeConfigService().load(home).maxConcurrentBuilds).toBe(DEFAULT_MAX_CONCURRENT_BUILDS);
    });

    it('returns all-defaults when the file is unreadable (EACCES)', () => {
        // Running as root defeats mode bits, so the case is unobservable there.
        if (process.getuid !== undefined && process.getuid() === 0) return;
        const home = fakeHome();
        const p = writeConfig(home, '{}');
        fs.chmodSync(p, 0o000);
        expect(new HomeConfigService().load(home).maxConcurrentBuilds).toBe(DEFAULT_MAX_CONCURRENT_BUILDS);
        fs.chmodSync(p, 0o600);
    });

    it('creates nothing on disk when the file is absent', () => {
        const home = fakeHome();
        new HomeConfigService().load(home);
        expect(fs.readdirSync(home)).toEqual([]);
    });

    /**
     * THE OUTAGE REGRESSION. The first release of this flag failed at config LOAD when nothing declared
     * it, which blocked every tool call on every machine that had no such file — and "the file does not
     * exist" is essentially every machine. Loading must therefore be silent and total: no throw, every
     * flag readable, nothing written.
     */
    it('does not THROW at LOAD when the file is missing — the shape of the original outage', () => {
        const home = fakeHome();
        expect((): HomeConfig => new HomeConfigService().load(home)).not.toThrow();
        const loaded = new HomeConfigService().load(home);
        expect(loaded.maxConcurrentBuilds).toBe(DEFAULT_MAX_CONCURRENT_BUILDS);
        expect(loaded.priorityRepos).toEqual([]);
    });
});

/**
 * ══ ISSUE #1494 — three ENDED experiments, and the file must STILL LOAD ═══════════════════════════════
 *
 * Dean ended `whole-repo-build-guard`, `orphan-dir-sweep` and `turnOffAllReviewers` on issue #1494, with a
 * hard constraint: ONE `~/.webpieces/config.json` is read by OLD and NEW releases at once, so a newer
 * release meeting a retired key "ignores it and at most prints a one-line notice saying it can be deleted —
 * it must NOT reject the file". These tests pin that from the reader's seat: a real file, the real loader,
 * and what it prints.
 */
describe('ENDED experiments (#1494) — a file still carrying them loads, with a one-line notice each', () => {
    const ENDED_1494 = ['whole-repo-build-guard', 'orphan-dir-sweep', 'turnOffAllReviewers'];

    it('records all three in ENDED_EXPERIMENTS, never in the hard-failing RETIRED_HOME_CONFIG_KEYS', () => {
        for (const key of ENDED_1494) {
            const dotted = `${HOME_EXPERIMENTAL_SECTION}.${key}`;
            expect(ENDED_EXPERIMENTS.map((e) => e.key), dotted).toContain(dotted);
            expect(RETIRED_HOME_CONFIG_KEYS.map((r) => r.key), dotted).not.toContain(dotted);
            expect(ALLOWED_EXPERIMENTAL, dotted).not.toContain(key);
        }
    });

    it('loads a file carrying every ended key, in BOTH values, PLUS unknown future keys — no rejection', () => {
        for (const value of [true, false]) {
            const home = fakeHome();
            const experimental: Record<string, unknown> = { someFutureFlag: true };
            for (const key of ENDED_1494) experimental[key] = value;
            writeConfig(home, JSON.stringify({
                futureSection: { anything: 1 }, [HOME_KEY_MAX_CONCURRENT_BUILDS]: 5, experimental,
            }));
            let loaded: HomeConfig | null = null;
            const warnings = captureWarnings((): void => { loaded = new HomeConfigService().load(home); });
            // It LOADED, and the one key this release still reads was read — the ended keys changed nothing.
            expect(loaded).not.toBeNull();
            expect((loaded as unknown as HomeConfig).maxConcurrentBuilds).toBe(5);
            // ONE notice line per ended key, naming it, saying it ended and that it can be deleted.
            for (const key of ENDED_1494) {
                const lines = warnings.split('\n').filter((l: string): boolean => l.includes(`"experimental.${key}"`));
                expect(lines, key).toHaveLength(1);
                expect(lines[0]).toContain('That experiment ENDED');
                expect(lines[0]).toContain('Delete');
            }
        }
    });

    it('tells a turnOffAllReviewers holder where emergencies go now, rather than that it was a typo', () => {
        const home = fakeHome();
        writeConfig(home, JSON.stringify({ experimental: { turnOffAllReviewers: true } }));
        const warnings = captureWarnings((): void => { new HomeConfigService().load(home); });
        expect(warnings).toContain('wp-upsert-hotfix-pr');
        expect(warnings).not.toContain('If it is a typo');
    });
});

/**
 * A file that EXISTS was deliberately created, so from here the policy is webpieces.config.json's: reject
 * the wrong shape and name the exact fix. There is no `??` fallback and no silently-ignored key — an
 * accepted shape is never migrated, and every reader of this file is a coding agent.
 */
describe('PRESENT ~/.webpieces/config.json — rejected shapes', () => {
    /**
     * ══ THE CROSS-VERSION INVARIANT — no key here may ever become REQUIRED ══════════════════════════
     *
     * This file is MACHINE-GLOBAL and the repos on a machine pin DIFFERENT webpieces releases. A
     * required key makes the set of valid files EMPTY: omit it and the new release rejects the file,
     * add it and every older release rejects it as unknown. Both rejections block.
     *
     * So every key must load from a file that does not mention it. The test below enumerates the accepted
     * TOP-LEVEL keys one at a time and asserts each is independently omittable, and the one after it does
     * the same for every understood `experimental.*` key, so a key added to either list is walked too.
     */
    it('accepts a file that omits ANY understood experimental key', () => {
        expect(ALLOWED_EXPERIMENTAL).toEqual([...ALLOWED_EXPERIMENTAL_BOOLEANS]);
        expect(ALLOWED_TOP_LEVEL).toContain(HOME_EXPERIMENTAL_SECTION);
        for (const omitted of ALLOWED_EXPERIMENTAL) {
            const experimental: Record<string, boolean> = {};
            for (const key of ALLOWED_EXPERIMENTAL) if (key !== omitted) experimental[key] = nonDefaultValueFor(key);
            const home = fakeHome();
            writeConfig(home, JSON.stringify({ experimental }));
            const loaded = new HomeConfigService().load(home);
            expect(loaded.allowAgentBranchPush).toBe(omitted !== HOME_KEY_ALLOW_AGENT_BRANCH_PUSH);
        }
    });

    // The same invariant for the TOP-LEVEL settings the build daemon reads (#1495).
    it('accepts a file that omits ANY top-level setting', () => {
        const everyKey = [...ALLOWED_TOP_LEVEL_NUMBERS, ...ALLOWED_TOP_LEVEL_STRING_LISTS];
        expect(everyKey.length).toBeGreaterThan(3);
        for (const omitted of everyKey) {
            const home = fakeHome();
            writeConfig(home, JSON.stringify(topLevelSample(omitted)));
            const loaded = new HomeConfigService().load(home);
            expect(loaded.maxConcurrentBuilds).toBe(omitted === HOME_KEY_MAX_CONCURRENT_BUILDS ? DEFAULT_MAX_CONCURRENT_BUILDS : 7);
            expect(loaded.priorityRepos).toEqual(omitted === HOME_KEY_PRIORITY_REPOS ? [] : ['some-repo']);
        }
    });

    /**
     * The empty document — with no `experimental` section at all, and with an empty one — is the same
     * case as no file at all, and all three must AGREE key for key: a machine that creates `{}` may not
     * silently get different behaviour from one with no file.
     */
    it('accepts an empty document, reading exactly what the absent file reads', () => {
        for (const body of ['{}', JSON.stringify({ experimental: {} })]) {
            const home = fakeHome();
            writeConfig(home, body);
            const loaded = new HomeConfigService().load(home);
            expect(loaded.maxConcurrentBuilds).toBe(DEFAULT_MAX_CONCURRENT_BUILDS);
            expect(loaded.priorityRepos).toEqual([]);
        }
    });

    // #1508: builds first by default; the deploy admit mark is optional and derives from the resume mark.
    it('reads deployAdmitMarkGb and kindPriority, defaulting to the resume mark (null) and build → terraform → deploy', () => {
        const absent = new HomeConfigService().load(fakeHome());
        expect(absent.deployAdmitMarkGb).toBeNull();
        expect(absent.kindPriority).toEqual(['build', 'terraform', 'deploy']);
        const home = fakeHome();
        writeConfig(home, JSON.stringify({ deployAdmitMarkGb: 40, kindPriority: ['deploy', 'build'] }));
        const loaded = new HomeConfigService().load(home);
        expect(loaded.deployAdmitMarkGb).toBe(40);
        expect(loaded.kindPriority).toEqual(['deploy', 'build']);
    });

    it('rejects a kindPriority that is not a list of kinds, naming the default as the example', () => {
        const home = fakeHome();
        writeConfig(home, JSON.stringify({ kindPriority: 'deploy' }));
        expect(loadError(home).message).toContain('"kindPriority" must be a JSON ARRAY of kinds of work');
        expect(loadError(home).message).toContain('["build","terraform","deploy"]');
    });

    it('rejects a deploy admit mark above the refuse mark, naming both values (#1508)', () => {
        const home = fakeHome();
        writeConfig(home, JSON.stringify({ deployAdmitMarkGb: 50, buildMemoryRefuseMarkGb: 48 }));
        expect(loadError(home).message).toContain('"deployAdmitMarkGb" must be at or below the refuse mark, but it is ' +
            '50 GB and "buildMemoryRefuseMarkGb" is 48 GB');
        writeConfig(home, JSON.stringify({ deployAdmitMarkGb: 48, buildMemoryRefuseMarkGb: 48 }));
        expect(new HomeConfigService().load(home).deployAdmitMarkGb).toBe(48);
        writeConfig(home, JSON.stringify({ deployAdmitMarkGb: 0 }));
        expect(loadError(home).message).toContain('"deployAdmitMarkGb"');
    });

    it('a file still carrying maxWaitingBuilds loads, ignores it, and prints the retired-key notice (#1508)', () => {
        const home = fakeHome();
        writeConfig(home, JSON.stringify({ maxWaitingBuilds: 4 }));
        let loaded: HomeConfig | null = null;
        const warnings = captureWarnings((): void => {
            loaded = new HomeConfigService().load(home);
        });
        expect(loaded).not.toBeNull();
        expect(warnings).toContain('"maxWaitingBuilds"');
        expect(warnings).toContain('never refuses a build any more (#1508)');
    });

    it('rejects a non-object experimental section', () => {
        const home = fakeHome();
        writeConfig(home, JSON.stringify({ experimental: [true] }));
        expect(loadError(home).message).toContain('"experimental" must be a JSON object');
    });

    // A PRESENT but unparseable file is the "wrong format" case, not the absent case.
    it('rejects unparseable JSON', () => {
        const home = fakeHome();
        writeConfig(home, '{ "experimental": { "maxConcurrentBuilds": 2');
        expect(loadError(home).message).toContain('not valid JSON');
    });

    it('rejects a document that is not a JSON object', () => {
        for (const body of ['[]', '"on"', 'null', '7']) {
            const home = fakeHome();
            writeConfig(home, body);
            expect(loadError(home).message).toContain('single JSON OBJECT');
        }
    });

    // Every rejection must say the file is optional and that deleting it is a legal fix — otherwise an
    // agent that cannot work out the right shape has no exit.
    it('always names the file and says deleting it is a valid fix', () => {
        const home = fakeHome();
        const p = writeConfig(home, JSON.stringify({ [HOME_KEY_MAX_CONCURRENT_BUILDS]: 0 }));
        const msg = loadError(home).message;
        expect(msg).toContain(p);
        expect(msg).toContain('deleting it outright is a valid fix');
    });
});

/**
 * RETIRED KEYS ARE IGNORED WITH A NOTICE, NEVER REJECTED (#1495). Dean, on #1495: "Retired keys are
 * ignored, with at most a notice — never rejected." One machine-global file is read by old AND new releases
 * at once, so a key one release retired may be exactly what another release on the same machine still reads.
 * The notice carries the key's migration, so nothing is lost by not throwing.
 */
describe('RETIRED_HOME_CONFIG_KEYS — ignored with a notice naming the migration', () => {
    it('has at least one entry (an empty table would make every case below vacuous)', () => {
        expect(RETIRED_HOME_CONFIG_KEYS.length).toBeGreaterThan(0);
    });

    it('never lists a key as its own destination, and always carries an instruction', () => {
        for (const entry of RETIRED_HOME_CONFIG_KEYS) {
            expect(entry.movedTo).not.toBe(entry.key);
            expect(entry.instruction.trim().length).toBeGreaterThan(0);
        }
    });

    it('LOADS a file carrying any retired key, and the notice names its destination and the edit', () => {
        for (const entry of RETIRED_HOME_CONFIG_KEYS) {
            const home = fakeHome();
            const parts = entry.key.split('.');
            // webpieces-disable no-any-unknown -- a JSON document under construction
            const doc: Record<string, unknown> = parts.length === 1
                ? { [parts[0]]: true }
                : { [parts[0]]: { [parts[1]]: true } };
            writeConfig(home, JSON.stringify(doc));
            let loaded: HomeConfig | null = null;
            const warnings = captureWarnings((): void => { loaded = new HomeConfigService().load(home); });
            expect(loaded, entry.key).not.toBeNull();
            expect(warnings, entry.key).toContain(`"${entry.key}"`);
            expect(warnings, entry.key).toContain('RETIRED');
            if (entry.movedTo === '') expect(warnings).toContain('removed with no replacement');
            else expect(warnings).toContain(entry.movedTo);
            expect(warnings).toContain(entry.instruction);
        }
    });

    it('reports a retired key as retired, and never as a possible typo or newer key', () => {
        const home = fakeHome();
        writeConfig(home, JSON.stringify({ experimental: { captureBuildGateLog: true } }));
        const warnings = captureWarnings((): void => { new HomeConfigService().load(home); });
        expect(warnings).toContain('That key is RETIRED');
        expect(warnings).not.toContain('If it is a typo');
    });
});

/**
 * THE #1495 FEATURE TEST: a file mixing RETIRED keys, ENDED experiments, the new top-level settings and keys
 * from a FUTURE release still loads, and every setting this release understands is read correctly.
 */
describe('a config with retired, ended, current and future keys all at once still loads', () => {
    it('loads, reads what it knows, and only warns about the rest', () => {
        const home = fakeHome();
        writeConfig(home, JSON.stringify({
            maxConcurrentBuilds: 6,
            buildMemoryRefuseMarkGb: 50,
            buildMemoryResumeMarkGb: 40,
            buildMemoryHighMarkGb: 50,
            priorityRepos: ['monorepo-nx1', '/abs/repo'],
            buildMemoryPercentHigh: 80,
            experimental: {
                captureBuildGateLog: true,
                maxConcurrentBuilds: 3,
                buildQueueMemoryGuard: 2048,
                'orphan-dir-sweep': true,
                'a-flag-from-2027': true,
            },
        }));
        let loaded: HomeConfig | null = null;
        const warnings = captureWarnings((): void => { loaded = new HomeConfigService().load(home); });
        const config = loaded as unknown as HomeConfig;
        expect(config.maxConcurrentBuilds).toBe(6);
        expect(config.buildMemoryRefuseMarkGb).toBe(50);
        expect(config.buildMemoryResumeMarkGb).toBe(40);
        expect(config.buildMemoryKillMarkGb).toBeNull();
        expect(config.priorityRepos).toEqual(['monorepo-nx1', '/abs/repo']);
        expect(warnings).toContain('That key is RETIRED');
        expect(warnings).toContain('"experimental.maxConcurrentBuilds"');
        expect(warnings).toContain('"experimental.buildQueueMemoryGuard"');
        expect(warnings).toContain('ENDED');
        expect(warnings).toContain('"buildMemoryPercentHigh"');
        // #1511 replaced the two-mark band: the old key is retired with a notice naming its successor, never an alias.
        expect(warnings).toContain('That key is RETIRED: it moved to "buildMemoryRefuseMarkGb".');
        expect(warnings).toContain('"buildMemoryKillMarkGb" (the newest build is stopped from here');
        expect(warnings).toContain('"experimental.a-flag-from-2027"');
    });

    it('both ended build-queue experiments are recorded, each with a note on where its setting went', () => {
        const keys = ENDED_EXPERIMENTS.map((e): string => e.key);
        expect(keys).toEqual(expect.arrayContaining(['experimental.maxConcurrentBuilds', 'experimental.buildQueueMemoryGuard']));
        const moved = ENDED_EXPERIMENTS.find((e): boolean => e.key === 'experimental.maxConcurrentBuilds');
        expect(moved?.note).toContain('maxConcurrentBuilds');
    });
});

/**
 * ══ FORWARD COMPATIBILITY — THE OTHER HALF OF "NO KEY MAY BE REQUIRED" ══════════════════════════════
 *
 * `~/.webpieces/config.json` is MACHINE-GLOBAL: ONE document, read by EVERY repo on the machine, and
 * those repos pin DIFFERENT @webpieces releases. For the set of valid documents to be non-empty across
 * all of them at once, BOTH of these must hold:
 *
 *   • omitting a key must not fail  → already guaranteed above ("accepts a file that omits ANY key")
 *   • ADDING a key must not fail    → this block
 *
 * With only the first, adding any new key hard-blocked every repo on the machine still on an older
 * release — an outage caused by opting in to an experimental flag. This is deliberately the OPPOSITE
 * policy from webpieces.config.json, which is repo-tracked and therefore read by exactly one release;
 * see the class docblock in home-config.ts for the full argument.
 */
describe('an UNKNOWN key is ignored, not rejected — because older releases share this file', () => {
    /**
     * THE OTHER HALF OF THE INVARIANT, pinned the same way: walk `ALLOWED_EXPERIMENTAL` itself, write
     * every known key alongside a key nothing has ever heard of, and assert the document still LOADS
     * with each known key read correctly. Together with the omit-any-key test above, the pair says the
     * whole rule — an OLD file loads on a NEW release, and a NEW file loads on an OLD one — and both
     * automatically cover any key added to the loader later.
     */
    it('loads every known key correctly even when an unknown key sits beside them', () => {
        const experimental: Record<string, boolean | number> = { 'a-key-from-the-future': true };
        for (const key of ALLOWED_EXPERIMENTAL) experimental[key] = nonDefaultValueFor(key);
        const home = fakeHome();
        writeConfig(home, JSON.stringify({ ...topLevelSample(), experimental, aSectionFromTheFuture: { nested: 1 } }));
        const loaded = new HomeConfigService().load(home);
        expect(loaded.maxConcurrentBuilds).toBe(7);
        expect(loaded.buildMemoryRefuseMarkGb).toBe(7);
        expect(loaded.priorityRepos).toEqual(['some-repo']);
        expect(loaded.allowAgentBranchPush).toBe(true);
        // …and the section that IS known is still the only one read, so a future sibling section cannot
        // change what this release does.
        expect(ALLOWED_TOP_LEVEL).toContain(HOME_EXPERIMENTAL_SECTION);
    });

    it('loads a file carrying a key from a hypothetical newer release', () => {
        const home = fakeHome();
        writeConfig(home, JSON.stringify({
            [HOME_KEY_MAX_CONCURRENT_BUILDS]: 2, experimental: { 'some-future-flag': true },
        }));
        const loaded = new HomeConfigService().load(home);
        expect(loaded.maxConcurrentBuilds).toBe(2);
    });

    it('ignores an unknown TOP-LEVEL section, so a future release may add one beside experimental', () => {
        const home = fakeHome();
        writeConfig(home, JSON.stringify({
            preferences: { theme: 'dark' },
            [HOME_KEY_MAX_CONCURRENT_BUILDS]: 2,
        }));
        const loaded = new HomeConfigService().load(home);
        expect(loaded.maxConcurrentBuilds).toBe(2);
    });

    /**
     * The cost of ignoring is that a TYPO now silently does nothing, and the warning is the entire
     * mitigation for it. If these go red the change has become a silent one, which was never the deal.
     */
    it('WARNS that the key was ignored, naming it and the keys it does understand', () => {
        const home = fakeHome();
        writeConfig(home, JSON.stringify({ experimental: { 'some-future-flag': true } }));
        const warnings = captureWarnings((): void => { new HomeConfigService().load(home); });
        expect(warnings).toContain('experimental.some-future-flag');
        expect(warnings).toContain('IGNORED');
        // …and lists every experimental key this release DOES understand, so a typo can be spotted.
        for (const key of ALLOWED_EXPERIMENTAL) expect(warnings).toContain(`"${HOME_EXPERIMENTAL_SECTION}.${key}"`);
    });

    // The "understood here" list is rendered at the LEVEL the bad key was found, so a mistyped section
    // is answered with the sections rather than with a list of flags that could not go there anyway.
    it('warns about an unknown top-level key, listing the sections rather than the flags', () => {
        const home = fakeHome();
        writeConfig(home, JSON.stringify({ experimentl: { [HOME_KEY_MAX_CONCURRENT_BUILDS]: 2 } }));
        const warnings = captureWarnings((): void => { new HomeConfigService().load(home); });
        expect(warnings).toContain('"experimentl"');
        expect(warnings).toContain(`Did you mean "${HOME_EXPERIMENTAL_SECTION}"?`);
        expect(warnings).toContain(`Understood here: "${HOME_EXPERIMENTAL_SECTION}", "${HOME_KEY_MAX_CONCURRENT_BUILDS}"`);
    });

    // The did-you-mean is what separates "you mistyped" from "this is newer than me", and it has to be
    // fuzzier than the case-insensitive equality it replaced — a rejection used to be the signal, and
    // now the suggestion is.
    it('suggests the near match for a one-character typo', () => {
        const home = fakeHome();
        writeConfig(home, JSON.stringify({ maxConcurrentBuildss: 2 }));
        const warnings = captureWarnings((): void => { new HomeConfigService().load(home); });
        expect(warnings).toContain(`Did you mean "${HOME_KEY_MAX_CONCURRENT_BUILDS}"?`);
    });

    it('suggests the near match for a case-only typo, as it always did', () => {
        const home = fakeHome();
        writeConfig(home, JSON.stringify({ MAXCONCURRENTBUILDS: 2 }));
        const warnings = captureWarnings((): void => { new HomeConfigService().load(home); });
        expect(warnings).toContain(`Did you mean "${HOME_KEY_MAX_CONCURRENT_BUILDS}"?`);
    });

    /**
     * A near-miss of a RETIRED key gets that key's MIGRATION, not the generic "might be newer" line.
     *
     * `assertNotRetired` matches exactly, so `captureBuildGateLog` throws with its rename while
     * `captureBuildGateLogg` — one character away, and the likelier thing to actually type — used to fall
     * through to the least useful of the three answers. It stays a WARNING rather than becoming a throw:
     * this release cannot know which key was meant, and guessing wrong in the throwing direction is the
     * thing this whole change removes.
     */
    it('points a near-miss of a RETIRED key at its migration instruction', () => {
        const retired = RETIRED_HOME_CONFIG_KEYS[0];
        const typo = `${retired.key.split('.')[1]}g`;
        const home = fakeHome();
        writeConfig(home, JSON.stringify({ experimental: { [typo]: true } }));
        const warnings = captureWarnings((): void => { new HomeConfigService().load(home); });
        expect(warnings).toContain(`RETIRED key "${retired.key}"`);
        expect(warnings).toContain(retired.instruction);
    });

    // A live key always wins the suggestion — a typo of something that still exists must never be
    // answered with a dead key's migration.
    it('prefers a near KNOWN key over a near RETIRED one', () => {
        const home = fakeHome();
        writeConfig(home, JSON.stringify({ maxConcurrentBuild: 2 }));
        const warnings = captureWarnings((): void => { new HomeConfigService().load(home); });
        expect(warnings).toContain(`Did you mean "${HOME_KEY_MAX_CONCURRENT_BUILDS}"?`);
        expect(warnings).not.toContain('RETIRED');
    });

    // A genuinely NEW key must NOT be dressed up as a typo — that would send an agent "fixing" the
    // spelling of a key that is spelled correctly for the release that introduced it.
    it('does not guess a near match for a key that resembles nothing, and says why it might be there', () => {
        const home = fakeHome();
        writeConfig(home, JSON.stringify({ experimental: { 'telemetry-opt-in': true } }));
        const warnings = captureWarnings((): void => { new HomeConfigService().load(home); });
        expect(warnings).not.toContain('Did you mean');
        expect(warnings).toContain('NEWER @webpieces');
    });

    /** An understood file stays completely silent — the absent-file promise extended to a valid one. */
    it('says nothing at all when every key is understood', () => {
        const home = fakeHome();
        writeConfig(home, JSON.stringify({ [HOME_KEY_MAX_CONCURRENT_BUILDS]: 2 }));
        const warnings = captureWarnings((): void => { new HomeConfigService().load(home); });
        expect(warnings).toBe('');
    });

    /**
     * The one thing an unknown key must NOT do is change behaviour: a document of nothing but unknown
     * keys has to read byte-for-byte like the no-file state — the same promise the absent-file block
     * makes. Asserted against a freshly loaded ABSENT config rather than literal booleans, so it keeps
     * comparing the two states to each other whatever the declared defaults become.
     */
    it('leaves every flag at its default when the file contains only unknown keys', () => {
        const home = fakeHome();
        writeConfig(home, JSON.stringify({ experimental: { 'some-future-flag': true }, alsoFuture: true }));
        const loaded = new HomeConfigService().load(home);
        const absent = new HomeConfigService().load(fakeHome());
        expect(loaded.buildQueue).toBe(absent.buildQueue);
        expect(loaded.maxConcurrentBuilds).toBe(absent.maxConcurrentBuilds);
        expect(loaded.allowAgentBranchPush).toBe(absent.allowAgentBranchPush);
    });
});

/**
 * `maxConcurrentBuilds` (#1495: a normal TOP-LEVEL key, no longer an experiment): absent reads the declared
 * default, a well-formed value is read through, and a PRESENT value this release cannot make sense of is
 * REJECTED rather than guessed at — known key, wrong type.
 */
describe('maxConcurrentBuilds — a top-level setting, default 20', () => {
    it('defaults to DEFAULT_MAX_CONCURRENT_BUILDS (20) when the file is absent or does not name it', () => {
        expect(DEFAULT_MAX_CONCURRENT_BUILDS).toBe(20);
        expect(new HomeConfigService().load(fakeHome()).maxConcurrentBuilds).toBe(DEFAULT_MAX_CONCURRENT_BUILDS);
        const home = fakeHome();
        writeConfig(home, JSON.stringify({ experimental: {} }));
        expect(new HomeConfigService().load(home).maxConcurrentBuilds).toBe(DEFAULT_MAX_CONCURRENT_BUILDS);
    });

    it('reads a positive whole number through', () => {
        const home = fakeHome();
        writeConfig(home, JSON.stringify({ [HOME_KEY_MAX_CONCURRENT_BUILDS]: 7 }));
        expect(new HomeConfigService().load(home).maxConcurrentBuilds).toBe(7);
    });

    it.each([['"5"'], ['true'], ['0'], ['-2'], ['2.5'], ['null'], ['[]']])(
        'REJECTS %s, naming the key and the value', (bad: string): void => {
            const home = fakeHome();
            writeConfig(home, `{"${HOME_KEY_MAX_CONCURRENT_BUILDS}":${bad}}`);
            const message = loadError(home).message;
            expect(message).toContain(HOME_KEY_MAX_CONCURRENT_BUILDS);
            expect(message).toContain('POSITIVE WHOLE NUMBER');
        });
});

/** The build daemon's three memory marks (#1511): GB numbers; absent derives them from this machine's RAM. */
describe('buildMemoryRefuseMarkGb / buildMemoryResumeMarkGb / buildMemoryKillMarkGb', () => {
    it('are null (derived from RAM) when absent', () => {
        const loaded = new HomeConfigService().load(fakeHome());
        expect([loaded.buildMemoryRefuseMarkGb, loaded.buildMemoryResumeMarkGb, loaded.buildMemoryKillMarkGb])
            .toEqual([null, null, null]);
    });

    it('read a positive number of GB through, fractions included', () => {
        const home = fakeHome();
        writeConfig(home, JSON.stringify({
            [HOME_KEY_BUILD_MEMORY_REFUSE_MARK_GB]: 56, [HOME_KEY_BUILD_MEMORY_RESUME_MARK_GB]: 44.5,
            [HOME_KEY_BUILD_MEMORY_KILL_MARK_GB]: 62,
        }));
        const loaded = new HomeConfigService().load(home);
        expect([loaded.buildMemoryRefuseMarkGb, loaded.buildMemoryResumeMarkGb, loaded.buildMemoryKillMarkGb])
            .toEqual([56, 44.5, 62]);
    });

    it.each([['"56"'], ['true'], ['0'], ['-1'], ['null']])('REJECTS %s', (bad: string): void => {
        const home = fakeHome();
        writeConfig(home, `{"${HOME_KEY_BUILD_MEMORY_KILL_MARK_GB}":${bad}}`);
        const message = loadError(home).message;
        expect(message).toContain(HOME_KEY_BUILD_MEMORY_KILL_MARK_GB);
        expect(message).toContain('POSITIVE NUMBER of GB');
    });

    it('REJECTS resume >= refuse, naming all three values', () => {
        const home = fakeHome();
        writeConfig(home, JSON.stringify({
            [HOME_KEY_BUILD_MEMORY_REFUSE_MARK_GB]: 45, [HOME_KEY_BUILD_MEMORY_RESUME_MARK_GB]: 50,
            [HOME_KEY_BUILD_MEMORY_KILL_MARK_GB]: 62,
        }));
        expect(loadError(home).message).toContain('the build memory marks must be in order resume < refuse < kill, but ' +
            '"buildMemoryResumeMarkGb" is 50 GB, "buildMemoryRefuseMarkGb" is 45 GB and "buildMemoryKillMarkGb" is 62 GB');
    });

    it('REJECTS refuse >= kill even with resume absent, which it names as derived from RAM', () => {
        const home = fakeHome();
        writeConfig(home, JSON.stringify({ [HOME_KEY_BUILD_MEMORY_REFUSE_MARK_GB]: 60, [HOME_KEY_BUILD_MEMORY_KILL_MARK_GB]: 60 }));
        expect(loadError(home).message).toContain('"buildMemoryResumeMarkGb" is absent (derived from RAM), ' +
            '"buildMemoryRefuseMarkGb" is 60 GB and "buildMemoryKillMarkGb" is 60 GB');
    });
});

/** `priorityRepos` (#1495, "Priority lanes"): repo basenames or absolute paths; absent is no priority lane. */
describe('priorityRepos', () => {
    it('is empty when absent', () => {
        expect(new HomeConfigService().load(fakeHome()).priorityRepos).toEqual([]);
    });

    it('reads a list of names and absolute paths, trimmed', () => {
        const home = fakeHome();
        writeConfig(home, JSON.stringify({ [HOME_KEY_PRIORITY_REPOS]: [' monorepo-nx1 ', '/Users/me/ws/webpieces-ts30'] }));
        expect(new HomeConfigService().load(home).priorityRepos).toEqual(['monorepo-nx1', '/Users/me/ws/webpieces-ts30']);
    });

    it.each([['"monorepo-nx1"'], ['[""]'], ['[1]'], ['{}'], ['true']])('REJECTS %s', (bad: string): void => {
        const home = fakeHome();
        writeConfig(home, `{"${HOME_KEY_PRIORITY_REPOS}":${bad}}`);
        const message = loadError(home).message;
        expect(message).toContain(HOME_KEY_PRIORITY_REPOS);
        expect(message).toContain('JSON ARRAY');
    });
});

/**
 * The carve-out that makes strict rejection safe: the hook guards grant an unconditional Write/Edit PASS
 * to this path, so an agent is never blocked from repairing the file the loader just rejected. Every
 * spelling an agent actually writes must resolve, or the carve-out silently does not apply.
 */
/**
 * ══ allowAgentBranchPush — one person's opt-in to a plain feature-branch push ═══════════════════════
 *
 * The contract, and the one push shape it allows, are on {@link HOME_KEY_ALLOW_AGENT_BRANCH_PUSH}. What
 * is pinned here is the loader half: OFF in every flavour of "this machine did not opt in", ON only for an
 * explicit `true`, and a wrong type REJECTED rather than guessed, because a guessed `true` would relax a
 * push guard nobody chose to relax.
 */
describe('experimental.allowAgentBranchPush', () => {
    it('is one of the keys the cross-version invariants ENUMERATE — not a special case they miss', () => {
        expect(ALLOWED_EXPERIMENTAL).toContain(HOME_KEY_ALLOW_AGENT_BRANCH_PUSH);
    });
    it('is OFF when there is no file at all', () => {
        expect(new HomeConfigService().load(fakeHome()).allowAgentBranchPush).toBe(false);
    });
    it('is OFF when the file has no experimental section', () => {
        const home = fakeHome();
        writeConfig(home, JSON.stringify({}));
        expect(new HomeConfigService().load(home).allowAgentBranchPush).toBe(false);
    });
    it('is OFF when the experimental section does not name the key', () => {
        const home = fakeHome();
        writeConfig(home, JSON.stringify({ experimental: { 'some-other-flag': true } }));
        expect(new HomeConfigService().load(home).allowAgentBranchPush).toBe(false);
    });
    it('is OFF for an explicit false — declining is not an error', () => {
        const home = fakeHome();
        writeConfig(home, JSON.stringify({ experimental: { [HOME_KEY_ALLOW_AGENT_BRANCH_PUSH]: false } }));
        expect(new HomeConfigService().load(home).allowAgentBranchPush).toBe(false);
    });
    it('is ON only for an explicit true', () => {
        const home = fakeHome();
        writeConfig(home, JSON.stringify({ experimental: { [HOME_KEY_ALLOW_AGENT_BRANCH_PUSH]: true } }));
        expect(new HomeConfigService().load(home).allowAgentBranchPush).toBe(true);
    });
    it('changes no OTHER setting — one key, one feature', () => {
        const home = fakeHome();
        writeConfig(home, JSON.stringify({ experimental: { [HOME_KEY_ALLOW_AGENT_BRANCH_PUSH]: true } }));
        const loaded = new HomeConfigService().load(home);
        const absent = new HomeConfigService().load(fakeHome());
        expect({ ...loaded, allowAgentBranchPush: false }).toEqual({ ...absent });
    });
    it('REJECTS a present-but-wrong-type value, naming the key and the fix', () => {
        const home = fakeHome();
        writeConfig(home, JSON.stringify({ experimental: { [HOME_KEY_ALLOW_AGENT_BRANCH_PUSH]: 'true' } }));
        const message = loadError(home).message;
        expect(message).toContain(`${HOME_EXPERIMENTAL_SECTION}.${HOME_KEY_ALLOW_AGENT_BRANCH_PUSH}`);
        expect(message).toContain('must be the boolean');
    });
});

describe('isHomeConfigPath — the guard carve-out', () => {
    const home = '/home/me';

    it('matches the absolute path', () => {
        expect(new HomeConfigService().isHomeConfigPath('/home/me/.webpieces/config.json', home)).toBe(true);
    });

    it('matches the ~ form', () => {
        expect(new HomeConfigService().isHomeConfigPath('~/.webpieces/config.json', home)).toBe(true);
    });

    it('matches the $HOME and ${HOME} forms', () => {
        expect(new HomeConfigService().isHomeConfigPath('$HOME/.webpieces/config.json', home)).toBe(true);
        expect(new HomeConfigService().isHomeConfigPath('${HOME}/.webpieces/config.json', home)).toBe(true);
    });

    it('matches a non-normalized path', () => {
        expect(new HomeConfigService().isHomeConfigPath('/home/me/x/../.webpieces/./config.json', home)).toBe(true);
    });

    it('does NOT match a repo-local .webpieces/config.json, nor anything else under home', () => {
        const svc = new HomeConfigService();
        expect(svc.isHomeConfigPath('/repo/.webpieces/config.json', home)).toBe(false);
        expect(svc.isHomeConfigPath('/home/me/.webpieces/logs/x.log', home)).toBe(false);
        expect(svc.isHomeConfigPath('/home/me/webpieces.config.json', home)).toBe(false);
        expect(svc.isHomeConfigPath('', home)).toBe(false);
    });
});
