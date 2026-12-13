import { RulePackRegistry } from '@webpieces/rules-config';
import { policyFixture } from '@webpieces/tooling-testkit';
const fixtureRuleRegistry = new RulePackRegistry(policyFixture.manifests());
import {
    fixtureMigrations as RETIRED_CONFIG_KEYS,
    fixtureTuning as defaultRules,
    fixtureSchemas as RULE_SCHEMAS,
    fixtureHookGuardNames as SHIPPED_HOOK_GUARD_NAMES,
} from '@webpieces/tooling-testkit';
import { specTempDirs } from '@webpieces/tooling-testkit';
import * as fs from 'fs';
import * as path from 'path';

import { CONFIG_FILENAME } from './config-file';
import { ConfigRepairError } from './config-repair-error';
import { loadAndValidate } from './load-config';
import { RETIRED_SCOPE_RULE } from './retired-config-keys';
import { RetiredConfigKey } from '@webpieces/rules-sdk';
import { toError } from '@webpieces/tooling-common/to-error';

function mktmp(contents: Record<string, string>): string {
    const dir = policyFixture.makeRepo('wp-config-');
    for (const [name, body] of Object.entries(contents)) {
        if (name === CONFIG_FILENAME && body.trim().startsWith('{') && body.trim().endsWith('}')) {
            const document = JSON.parse(body);
            policyFixture.writeOwnerConfig(dir, document);
        } else fs.writeFileSync(path.join(dir, name), body);
    }
    return dir;
}

// Minimal valid config — every built-in present in its correct section, all OFF with an explicit
// turnOffRuleUntilEpoch (0 = active; the hatch is optional now but kept here for realism), plus a
// valid commands.pr-gate block. Code rules go under `rules`; the bash guards go under `hookGuards`.
// ONE KEY PER POLICY. The eight class-named keys this replaced (feature-branch-guard,
// read-stale-guard, stale-main-bash-guard, merged-branch-bash-guard, pr-creation-or-push-guard,
// merge-in-progress-guard, pr-merge-guard, redirect-how-to-merge-main) are RETIRED: naming any of them
// here would fail the load with a migration instruction, which is what the retired-guard-names describe
// block below asserts on purpose.
const HOOK_GUARD_NAMES = [
    'branch-state-guard',
    'branch-creation-guard',
    'pr-lifecycle-guard',
    // NOT 'whole-repo-build-guard' — it is retired as a repo-config key (it is always on, with no key
    // anywhere), so naming it here would FAIL the load rather than configure it.
];
const CODE_RULE_NAMES = [
    'max-method-lines',
    'max-file-lines',
    'require-return-type',
    'no-inline-type-literals',
    'no-any-unknown',
    'no-implicit-any',
    'prisma-validate-dtos',
    'prisma-converter',
    'no-destructure',
    'no-unmanaged-exceptions',
    'catch-error-pattern',
    'catch-must-propagate',
    'throw-cause-required',
    'angular-no-direct-api-in-resolver',
    'no-symbol-di-tokens',
    'no-client-creation-outside-server-or-client',
    'no-custom-css',
    'no-state-paths-in-templates',
    'no-process-exit-outside-main',
    'no-function-outside-class',
    'inject-annotation-not-needed-for-concrete-class',
    'framework-tag',
    'role-tag',
    'ensure-we-are-secure',
    'no-file-import-cycles',
    'runtime-architecture',
    'nx-wiring',
    'di-graph',
    'missing-design-annotation',
    'no-js-files',
    'validate-ts-in-src',
    'validate-architecture-unchanged',
    'validate-no-architecture-cycles',
    'validate-packagejson',
    'validate-versions-locked',
    'validate-eslint-sync',
    'no-root-union-api-type',
    'api-rules-for-openapi',
    'api-rules-for-mcp',
    'no-inline-import-in-api-lib',
    'one-enum-spelling-in-api-lib',
    'no-utility-types-in-api-lib',
    'required-type-suffix',
    'api-lib-dependencies',
    'api-lib-path',
    'framework-folder',
    'framework-tsconfig',
    'framework-packages',
    'ipc-boundary',
    'ipc-contract-shape',
    'ipc-pairing',
    'ipc-protocol-fingerprint',
    'product-tags',
];

// Required fields beyond `mode` (the escape-hatch fields are all optional). Kept as data so adding
// another required field is a one-line fixture change rather than a hunt through every test.
const EXTRA_REQUIRED: Record<string, Record<string, unknown>> = {
    'branch-state-guard': { maxCommitsBehind: 5, featureBranchMaxCommitsBehind: 20 },
    // Schema-required so unattended branch deletion is never a silent default — see rule-configs.ts.
    // Schema-required (#1017): both are BEHAVIOUR, so a config states them rather than inheriting one.
    'branch-creation-guard': { autoReapMergedBranches: false, subBranchNaming: 'feature/<t>/<d>' },
    // Schema-required (#1313): which callees count as forwarding a caught error decides which catches pass.
    'catch-must-propagate': { forwards: ['warn'] },
    // Schema-required (#1026): WHICH files are api contracts is the consumer's call.
    'no-utility-types-in-api-lib': { paths: ['libraries/apis/**'] },
    // Schema-required (#1037): which directories carry which suffixes is the consumer's call.
    'required-type-suffix': { entries: [{ paths: ['libraries/apis/**'], suffixes: ['Dto'] }] },
    // Schema-required (#1064): what an api library may import, where each runtime lives, and which
    // framework packages belong to which runtime are the consumer's layout.
    'api-lib-dependencies': { apiLibPackages: ['tslib'], apiClients: [], allowedWorkspaceProjects: [] },
    'api-lib-path': { paths: ['libraries/apis/**'] },
    'framework-folder': {
        entries: [{ paths: ['libraries/node/**'], frameworkSets: ['node'], roles: ['lib'] }],
    },
    'framework-packages': { entries: [{ packages: ['@angular/*'], frameworks: ['angular'] }] },
    // Schema-required (#1389): every IPC path, module and refusal list is the consumer's layout.
    'ipc-boundary': {
        tsconfigPath: 'tsconfig.base.json',
        transportFiles: ['apps/web/src/shell-transport.ts'],
        compositionFiles: ['apps/web/src/provide-native.ts'],
        bootstrapFiles: [],
        testOnlyModuleSuffixes: ['.spec-support'],
        retiredModules: [],
        retiredIdentifiers: [],
        forbiddenClassNamePatterns: [],
        legacyWireFile: null,
        bootstrapAllowedLegacyNames: [],
        legacyWireCommandPrefixes: [],
    },
    'ipc-contract-shape': {
        tsconfigPath: 'tsconfig.base.json',
        contractPaths: ['libraries/apis/shell-api/src/**'],
        apiClassSuffixes: ['ToNativeApi'],
        requiredProjectTags: [],
        forbiddenImportModules: [],
        forbiddenImportPaths: [],
    },
    'ipc-pairing': {
        tsconfigPath: 'tsconfig.base.json',
        contractPaths: ['libraries/apis/shell-api/src/**'],
        directions: [{ apiSuffix: 'ToNativeApi', wireDirection: 'native', senderFiles: ['apps/web/**'], receiverFiles: ['apps/shell/**'] }],
        wireTableFile: null,
        wireTableExport: null,
        forbiddenDispatchVariables: [],
    },
    'ipc-protocol-fingerprint': {
        tsconfigPath: 'tsconfig.base.json',
        contractPaths: ['libraries/apis/shell-api/src/**'],
        apiClassSuffixes: ['ToNativeApi'],
        wireTableFile: null,
        wireTableExport: null,
        normalizedSourceFiles: ['libraries/apis/shell-api/src/*Api.ts'],
        manifestPath: 'libraries/apis/shell-api/protocol-manifest.json',
        versionFile: 'libraries/apis/shell-api/src/bridge-protocol.ts',
        versionConstant: 'BRIDGE_PROTOCOL_VERSION',
        withoutBaseline: 'FAIL',
    },
    // Schema-required (#1179): which roles must carry a product tag decides which projects fail; and
    // (#1204) which products may depend on which decides which edges fail — [] allows no crossing.
    'product-tags': { roles: ['server', 'client', 'app'], productDependencies: [] },
};

function offEntries(names: string[], overrides: Record<string, unknown>): Record<string, unknown> {
    const base: Record<string, unknown> = {};
    for (const name of names)
        base[name] = {
            mode: 'OFF',
            turnOffRuleUntilEpoch: 0,
            turnOffRuleWhileOnBranch: null,
            ...EXTRA_REQUIRED[name],
        };
    return { ...base, ...overrides };
}

function allRulesOff(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    // Route each override to whichever section owns that name.
    const ruleOverrides: Record<string, unknown> = {};
    const guardOverrides: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(overrides)) {
        if (HOOK_GUARD_NAMES.includes(k)) guardOverrides[k] = v;
        else ruleOverrides[k] = v;
    }
    return {
        rules: offEntries(CODE_RULE_NAMES, ruleOverrides),
        hookGuards: offEntries(HOOK_GUARD_NAMES, guardOverrides),
        // match-rules is a required top-level section; [] is the allowed opt-out for these fixtures.
        'match-rules': [],
    };
}

function validPrGate(): Record<string, unknown> {
    return {
        mode: 'ON',
        buildCommand: 'echo ci',
        mergeMode: 'AUTO',
        reviewerAgents: 1,
        maxReviewerRounds: 2,
    };
}

// `sections` is { rules, hookGuards } from allRulesOff(); commands.pr-gate + the required
// excludePaths block are added here so the fixture always validates.
// The canonical shape: ONE flat glob list. The retired { rules, guards } object is rejected outright.
function validExcludePaths(): string[] {
    return [];
}
function writeConfig(sections: Record<string, unknown>, prGate: unknown = validPrGate()): string {
    return mktmp({
        [CONFIG_FILENAME]: JSON.stringify({
            ...sections,
            commands: { 'start-work': { maxDesignRounds: 0 }, 'pr-gate': prGate },
            excludePaths: validExcludePaths(),
        }),
    });
}

// A genuine syntax error survives every retry, so the hard failure is unchanged — but the message now
// names the retry count, so a race against another process's write is distinguishable from a real
// typo. The retry itself is unit-tested in config-file.spec.ts.
describe('loadAndValidate — malformed JSON', () => {
    it('throws InformAiError after the bounded retry, and says how many times it retried', () => {
        const dir = mktmp({ [CONFIG_FILENAME]: '{ this is not json' });
        expect(() => loadAndValidate(dir)).toThrow(
            'webpieces.config.json could not be parsed as JSON',
        );
        expect(() => loadAndValidate(dir)).toThrow('retried 3 times');
    });
});

describe('loadAndValidate', () => {
    it('returns lenient empties when no file is found', () => {
        const dir = mktmp({});
        const cwd = fs.mkdtempSync(path.join(dir, 'inner-'));
        const loaded = loadAndValidate(cwd);
        // May walk up to a real config; only assert the shape of the three views.
        expect(loaded.resolved.rules).toBeInstanceOf(Map);
        expect(loaded.rulesConfig).toBeDefined();
        expect(loaded.prGate).toBeDefined();
    });

    it('merges defaults with overrides and honors mode:OFF; exposes all three views', () => {
        const dir = writeConfig(
            allRulesOff({
                'max-file-lines': {
                    limit: 500,
                    mode: 'NEW_AND_MODIFIED_FILES',
                    turnOffRuleUntilEpoch: 0,
                    turnOffRuleWhileOnBranch: null,
                },
                'no-any-unknown': {
                    mode: 'OFF',
                    turnOffRuleUntilEpoch: 0,
                    turnOffRuleWhileOnBranch: null,
                },
            }),
        );
        const loaded = loadAndValidate(dir);

        expect(loaded.configPath).toBe(path.join(dir, CONFIG_FILENAME));
        expect(loaded.prGate.buildCommand).toBe('echo ci');

        const maxFileLines = loaded.resolved.rules.get('max-file-lines');
        expect(maxFileLines!.isOff).toBe(false);
        expect(maxFileLines!.options['limit']).toBe(500);

        const noAnyUnknown = loaded.resolved.rules.get('no-any-unknown');
        expect(noAnyUnknown!.isOff).toBe(true);
    });

    it('preserves unknown option keys for consumers that understand them', () => {
        const dir = writeConfig(
            allRulesOff({
                'no-destructure': {
                    mode: 'NEW_AND_MODIFIED_CODE',
                    disableAllowed: false,
                    turnOffRuleUntilEpoch: 12345,
                    turnOffRuleWhileOnBranch: null,
                },
            }),
        );
        const rule = loadAndValidate(dir).resolved.rules.get('no-destructure')!;
        expect(rule.options['disableAllowed']).toBe(false);
        expect(rule.options['turnOffRuleUntilEpoch']).toBe(12345);
    });

    it('throws listing missing rules when config has none', () => {
        const dir = mktmp({
            [CONFIG_FILENAME]: JSON.stringify({
                rules: {},
                commands: { 'start-work': { maxDesignRounds: 0 }, 'pr-gate': validPrGate() },
            }),
        });
        expect(() => loadAndValidate(dir)).toThrow('Not configured in webpieces.config.json');
    });

    it('throws when the commands.pr-gate block is missing entirely', () => {
        const dir = mktmp({ [CONFIG_FILENAME]: JSON.stringify(allRulesOff()) });
        expect(() => loadAndValidate(dir)).toThrow('[pr-gate] Not configured');
    });

    it('throws when the required excludePaths block is missing', () => {
        const dir = mktmp({
            [CONFIG_FILENAME]: JSON.stringify({
                ...allRulesOff(),
                commands: { 'start-work': { maxDesignRounds: 0 }, 'pr-gate': validPrGate() },
            }),
        });
        expect(() => loadAndValidate(dir)).toThrow('[excludePaths] Not configured');
    });

    it('parses excludePaths into the typed ExcludePaths view', () => {
        const dir = mktmp({
            [CONFIG_FILENAME]: JSON.stringify({
                ...allRulesOff(),
                commands: { 'start-work': { maxDesignRounds: 0 }, 'pr-gate': validPrGate() },
                excludePaths: ['repositories/**', 'vendor/**'],
            }),
        });
        expect(loadAndValidate(dir).excludePaths.paths).toEqual(['repositories/**', 'vendor/**']);
    });

    // The retired two-list object fails the LOAD, it is not unioned. Tolerating it is what kept consumer
    // configs (this repo's included) on the dead shape release after release.
    it('throws on the retired { rules, guards } object, naming the union it must become', () => {
        const dir = mktmp({
            [CONFIG_FILENAME]: JSON.stringify({
                ...allRulesOff(),
                commands: { 'start-work': { maxDesignRounds: 0 }, 'pr-gate': validPrGate() },
                excludePaths: { rules: ['repositories/**'], guards: ['vendor/**'] },
            }),
        });
        expect(() => loadAndValidate(dir)).toThrow('RETIRED');
        expect(() => loadAndValidate(dir)).toThrow('ONE array holding the union');
    });
});

describe('loadAndValidate — escape-hatch fields', () => {
    it('surfaces turnOffRuleUntilEpoch + turnOffRuleWhileOnBranch on the resolved rule (read directly)', () => {
        const dir = writeConfig(
            allRulesOff({
                'no-destructure': {
                    mode: 'NEW_AND_MODIFIED_CODE',
                    turnOffRuleUntilEpoch: 1771931925,
                    turnOffRuleWhileOnBranch: 'deanhiller/foo',
                },
            }),
        );
        const rule = loadAndValidate(dir).resolved.rules.get('no-destructure')!;
        // RuleGate + AbstractRule.shouldRun read these names directly — no aliasing/normalization anymore.
        expect(rule.options['turnOffRuleUntilEpoch']).toBe(1771931925);
        expect(rule.options['turnOffRuleWhileOnBranch']).toBe('deanhiller/foo');
    });

    it('preserves a null branch hatch (the always-on / no-branch value)', () => {
        const dir = writeConfig(
            allRulesOff({
                'no-destructure': {
                    mode: 'NEW_AND_MODIFIED_CODE',
                    turnOffRuleUntilEpoch: 0,
                    turnOffRuleWhileOnBranch: null,
                },
            }),
        );
        const rule = loadAndValidate(dir).resolved.rules.get('no-destructure')!;
        expect(rule.options['turnOffRuleWhileOnBranch']).toBeNull();
    });
});

describe('loadAndValidate — sections & commands', () => {
    it('errors when a policy is placed in another declared owner file', () => {
        const dir = writeConfig(allRulesOff());
        const ownerFile = path.join(dir, '.webpieces-config/rules/fixture-0.json');
        const entries = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
        entries['pr-lifecycle-guard'] = fixtureRuleRegistry.seedFor('pr-lifecycle-guard');
        fs.writeFileSync(ownerFile, JSON.stringify(entries));
        expect(() => loadAndValidate(dir)).toThrow(
            '"pr-lifecycle-guard" belongs to @webpieces/agent-workflow-rules',
        );
        expect(() => loadAndValidate(dir)).toThrow('Delete the "pr-lifecycle-guard" entry here and paste it into');
    });

    it('errors on a retired top-level pr-gate block', () => {
        const dir = mktmp({
            [CONFIG_FILENAME]: JSON.stringify({ ...allRulesOff(), 'pr-gate': validPrGate() }),
        });
        expect(() => loadAndValidate(dir)).toThrow('top-level "pr-gate" block is RETIRED');
    });

    it('throws on the retired flat commands.upsertPr instead of injecting it into the guard', () => {
        const sections = allRulesOff();
        const dir = mktmp({
            [CONFIG_FILENAME]: JSON.stringify({
                ...sections,
                commands: { 'start-work': { maxDesignRounds: 0 }, 'pr-gate': validPrGate(), upsertPr: 'pnpm my-upsert' },
                excludePaths: validExcludePaths(),
            }),
        });
        expect(() => loadAndValidate(dir)).toThrow('"upsertPr" is a RETIRED');
        expect(() => loadAndValidate(dir)).toThrow('commands.guardHints.prCreationOrPush');
    });

    it('sources both guard hints from commands.guardHints (canonical) into their guards', () => {
        const sections = allRulesOff();
        const dir = mktmp({
            [CONFIG_FILENAME]: JSON.stringify({
                ...sections,
                commands: {
                    'start-work': { maxDesignRounds: 0 },
                    'pr-gate': validPrGate(),
                    guardHints: {
                        prCreationOrPush: 'pnpm gh-upsert',
                        mergeInProgress: 'pnpm gh-finish',
                    },
                },
                excludePaths: validExcludePaths(),
            }),
        });
        const loaded = loadAndValidate(dir);
        expect(loaded.commands.upsertPr).toBe('pnpm gh-upsert');
        expect(loaded.commands.mergeComplete).toBe('pnpm gh-finish');
        // …and they are NOT written back onto any guard's config entry. The loader used to inject them
        // there as a default beneath per-guard `upsertPrCommand` / `mergeCompleteCommand` fields — a
        // second spelling that beat the commands section at the point of use, keyed on guard-name
        // literals that a rename could miss without failing the build. Both fields are deleted and the
        // resolved strings reach the two rules at CONSTRUCTION (see WorkflowRuleRuntime).
        const guard = loaded.rulesConfig['pr-lifecycle-guard'] as Record<string, unknown>;
        expect(guard['upsertPrCommand']).toBeUndefined();
        expect(guard['mergeCompleteCommand']).toBeUndefined();
    });

    // There is no precedence chain to test any more: a half-migrated file does not quietly resolve to the
    // canonical value, it fails until the retired key is gone. That is the point — a file that keeps
    // working with both keys present is a file nobody ever finishes migrating.
    it('still throws when guardHints is present but the retired flat key was left behind', () => {
        const sections = allRulesOff();
        const dir = mktmp({
            [CONFIG_FILENAME]: JSON.stringify({
                ...sections,
                commands: {
                    'start-work': { maxDesignRounds: 0 },
                    'pr-gate': validPrGate(),
                    guardHints: { prCreationOrPush: 'pnpm canonical' },
                    upsertPr: 'pnpm legacy',
                },
                excludePaths: validExcludePaths(),
            }),
        });
        expect(() => loadAndValidate(dir)).toThrow('"upsertPr" is a RETIRED');
    });

    it('falls back to the built-in default when guardHints omits a name', () => {
        const sections = allRulesOff();
        const dir = mktmp({
            [CONFIG_FILENAME]: JSON.stringify({
                ...sections,
                commands: {
                    'start-work': { maxDesignRounds: 0 },
                    'pr-gate': validPrGate(),
                    guardHints: { prCreationOrPush: 'pnpm canonical' },
                },
                excludePaths: validExcludePaths(),
            }),
        });
        const loaded = loadAndValidate(dir);
        expect(loaded.commands.upsertPr).toBe('pnpm canonical');
        expect(loaded.commands.mergeComplete).toBe('pnpm wp-finish-upsert-pr <tracker> <number>');
    });
});

// Regression for the config-validation banner (bugReport.md, released 0.3.241): a stale/unknown rule
// key made the guard fail closed on every Bash/Write/Edit EXCEPT edits to webpieces.config.json, but
// the surfaced banner never said so — so an AI read "everything is blocked" and escalated to the human
// instead of editing the config to unblock itself. The banner must tell the reader that editing
// webpieces.config.json is ALWAYS allowed through the guard, and that editing it is the whole fix.
//
// It used to ALSO lead with `pnpm install`, and this spec asserted that ordering. That assertion is
// REPLACED, not preserved: the guard bin runs only when package.json and node_modules already agree
// (ai-hook.sh gates on `[ -z "$DRIFT_PKG" ]`), so an install provably changes nothing here and naming
// it as step 1 is the detour that started this rewrite. What survives is the reason the ordering
// existed — do not gut valid config by deleting an unknown key — now aimed at the PIN.
describe('loadAndValidate — config-error banner (unblock instructions)', () => {
    function bannerFor(unknownRuleKey: string): string {
        const sections = allRulesOff();
        (sections['rules'] as Record<string, unknown>)[unknownRuleKey] = {
            mode: 'OFF',
            turnOffRuleUntilEpoch: 0,
        };
        const dir = writeConfig(sections);
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            loadAndValidate(dir);
        } catch (err: unknown) {
            const error = toError(err);
            return error.message;
        }
        throw new Error('expected loadAndValidate to throw on an unknown rule key');
    }

    it('tells the reader that editing webpieces.config.json is ALWAYS allowed (so an AI never deadlocks)', () => {
        const msg = bannerFor('totally-made-up-rule');
        expect(msg).toContain('ALWAYS allowed');
        expect(msg).toContain('webpieces.config.json');
    });

    it('names editing the config as THE fix, and rules `pnpm install` out instead of prescribing it', () => {
        const msg = bannerFor('totally-made-up-rule');
        expect(msg).toContain('THE FIX: edit the declared owner config files named above');
        expect(msg).toContain('Do NOT run `pnpm install`');
        expect(msg).not.toContain('FIX ORDER');
    });

    /**
     * END TO END, through the real loader: the advice a reader gets for an unknown key is DELETE IT, and
     * the stale @webpieces PIN survives only as the secondary note. This assertion used to demand the
     * opposite ("Do NOT delete a key just because it is reported unknown") — see config-pruner.spec.ts
     * for why that inversion cost a consumer most of a day.
     */
    it('tells the reader to DELETE an unknown key, keeping the @webpieces PIN as the secondary note', () => {
        const msg = bannerFor('totally-made-up-rule');
        expect(msg).toContain('DO delete any key reported as an unknown rule');
        expect(msg).not.toContain('Do NOT delete a key just because it is reported unknown');
        expect(msg).toContain('package.json pins an @webpieces OLDER');
    });

    // The self-contradiction the report opened on: one output, two opposite orders about `pnpm install`.
    it('never says both "run `pnpm install`" and "do NOT run `pnpm install`" in one output', () => {
        const msg = bannerFor('totally-made-up-rule');
        expect(msg.split('pnpm install')).toHaveLength(2);
        expect(msg).toContain('Do NOT run `pnpm install`');
    });
});

/**
 * Renamed guards used to be rewritten SILENTLY before validation, so the old name kept working forever and
 * no consumer was ever told to change it — which is why the alias table could never be deleted. Each rename
 * is now a hard error naming the new key. The rename itself is a one-line config edit.
 */
describe('loadAndValidate — retired guard names', () => {
    const RENAMES: readonly (readonly [string, string])[] = [
        // Each re-points at the POLICY key it lands on TODAY. Their old destinations are themselves
        // retired now, and a retirement whose movedTo names a dead key teaches the removed API.
        ['pr-merge-cleanup', 'pr-lifecycle-guard'],
        ['pr-creation-guard', 'pr-lifecycle-guard'],
        ['main-stale-guard', 'branch-state-guard'],
    ];

    for (const rename of RENAMES) {
        const oldName = rename[0];
        const newName = rename[1];
        it(`throws on the retired ${oldName} key and names ${newName}`, () => {
            const sections = allRulesOff();
            // Simulate a webpieces.config.json that still uses the OLD guard name.
            const guards = sections['hookGuards'] as Record<string, unknown>;
            guards[oldName] = guards[newName];
            delete guards[newName];
            const dir = writeConfig(sections);
            expect(() => loadAndValidate(dir)).toThrow(`"${oldName}" is a RETIRED`);
            expect(() => loadAndValidate(dir)).toThrow(newName);
        });
    }

    // The generic unknown-rule message can only say "delete it". For a RENAME that is destructive advice —
    // the value has to carry over to the new key — so a name the retirement table knows must take the
    // table's path and get the migration instruction instead.
    it('does not send a retired name down the "your validator is stale" path', () => {
        const sections = allRulesOff();
        const guards = sections['hookGuards'] as Record<string, unknown>;
        guards['main-stale-guard'] = guards['read-stale-guard'];
        delete guards['read-stale-guard'];
        const dir = writeConfig(sections);
        expect(() => loadAndValidate(dir)).not.toThrow('[main-stale-guard] Unknown rule');
    });
});

/**
 * THE POLICY GUARD, end to end. Every entry in RETIRED_CONFIG_KEYS must actually FAIL the load with its
 * destination named — that is the whole contract that lets webpieces ship config changes with no
 * backwards-compatible release: the agent is handed the edit and applies it.
 *
 * This loop is what makes the policy structural instead of aspirational. Re-add a `??` fallback that
 * quietly accepts a retired key — the exact thing that kept `commands.upsertPr` and the two-list
 * `excludePaths` alive in this repo's own config for releases — and the matching case goes red.
 */
describe('loadAndValidate — every retired key fails the load', () => {
    // Build the minimal config that still carries `entry`, so the ONLY reason to throw is the retirement.
    function configCarrying(entry: RetiredConfigKey): string {
        const sections = allRulesOff();
        if (entry.scope === 'field') {
            const [rule, field] = entry.key.split('.');
            const section = fixtureRuleRegistry.sectionFor(rule);
            const values = sections[section] as Record<string, Record<string, unknown>>;
            values[rule][field] = 'obsolete';
            return writeConfig(sections);
        }
        if (entry.scope === RETIRED_SCOPE_RULE) {
            const guards = sections['hookGuards'] as Record<string, unknown>;
            guards[entry.key] = {
                mode: 'OFF',
                turnOffRuleUntilEpoch: 0,
                turnOffRuleWhileOnBranch: null,
            };
            return writeConfig(sections);
        }
        if (entry.label === '[pr-gate.checklists]') {
            // A checklist ENTRY key: carried by an otherwise-valid entry (id + doc + required).
            const docRoot = mktmp({ 'doc.md': '# doc' });
            fs.writeFileSync(
                path.join(docRoot, CONFIG_FILENAME),
                JSON.stringify({
                    ...sections,
                    commands: {
                        'start-work': { maxDesignRounds: 0 },
                        'pr-gate': {
                            ...validPrGate(),
                            checklists: [
                                { id: 'x', doc: 'doc.md', required: true, [entry.key]: 'x' },
                            ],
                        },
                    },
                    excludePaths: validExcludePaths(),
                }),
            );
            return docRoot;
        }
        if (entry.label === '[excludePaths]') {
            return mktmp({
                [CONFIG_FILENAME]: JSON.stringify({
                    ...sections,
                    commands: { 'start-work': { maxDesignRounds: 0 }, 'pr-gate': validPrGate() },
                    excludePaths: { rules: [], guards: [] },
                }),
            });
        }
        return mktmp({
            [CONFIG_FILENAME]: JSON.stringify({
                ...sections,
                commands: { 'start-work': { maxDesignRounds: 0 }, 'pr-gate': validPrGate(), [entry.key]: 'pnpm something' },
                excludePaths: validExcludePaths(),
            }),
        });
    }

    /**
     * The guard is EXPERIMENTAL and switched ONLY from ~/.webpieces/config.json. Shipping it in
     * `defaultRules` is what made it a rule every consumer had to configure: with a default entry it is
     * loaded, the config-sync check (fault Y) finds no matching key, and EVERY Bash call is blocked on
     * upgrade. That happened. This assertion is the tripwire.
     */
    it('does not ship whole-repo-build-guard as a default rule — fault Y must be unreachable for it', () => {
        expect(Object.keys(defaultRules)).not.toContain('whole-repo-build-guard');
        expect(RULE_SCHEMAS['whole-repo-build-guard']).toBeUndefined();
        expect(SHIPPED_HOOK_GUARD_NAMES).not.toContain('whole-repo-build-guard');
    });

    for (const entry of RETIRED_CONFIG_KEYS) {
        it(`rejects ${entry.label} "${entry.key}" and names where it went`, () => {
            const dir = configCarrying(entry);
            if (entry.scope === 'field')
                expect(() => loadAndValidate(dir)).toThrow(entry.instruction);
            else expect(() => loadAndValidate(dir)).toThrow(`"${entry.key}" is a RETIRED`);
            if (entry.movedTo !== '') expect(() => loadAndValidate(dir)).toThrow(entry.movedTo);
        });
    }
});

// Issue #947: which reviewer agent a loaded config resolves to. No repo has to write the webpieces default;
// an agent of its own takes the override AND the name, and the half-configured shapes fail the load.
describe('loadAndValidate resolves the reviewer agent (overrideReviewerAgent)', () => {
    it('loads reviewerAgents zero as the explicit project review opt-out', () => {
        const loaded = loadAndValidate(
            writeConfig(allRulesOff(), { ...validPrGate(), reviewerAgents: 0 }),
        );
        expect(loaded.prGate.reviewer.maxAgents).toBe(0);
    });

    it('resolves to webpieces-reviewer when the config names no agent', () => {
        const loaded = loadAndValidate(writeConfig(allRulesOff()));
        expect(loaded.prGate.reviewer.agentName).toBe('webpieces-reviewer');
        expect(loaded.prGate.checklists).toEqual([]);
    });

    it('resolves to webpieces-reviewer when overrideReviewerAgent is false', () => {
        const loaded = loadAndValidate(
            writeConfig(allRulesOff(), { ...validPrGate(), overrideReviewerAgent: false }),
        );
        expect(loaded.prGate.reviewer.agentName).toBe('webpieces-reviewer');
    });

    it('resolves to the named agent under overrideReviewerAgent: true, and binds it into every checklist', () => {
        const dir = writeConfig(allRulesOff(), {
            ...validPrGate(),
            overrideReviewerAgent: true,
            reviewerAgentName: ' my-reviewer ',
            checklists: [{ id: 'a', doc: 'a.md', required: true }],
        });
        fs.writeFileSync(path.join(dir, 'a.md'), '# a');
        const loaded = loadAndValidate(dir);
        expect(loaded.prGate.reviewer.agentName).toBe('my-reviewer');
        expect(loaded.prGate.checklists[0].reviewer.agentName).toBe('my-reviewer');
    });

    it('fails the load on a reviewerAgentName without the override, naming both cures', () => {
        const dir = writeConfig(allRulesOff(), {
            ...validPrGate(),
            reviewerAgentName: 'webpieces-reviewer',
        });
        expect(() => loadAndValidate(dir)).toThrow('remove "reviewerAgentName"');
        expect(() => loadAndValidate(dir)).toThrow('set "overrideReviewerAgent": true');
    });

    it('fails the load on the override without a name, saying to add it', () => {
        const dir = writeConfig(allRulesOff(), { ...validPrGate(), overrideReviewerAgent: true });
        expect(() => loadAndValidate(dir)).toThrow(
            '"overrideReviewerAgent": true needs "reviewerAgentName"',
        );
    });

    it('fails the load on a non-boolean overrideReviewerAgent', () => {
        const dir = writeConfig(allRulesOff(), {
            ...validPrGate(),
            overrideReviewerAgent: 'yes',
            reviewerAgentName: 'x',
        });
        expect(() => loadAndValidate(dir)).toThrow('must be true or false');
    });
});


describe('config documentation delivery', () => {
    it('generates the required guide even when a fresh config fails validation', () => {
        const root = policyFixture.makeRepo('wp-config-guide-');
        fs.writeFileSync(path.join(root, CONFIG_FILENAME), JSON.stringify({ upgradePolicyWhy: 'old prose' }));
        expect(() => loadAndValidate(root)).toThrow('webpiecesConfigJsonDocumentation');
        const guide = fs.readFileSync(path.join(root, '.webpieces/instruct-ai/webpieces.config-policy.md'), 'utf8');
        expect(guide).toContain('Documentation lives outside JSON');
        expect(guide).toContain('$full-cycle');
        expect(guide).toContain('Confirm the repository targeted by the command');
        expect(guide).toContain('current main may already contain the policy');
        expect(guide).toContain('it requires no upstream Webpieces source checkout');
        expect(guide).not.toContain('That is the whole procedure');
    });
});


describe('target-scoped configuration diagnostics', () => {
    it('isolates two sequential explicit targets and leaves the valid client policy intact', () => {
        const client = writeConfig(allRulesOff());
        const upstream = writeConfig(allRulesOff());
        const clientFile = path.join(client, CONFIG_FILENAME);
        const upstreamFile = path.join(upstream, CONFIG_FILENAME);
        const clientDocument = JSON.parse(fs.readFileSync(clientFile, 'utf8'));
        clientDocument.commands['start-work'] = {
            maxDesignRounds: 1,
            designReviewMinFiles: 4,
            reviewerAgents: 1,
            prompts: { common: 'Read responsibilities', bug: 'Reproduce', feature: 'Describe behaviour' },
            checklists: [],
        };
        fs.writeFileSync(clientFile, JSON.stringify(clientDocument));
        const document = JSON.parse(fs.readFileSync(upstreamFile, 'utf8'));
        delete document.commands['start-work'];
        fs.writeFileSync(upstreamFile, JSON.stringify(document));
        const before = fs.readFileSync(clientFile, 'utf8');
        const nested = path.join(upstream, 'nested');
        fs.mkdirSync(nested);

        // Same public singleton, separate explicit workdirs: the second load must not retain the first.
        expect(loadAndValidate(client).commands.startWork.maxDesignRounds).toBe(1);
        let refusal: ConfigRepairError | undefined;
        try {
            loadAndValidate(nested);
        } catch (err: unknown) {
            const error = toError(err);
            expect(error).toBeInstanceOf(ConfigRepairError);
            refusal = error as ConfigRepairError;
        }
        expect(refusal).toBeDefined();
        const message = refusal!.message;
        expect(message.startsWith(
            `Blocked: invalid configuration for the repository targeted by this command.\n` +
            `Target repository: ${upstream}\nConfig file: ${upstreamFile}\n`,
        )).toBe(true);
        expect(message).toContain('[start-work] Not configured');
        expect(message).not.toContain(client);
        expect(message).toContain('current main may already contain the policy');
        expect(message).toContain('requires no upstream Webpieces source checkout');
        expect(refusal!.cures[0].editFile).toBe(upstreamFile);
        expect(fs.readFileSync(clientFile, 'utf8')).toBe(before);
        expect(loadAndValidate(client).commands.startWork.maxDesignRounds).toBe(1);

        // Reverse the targets to prove that both context and missing-policy errors follow each load.
        fs.writeFileSync(clientFile, JSON.stringify(document));
        fs.writeFileSync(upstreamFile, JSON.stringify(clientDocument));
        expect(loadAndValidate(nested).commands.startWork.maxDesignRounds).toBe(1);
        expect(() => loadAndValidate(client)).toThrow(`Target repository: ${client}`);
        expect(() => loadAndValidate(client)).toThrow(`Config file: ${clientFile}`);
    });
});


describe('malformed experiment policy diagnostics through the public loader', () => {
    function assertRepair(root: string, diagnosis: string): void {
        let refusal: Error | undefined;
        try {
            loadAndValidate(root);
        } catch (err: unknown) {
            const error = toError(err);
            refusal = error;
        }
        expect(refusal).toBeInstanceOf(ConfigRepairError);
        expect(refusal!.message).toContain(diagnosis);
        expect(refusal!.message).toContain(path.join(root, CONFIG_FILENAME));
        expect((refusal as ConfigRepairError).cures[0].editFile).toBe(path.join(root, CONFIG_FILENAME));
    }

    it.each([true, 1, 'ON', false, 0, '', null, []])(
        'keeps malformed experiment %j on the structured repair path',
        (experiment) => {
            const root = writeConfig(allRulesOff());
            const file = path.join(root, CONFIG_FILENAME);
            const document = JSON.parse(fs.readFileSync(file, 'utf8'));
            document.commands['start-work'].experiment = experiment;
            fs.writeFileSync(file, JSON.stringify(document));
            assertRepair(root, '[start-work].experiment must be an object.');
        },
    );
    it.each(['0', false, null, [], { valueOf: null, toString: null }])(
        'does not coerce malformed ON design budget %j before validation',
        (rounds) => {
            const root = writeConfig(allRulesOff());
            const file = path.join(root, CONFIG_FILENAME);
            const document = JSON.parse(fs.readFileSync(file, 'utf8'));
            document.commands['start-work'] = {
                maxDesignRounds: rounds,
                experiment: { mode: 'ON', onWhileOnBranch: null },
            };
            fs.writeFileSync(file, JSON.stringify(document));
            assertRepair(root, 'must be a nonnegative integer');
        },
    );
    it('still requires a positive budget for a well-shaped ON experiment', () => {
        const root = writeConfig(allRulesOff());
        const file = path.join(root, CONFIG_FILENAME);
        const document = JSON.parse(fs.readFileSync(file, 'utf8'));
        document.commands['start-work'].experiment = { mode: 'ON', onWhileOnBranch: null };
        fs.writeFileSync(file, JSON.stringify(document));
        assertRepair(root, 'experiment ON requires positive maxDesignRounds.');
    });
});
