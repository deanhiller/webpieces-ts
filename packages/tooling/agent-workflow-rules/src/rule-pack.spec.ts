import { loadKeylessBashRules, loadKeylessFileRules } from './core/load-rules';
import { L0_FAULT_NAMES, buildCommandsConfig } from '@webpieces/rules-config';

// commands.start-work ON, so the two guards it switches on (#1529) are constructed and cataloged too.
const ON_START_WORK = buildCommandsConfig({ 'start-work': { maxDesignRounds: 1, designReviewMinFiles: 4, reviewerAgents: 1 } }).startWork;
import baseline from './rule-ownership-baseline.json';
import { describe, it, expect } from 'vitest';
import { rulePackManifest } from './rule-pack';
import { RulePackRegistry, validateWebpiecesConfig } from '@webpieces/rules-config';

describe('agent-workflow-rules compatibility manifest', () => {
    it('declares unique owned schemas with the supported API and real package version', () => {
        expect(rulePackManifest.apiVersion).toBe(3);
        expect(rulePackManifest.packageVersion).toBeTruthy();
        expect(new Set(rulePackManifest.ownedRules.map((rule) => rule.id)).size).toBe(
            rulePackManifest.ownedRules.length,
        );
        for (const rule of rulePackManifest.ownedRules) {
            expect(rule.schemaApiVersion).toBe(1);
        }
    });

    it('provides exactly one native implementation for each owned policy', () => {
        const own = rulePackManifest.contributions.filter(
            (contribution) => contribution.ownerPack === rulePackManifest.packageName,
        );
        expect(own.map((contribution) => contribution.ruleId).sort()).toEqual(
            rulePackManifest.ownedRules.map((rule) => rule.id).sort(),
        );
        const ownerOnly = new RulePackRegistry([{ ...rulePackManifest, contributions: own }]);
        expect(ownerOnly.ruleIds().length).toBe(rulePackManifest.ownedRules.length);
    });
});

it('preserves every existing owned schema, optional knob, and reviewed seed', () => {
    // The baseline records the schema config is VALIDATED against: the owner's fields plus the
    // framework-owned universal fields the registry merges in (#1253).
    const own = rulePackManifest.contributions.filter(
        (contribution) => contribution.ownerPack === rulePackManifest.packageName,
    );
    const registry = new RulePackRegistry([{ ...rulePackManifest, contributions: own }]);
    for (const [id, previous] of Object.entries(baseline)) {
        const rule = rulePackManifest.ownedRules.find((rule) => rule.id === id)!;
        expect(registry.schemaFor(id)).toEqual(previous.schema);
        expect(rule.optionalTuning).toEqual(previous.optionalTuning);
        expect(rule.recommendedSeed).toEqual(previous.recommendedSeed);
    }
});

it('requires explicit settings for every owned policy, including future additions', () => {
    const own = rulePackManifest.contributions.filter(
        (contribution) => contribution.ownerPack === rulePackManifest.packageName,
    );
    const registry = new RulePackRegistry([{ ...rulePackManifest, contributions: own }]);
    const all = Object.fromEntries(registry.ruleIds().map((id) => [id, registry.seedFor(id)]));
    expect(validateWebpiecesConfig(all, registry)).toEqual([]);
    for (const rule of rulePackManifest.ownedRules) {
        const configured = { ...all };
        delete configured[rule.id];
        expect(validateWebpiecesConfig(configured, registry).join('\n')).toContain(
            `[${rule.id}] Not configured`,
        );
        expect(
            Object.keys(rule.optionalTuning).every(
                (key) => key !== 'mode' && registry.schemaFor(rule.id)[key].optional,
            ),
        ).toBe(true);
        expect(
            registry.validateRuleConfig(rule.id, { ...rule.recommendedSeed, mode: 'OFF' }),
        ).toEqual([]);
        for (const [field, definition] of Object.entries(registry.schemaFor(rule.id))) {
            if (definition.optional) continue;
            const incomplete = { ...rule.recommendedSeed, mode: 'OFF' };
            delete incomplete[field];
            expect(registry.validateRuleConfig(rule.id, incomplete).join('\n')).toContain(
                `${rule.id}.${field} is required`,
            );
        }
    }
});

it('catalogs the actual keyless guards and reserves fixed invariants outside configurable policy', () => {
    const native = rulePackManifest.contributions.filter(
        (contribution) => contribution.ownerPack === rulePackManifest.packageName,
    );
    const registry = new RulePackRegistry([{ ...rulePackManifest, contributions: native }]);
    for (const guard of [...loadKeylessBashRules('pnpm wp-ci', ON_START_WORK), ...loadKeylessFileRules(ON_START_WORK)]) {
        const entry = registry.safeguardCatalog().find((entry) => entry.id === guard.name)!;
        expect(entry).toBeDefined();
        expect(entry.activation).toBe('fixed');
    }
    for (const id of Object.values(L0_FAULT_NAMES)) {
        expect(registry.safeguardCatalog().find((entry) => entry.id === id)?.activation).toBe(
            'fixed',
        );
        expect(registry.hasRule(id)).toBe(false);
        expect(validateWebpiecesConfig({ [id]: { mode: 'OFF' } }, registry).join('\n')).toContain(
            'fixed safety cannot be disabled',
        );
    }
});
