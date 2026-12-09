import { policyFixture } from '@webpieces/tooling-testkit';
import { RulePackRegistry } from '@webpieces/rules-config';
const fixtureRuleRegistry = new RulePackRegistry(policyFixture.manifests());
import { prepareLegacyUpgrade } from '@webpieces/rules-config';
import {
    allRuleNames,
    recommendedSeedMode,
    validateWebpiecesConfig,
    sectionForRule,
} from '@webpieces/rules-config';

/**
 * `wp-install-ai-hooks`' config MIGRATOR — split out of setup.spec.ts, which had grown past the
 * max-file-lines limit while covering two unrelated things: this (rewriting webpieces.config.json into
 * the current shape) and the shim/hook-registration surface. They share no fixtures, so the split is
 * along the seam that was already there.
 *
 * The migrator is the one command that can repair a config the loader now hard-rejects, which is what
 * makes each case below load-bearing: a retirement it applies WRONGLY is not a cosmetic bug, it is a
 * cure that manufactures a fresh validation failure.
 */

describe('migrate', () => {
    // Seeded EMPTY, and specifically NOT with a `.webpieces/**` glob. That exemption lives in code
    // (isWebpiecesStateDir, consulted by filterByExcludedPaths ahead of this list), so a glob here would
    // be a second and weaker spelling of it — and the next two tests are why a seed could never be the
    // mechanism anyway: the migrator never rewrites a list a consumer already has.
    it('seeds excludePaths EMPTY when the key is absent — the state-dir skip is code, not a glob', () => {
        const result = prepareLegacyUpgrade(
            { rules: {}, hookGuards: {}, commands: { 'start-work': { maxDesignRounds: 0 }, 'pr-gate': { mode: 'OFF' } } },
            fixtureRuleRegistry,
        );
        expect(result.config.excludePaths).toEqual([]);
        expect(result.changes.some((c) => c.includes('added excludePaths ([])'))).toBe(true);
    });

    it('leaves an EXISTING excludePaths array untouched — seeding never reaches an established repo', () => {
        const result = prepareLegacyUpgrade(
            {
                rules: {},
                hookGuards: {},
                commands: { 'start-work': { maxDesignRounds: 0 }, 'pr-gate': { mode: 'OFF' } },
                excludePaths: ['repositories/**'],
            },
            fixtureRuleRegistry,
        );
        expect(result.config.excludePaths).toEqual(['repositories/**']);
    });

    it('leaves an existing EMPTY excludePaths array empty — it is a choice, not a missing key', () => {
        const result = prepareLegacyUpgrade(
            {
                rules: {},
                hookGuards: {},
                commands: { 'start-work': { maxDesignRounds: 0 }, 'pr-gate': { mode: 'OFF' } },
                excludePaths: [],
            },
            fixtureRuleRegistry,
        );
        expect(result.config.excludePaths).toEqual([]);
    });

    it('moves guards from rules → hookGuards and a top-level pr-gate → commands', () => {
        const result = prepareLegacyUpgrade(
            {
                rules: {
                    'no-any-unknown': { mode: 'NEW_AND_MODIFIED_CODE', turnOffRuleUntilEpoch: 0 },
                    'pr-creation-or-push-guard': { mode: 'ON', turnOffRuleUntilEpoch: 0 },
                },
                'pr-gate': { mode: 'OFF', buildCommand: 'echo ci', gates: [] },
            },
            fixtureRuleRegistry,
        );

        expect(result.config.rules['no-any-unknown']).toBeDefined();
        // The guard was BOTH misplaced (in `rules`) and retired (a class name, not a policy key), so
        // it lands under its destination key, in the right section, in one pass.
        expect(result.config.rules['pr-creation-or-push-guard']).toBeUndefined();
        expect(result.config.hookGuards['pr-creation-or-push-guard']).toBeUndefined();
        expect(result.config.hookGuards['pr-lifecycle-guard']).toBeDefined();
        expect(result.config.commands['pr-gate']).toBeDefined();
        expect((result.config as { 'pr-gate'?: unknown })['pr-gate']).toBeUndefined();
        const hints = result.config.commands['guardHints'] as Record<string, unknown>;
        expect(hints['prCreationOrPush']).toBe('pnpm wp-start-upsert-pr');
        expect(hints['mergeInProgress']).toBe('pnpm wp-finish-upsert-pr');
    });

    // prepareLegacyUpgrade() has to actually move what the validator's errors say is retired. It used to SEED the
    // flat keys and know nothing of the guard renames, so the installer reported success and the config
    // still failed to load.
    it('moves the retired flat command strings into guardHints and deletes them', () => {
        const result = prepareLegacyUpgrade(
            {
                rules: {},
                hookGuards: {},
                commands: {
                    'start-work': { maxDesignRounds: 0 },
                    'pr-gate': { mode: 'OFF' },
                    upsertPr: 'pnpm my-upsert',
                    mergeComplete: 'pnpm my-finish',
                },
            },
            fixtureRuleRegistry,
        );
        expect(result.config.commands['upsertPr']).toBeUndefined();
        expect(result.config.commands['mergeComplete']).toBeUndefined();
        const hints = result.config.commands['guardHints'] as Record<string, unknown>;
        // The consumer's own value wins over the default — a renamed gated command survives the migration.
        expect(hints['prCreationOrPush']).toBe('pnpm my-upsert');
        expect(hints['mergeInProgress']).toBe('pnpm my-finish');
        expect(result.changes.some((c) => c.includes('moved retired commands.upsertPr'))).toBe(
            true,
        );
    });

    it('renames retired guard keys instead of leaving them to fail validation', () => {
        const result = prepareLegacyUpgrade(
            {
                rules: {},
                hookGuards: { 'main-stale-guard': { mode: 'ON', turnOffRuleUntilEpoch: 0 } },
                commands: { 'start-work': { maxDesignRounds: 0 }, 'pr-gate': { mode: 'OFF' } },
            },
            fixtureRuleRegistry,
        );
        expect(result.config.hookGuards['main-stale-guard']).toBeUndefined();
        // Two hops in one pass: main-stale-guard was renamed read-stale-guard, and read-stale-guard is
        // now one of four classes behind `branch-state-guard`. The table points it at the destination it
        // lands on TODAY, so a config several releases behind still migrates in a single run.
        expect(result.config.hookGuards['read-stale-guard']).toBeUndefined();
        expect(result.config.hookGuards['branch-state-guard']).toMatchObject({
            mode: 'ON',
            turnOffRuleUntilEpoch: 0,
        });
        expect(
            result.changes.some((c) =>
                c.includes('retired "main-stale-guard" -> "branch-state-guard"'),
            ),
        ).toBe(true);
    });

    it('keeps the value a consumer stated rather than clobbering it with a later retired key', () => {
        const result = prepareLegacyUpgrade(
            {
                rules: {},
                hookGuards: {
                    'main-stale-guard': { mode: 'OFF', turnOffRuleUntilEpoch: 0 },
                    'branch-state-guard': { mode: 'ON', turnOffRuleUntilEpoch: 0 },
                },
                commands: { 'start-work': { maxDesignRounds: 0 }, 'pr-gate': { mode: 'OFF' } },
            },
            fixtureRuleRegistry,
        );
        expect(result.config.hookGuards['main-stale-guard']).toBeUndefined();
        expect(result.config.hookGuards['branch-state-guard']).toMatchObject({
            mode: 'ON',
            turnOffRuleUntilEpoch: 0,
        });
    });

    /**
     * N -> 1 IS THE WHOLE POINT, and a 1:1 migrator gets it silently wrong.
     *
     * Four retired keys now point at ONE destination. The previous code renamed the first key it met and
     * then, finding the destination present, DELETED the other three — so which guard's settings survived
     * depended on RETIRED_CONFIG_KEYS declaration order rather than on the consumer's file, and the
     * survivor carried only that guard's fields, leaving the merged entry short of the schema's required
     * ones. This is the command advertised as the migration path; half-migrating into an invalid config
     * is worse than refusing to migrate at all.
     */
    it('UNIONS four retired branch-state keys into one entry, keeping every field that survives', () => {
        const result = prepareLegacyUpgrade(
            {
                rules: {},
                hookGuards: {
                    'feature-branch-guard': {
                        mode: 'ON',
                        branchNamingConvention: '{whoami}/{feature}',
                        turnOffRuleUntilEpoch: 0,
                        turnOffRuleWhileOnBranch: null,
                    },
                    'read-stale-guard': {
                        mode: 'OFF',
                        hangTimeoutMinutes: 9,
                        turnOffRuleUntilEpoch: 0,
                        turnOffRuleWhileOnBranch: null,
                    },
                    'stale-main-bash-guard': {
                        mode: 'ON',
                        turnOffRuleUntilEpoch: 0,
                        turnOffRuleWhileOnBranch: null,
                    },
                    'merged-branch-bash-guard': {
                        mode: 'ON',
                        turnOffRuleUntilEpoch: 0,
                        turnOffRuleWhileOnBranch: null,
                    },
                },
                commands: { 'start-work': { maxDesignRounds: 0 }, 'pr-gate': { mode: 'OFF' } },
            },
            fixtureRuleRegistry,
        );
        for (const retired of [
            'feature-branch-guard',
            'read-stale-guard',
            'stale-main-bash-guard',
            'merged-branch-bash-guard',
        ]) {
            expect(result.config.hookGuards[retired], retired).toBeUndefined();
        }
        // First writer wins per field, and the more specific keys are declared first — so the naming
        // convention and the ONE surviving hangTimeoutMinutes both carry across.
        expect(result.config.hookGuards['branch-state-guard']).toEqual({
            mode: 'ON',
            branchNamingConvention: '{whoami}/{feature}',
            hangTimeoutMinutes: 9,
            maxCommitsBehind: 5,
            // A required field the legacy keys never carried arrives as its reviewed seed (#1431).
            featureBranchMaxCommitsBehind: 20,
            turnOffRuleUntilEpoch: 0,
            turnOffRuleWhileOnBranch: null,
        });
    });

    it('DROPS a field the destination schema deleted, rather than carrying it into an invalid config', () => {
        const result = prepareLegacyUpgrade(
            {
                rules: {},
                hookGuards: {
                    'pr-creation-or-push-guard': {
                        mode: 'ON',
                        upsertPrCommand: 'pnpm mine',
                        turnOffRuleUntilEpoch: 0,
                        turnOffRuleWhileOnBranch: null,
                    },
                },
                commands: { 'start-work': { maxDesignRounds: 0 }, 'pr-gate': { mode: 'OFF' } },
            },
            fixtureRuleRegistry,
        );
        const merged = result.config.hookGuards['pr-lifecycle-guard'];
        expect(merged['upsertPrCommand']).toBeUndefined();
        expect(merged['mode']).toBe('ON');
        expect(
            result.changes.some((c) => c.includes('dropped deleted field(s) upsertPrCommand')),
        ).toBe(true);
    });

    it('FILLS a required field the union left short, so the migrated config actually loads', () => {
        // A config old enough to predate the escape hatches: the union of its entries satisfies no
        // schema on its own. Seeding the gap from seedEntryForRule is what makes the install command a
        // complete instruction rather than a first step.
        const result = prepareLegacyUpgrade(
            {
                rules: {},
                hookGuards: { 'stale-main-bash-guard': { mode: 'ON' } },
                commands: { 'start-work': { maxDesignRounds: 0 }, 'pr-gate': { mode: 'OFF' } },
            },
            fixtureRuleRegistry,
        );
        const merged = result.config.hookGuards['branch-state-guard'];
        expect(merged['mode']).toBe('ON');
        expect(merged['turnOffRuleUntilEpoch']).toBe(0);
        expect(merged['turnOffRuleWhileOnBranch']).toBeNull();
        expect(
            result.changes.some((c) =>
                c.includes('filled required field(s) on "branch-state-guard"'),
            ),
        ).toBe(true);
    });

    /**
     * NOT EVERY RETIREMENT IS A RENAME, and the migrator used to assume it was.
     *
     * `whole-repo-build-guard` moved OUT of webpieces.config.json entirely, so its `movedTo` is the PROSE
     * destination (the guard is always on now, issue #1494) rather than a sibling
     * key. The old `section[entry.movedTo] = section[entry.key]` therefore created a hookGuards entry
     * literally NAMED that whole sentence — a key no validator knows, reported as another unknown rule on
     * the very next run. A cure that manufactures a fresh instance of the fault it is curing.
     *
     * `prunable` is the discriminator: deletion-only retirements are deleted, exactly as ConfigPruner
     * does with them.
     */
    it('DELETES a retirement that left this file, instead of renaming it to its own prose destination', () => {
        const result = prepareLegacyUpgrade(
            {
                rules: {},
                hookGuards: { 'whole-repo-build-guard': { mode: 'ON', turnOffRuleUntilEpoch: 0 } },
                commands: { 'start-work': { maxDesignRounds: 0 }, 'pr-gate': { mode: 'OFF' } },
            },
            fixtureRuleRegistry,
        );
        expect(result.config.hookGuards['whole-repo-build-guard']).toBeUndefined();
        // Nothing anywhere is named after the destination prose.
        for (const key of Object.keys(result.config.hookGuards)) {
            expect(key).not.toContain('~/.webpieces/config.json');
            expect(key).not.toContain('→');
        }
        expect(
            result.changes.some((c) => c.includes('deleted retired "whole-repo-build-guard"')),
        ).toBe(true);
    });

    it('adds every missing built-in into its correct section, ENFORCING at its recommended mode', () => {
        const result = prepareLegacyUpgrade(
            { rules: {}, hookGuards: {}, commands: { 'start-work': { maxDesignRounds: 0 }, 'pr-gate': { mode: 'OFF' } } },
            fixtureRuleRegistry,
        );
        // A code rule and a guard both get seeded into the right section, with BOTH escape hatches shown.
        // The mode is rules-config's recommendedSeedMode() — NOT 'OFF'. Seeding OFF is what left adopters
        // with a fully installed webpieces that enforced nothing.
        expect(result.config.rules['max-file-lines']).toMatchObject({
            mode: recommendedSeedMode('max-file-lines', fixtureRuleRegistry),
            turnOffRuleUntilEpoch: 0,
            turnOffRuleWhileOnBranch: null,
        });
        // toMatchObject, not toEqual: a seeded entry also carries every OTHER schema-required field —
        // here autoReapMergedBranches and subBranchNaming, both BEHAVIOUR and therefore stated in the
        // consumer's own file rather than inherited from a default (#1017). Reaping seeds FALSE: until
        // somebody has answered, webpieces deletes no branches.
        expect(result.config.hookGuards['branch-creation-guard']).toMatchObject({
            mode: recommendedSeedMode('branch-creation-guard', fixtureRuleRegistry),
            turnOffRuleUntilEpoch: 0,
            turnOffRuleWhileOnBranch: null,
            autoReapMergedBranches: false,
            subBranchNaming: 'feature/<ticket>/<short-description>',
        });
        expect(result.config.rules['max-file-lines']['mode']).not.toEqual('OFF');
        expect(result.config.hookGuards['branch-creation-guard']['mode']).not.toEqual('OFF');
    });

    it('seeds NO built-in as OFF — every rule arrives enforcing (gradual where the rule supports it)', () => {
        const result = prepareLegacyUpgrade(
            { rules: {}, hookGuards: {}, commands: { 'start-work': { maxDesignRounds: 0 }, 'pr-gate': { mode: 'OFF' } } },
            fixtureRuleRegistry,
        );
        const seeded = { ...result.config.rules, ...result.config.hookGuards };
        for (const name of allRuleNames(fixtureRuleRegistry)) {
            expect(seeded[name]['mode'], `${name} seeded OFF`).not.toEqual('OFF');
        }
    });

    // THE structural guard: whatever the installer writes must be a config the LOADER accepts. Both
    // sides read the same schema (seedEntryForRule -> RULE_SCHEMAS <- validateWebpiecesConfig), and
    // this assertion is what keeps them wired together — it makes "the installer cannot emit a config
    // the loader rejects" a build-time fact instead of something a consumer rediscovers on first run.
    //
    // It caught a PRE-EXISTING gap: seeding emitted only mode + the two hatches, so every fresh
    // install wrote `"branch-creation-guard": {...}` with no `autoReapMergedBranches` and the config
    // failed validation immediately. That was equally broken back when seeding was OFF — the
    // missing-required-field check does not care what mode says.
    it('seeds/migrates a config that validates with ZERO errors', () => {
        const result = prepareLegacyUpgrade(
            { rules: {}, hookGuards: {}, commands: { 'start-work': { maxDesignRounds: 0 }, 'pr-gate': { mode: 'OFF' } } },
            fixtureRuleRegistry,
        );
        const merged = { ...result.config.rules, ...result.config.hookGuards };
        expect(validateWebpiecesConfig(merged, fixtureRuleRegistry, false)).toEqual([]);
        // The explicit legacy upgrade's intermediate sections preserve each policy's classification.
        for (const name of Object.keys(result.config.rules)) {
            expect(sectionForRule(name, fixtureRuleRegistry)).toBe('rules');
        }
        for (const name of Object.keys(result.config.hookGuards)) {
            expect(sectionForRule(name, fixtureRuleRegistry)).toBe('hookGuards');
        }
    });

    it('reports no changes for an already-migrated config', () => {
        const once = prepareLegacyUpgrade(
            { rules: {}, hookGuards: {}, commands: {} },
            fixtureRuleRegistry,
        ).config;
        const twice = prepareLegacyUpgrade({ ...once }, fixtureRuleRegistry);
        expect(twice.changes).toEqual([]);
    });
});
