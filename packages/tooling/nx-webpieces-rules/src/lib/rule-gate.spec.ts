import { policyFixture } from '@webpieces/tooling-testkit';
import { RulePackRegistry } from '@webpieces/rules-config';
const fixtureRuleRegistry = new RulePackRegistry(policyFixture.manifests());
import { specTempDirs } from '@webpieces/tooling-testkit';
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
    allRuleNames,
    sectionForRule,
    seedEntryForRule,
    CONFIG_FILENAME,
} from '@webpieces/rules-config';
import { RuleGate } from './rule-gate';

// A webpieces.config.json that VALIDATES: every built-in present in its correct section (all OFF),
// plus the required commands.pr-gate / excludePaths / match-rules blocks. `overrides` replaces
// individual rule entries so a test can turn one rule on/off or time-box it.
// webpieces-disable no-any-unknown -- raw config JSON is an opaque option bag, exactly as consumers write it
function writeConfig(overrides: Record<string, Record<string, unknown>> = {}): string {
    const rules: Record<string, unknown> = {};
    const hookGuards: Record<string, unknown> = {};
    for (const name of allRuleNames(fixtureRuleRegistry)) {
        // webpieces-disable no-any-unknown -- one rule's opaque option bag
        const entry: Record<string, unknown> = {
            ...seedEntryForRule(name, fixtureRuleRegistry),
            mode: 'OFF',
            turnOffRuleUntilEpoch: 0,
            turnOffRuleWhileOnBranch: null,
        };
        const target =
            sectionForRule(name, fixtureRuleRegistry) === 'hookGuards' ? hookGuards : rules;
        // Overrides are merged OVER the base entry so a test that only tweaks mode/epoch still carries the
        // required turnOffRuleWhileOnBranch (and autoReapMergedBranches) from the base.
        target[name] = overrides[name] ? { ...entry, ...overrides[name] } : entry;
    }
    const dir = policyFixture.makeRepo('wp-rule-gate-');
    policyFixture.writeOwnerConfig(dir, {
        rules,
        hookGuards,
        commands: {
            'start-work': { maxDesignRounds: 0 },
            'pr-gate': {
                mode: 'ON',
                buildCommand: 'echo ci',
                mergeMode: 'AUTO',
                reviewerAgents: 1,
                maxReviewerRounds: 2,
            },
        },
        excludePaths: [],
        'match-rules': [],
    });
    return dir;
}

// 3 days out: a FUTURE epoch that is also comfortably inside the one-week cap the config validator
// enforces (MAX_TURN_OFF_EPOCH_DAYS). A 30-day fixture now fails config validation before the skip is
// reached, and a fixture ON the boundary would depend on how long the suite takes to get here.
const FUTURE_EPOCH = Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 3;

describe('RuleGate', () => {
    it('runs an explicitly configured RUN_EVERY_TIME policy', () => {
        const dir = writeConfig({
            'validate-packagejson': { mode: 'RUN_EVERY_TIME', turnOffRuleUntilEpoch: 0 },
        });
        expect(new RuleGate().skipReason(dir, 'validate-packagejson', false)).toBeNull();
    });

    it('skips the rule when mode is OFF', () => {
        const dir = writeConfig();
        expect(new RuleGate().skipReason(dir, 'validate-packagejson', false)).toBe('mode: OFF');
        expect(new RuleGate().isDisabled(dir, 'validate-packagejson', false)).toBe(true);
    });

    it('honors turnOffRuleUntilEpoch for a baseline rule (honorEpoch = true)', () => {
        const dir = writeConfig({
            'validate-architecture-unchanged': {
                mode: 'RUN_EVERY_TIME',
                turnOffRuleUntilEpoch: FUTURE_EPOCH,
            },
        });
        const reason = new RuleGate().skipReason(dir, 'validate-architecture-unchanged', true);
        expect(reason).toContain('turnOffRuleUntilEpoch');
    });

    it('IGNORES the time-box hatch when the caller opts out with honorEpoch = false', () => {
        const dir = writeConfig({
            'validate-versions-locked': {
                mode: 'RUN_EVERY_TIME',
                turnOffRuleUntilEpoch: FUTURE_EPOCH,
            },
        });
        expect(new RuleGate().skipReason(dir, 'validate-versions-locked', false)).toBeNull();
    });

    it('honors validate-packagejson time-box now that its executor passes honorEpoch = true', () => {
        const dir = writeConfig({
            'validate-packagejson': { mode: 'RUN_EVERY_TIME', turnOffRuleUntilEpoch: FUTURE_EPOCH },
        });
        expect(new RuleGate().isDisabled(dir, 'validate-packagejson', true)).toBe(true);
    });

    it('honors the new turnOffRuleUntilEpoch field name end-to-end (read directly)', () => {
        const dir = writeConfig({
            'validate-packagejson': { mode: 'RUN_EVERY_TIME', turnOffRuleUntilEpoch: FUTURE_EPOCH },
        });
        const reason = new RuleGate().skipReason(dir, 'validate-packagejson', true);
        expect(reason).toContain('turnOffRuleUntilEpoch');
    });

    it('a past epoch leaves an epoch-gated rule active', () => {
        const dir = writeConfig({
            'validate-no-architecture-cycles': { mode: 'RUN_EVERY_TIME', turnOffRuleUntilEpoch: 0 },
        });
        expect(new RuleGate().skipReason(dir, 'validate-no-architecture-cycles', true)).toBeNull();
    });

    it('rejects an absent policy instead of enabling it implicitly', () => {
        // No webpieces.config.json anywhere under this tmp dir chain would still walk UP to a real
        // repo config, so instead ask for a rule name that no config or default declares.
        const dir = writeConfig();
        expect(() => new RuleGate().skipReason(dir, 'some-rule-nobody-configured', true)).toThrow(
            'not explicitly configured',
        );
    });
});
