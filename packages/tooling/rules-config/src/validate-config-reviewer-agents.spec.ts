import { describe, it, expect } from 'vitest';
import { validatePrGateSection } from './validate-config';

// Split out of validate-config.spec.ts, which is at the 700-line cap. Same subject as its sibling
// validate-config-checklists.spec.ts: one pr-gate sub-section, validated on its own.

/**
 * `reviewerAgents` is REQUIRED for the same reason `mergeMode` and `required` are: it sets the PRICE of
 * every review round, and a price nobody chose is what makes a gate expensive enough to stop being run.
 * It used to be optional, where absent meant one SEPARATE subagent per checklist — so a repo with four
 * required checklists charged a one-line typo fix four full reviewer spawns, silently, never having asked.
 */
describe('validatePrGateSection — reviewerAgents (required cap)', () => {

    it('REQUIRES reviewerAgents — the price of a review round is never guessed', () => {
        const bad = validatePrGateSection({ mode: 'ON', buildCommand: 'x', mergeMode: 'AUTO' });
        expect(bad.some(e => e.includes('Missing required field "reviewerAgents"'))).toBe(true);
    });

    // The missing-key message has to TEACH the number, because the reader has never seen this key: what 1
    // buys, what a higher number buys, and that there is deliberately no default.
    it('the missing-key error hands over the exact line AND what the number means', () => {
        const bad = validatePrGateSection({ mode: 'ON', buildCommand: 'x', mergeMode: 'AUTO' });
        const msg = bad.find(e => e.includes('"reviewerAgents"')) ?? '';
        expect(msg).toContain('"reviewerAgents": 1,');
        expect(msg).toContain('0 = reviewer-agent reviews are disabled');
        expect(msg).toContain('ONE subagent reviews every owed checklist');
        expect(msg).toContain('deliberately no default');
    });

    it('accepts zero and positive integers', () => {
        for (const reviewerAgents of [0, 1, 2, 7]) {
            expect(validatePrGateSection({ mode: 'ON', buildCommand: 'x', mergeMode: 'AUTO', reviewerAgents, maxReviewerRounds: 2 })).toEqual([]);
        }
    });

    it('rejects negatives, fractions, strings, null and booleans', () => {
        for (const reviewerAgents of [-1, 1.5, '1', null, true]) {
            const errors = validatePrGateSection({ mode: 'ON', buildCommand: 'x', mergeMode: 'AUTO', reviewerAgents, maxReviewerRounds: 2 });
            expect(errors.some(e => e.includes('must be a nonnegative integer'))).toBe(true);
        }
    });
});

/**
 * Issue #1579: `reviewerAgents` may also be an array of size tiers, so the diff picks the agent count. The
 * number form stays (the acceptance criteria require it to behave exactly as before); `generatedPatterns`
 * belongs to the tier form — required beside tiers, rejected beside a number.
 */
describe('validatePrGateSection — reviewerAgents size tiers (#1579)', () => {
    const base = { mode: 'ON', buildCommand: 'x', mergeMode: 'AUTO', maxReviewerRounds: 2 };
    const tiers = [{ maxChangedLines: 300, agents: 1 }, { maxChangedLines: 2000, maxChangedFiles: 40, agents: 2 }, { agents: 3 }];

    it('accepts tiers whose last entry is unlimited, beside generatedPatterns', () => {
        expect(validatePrGateSection({ ...base, reviewerAgents: tiers, generatedPatterns: ['**/__generated__/**'] })).toEqual([]);
        expect(validatePrGateSection({ ...base, reviewerAgents: [{ agents: 2 }], generatedPatterns: [] })).toEqual([]);
    });

    it('REQUIRES generatedPatterns beside tiers, and teaches what is always excluded', () => {
        const errors = validatePrGateSection({ ...base, reviewerAgents: tiers });
        const msg = errors.find(e => e.includes('Missing required field "generatedPatterns"')) ?? '';
        expect(msg).toContain('design.json');
        expect(msg).toContain('lockfiles');
    });

    it('REJECTS generatedPatterns beside a plain number — it would control nothing', () => {
        const errors = validatePrGateSection({ ...base, reviewerAgents: 1, generatedPatterns: [] });
        expect(errors.some(e => e.includes('"generatedPatterns" is set but "reviewerAgents" is a number'))).toBe(true);
    });

    it('rejects an empty array, a limited last tier, an unlimited middle tier, bad agents and unknown keys', () => {
        const check = (reviewerAgents: unknown, needle: string): void => {
            const errors = validatePrGateSection({ ...base, reviewerAgents, generatedPatterns: [] });
            expect(errors.some(e => e.includes(needle)), `${JSON.stringify(reviewerAgents)} → ${errors.join(' | ')}`).toBe(true);
        };
        check([], 'is an empty array');
        check([{ maxChangedLines: 10, agents: 1 }], 'is the LAST tier');
        check([{ agents: 1 }, { agents: 2 }], 'Only the LAST tier may be unlimited');
        check([{ maxChangedLines: 10, agents: 0 }, { agents: 2 }], 'must be a positive integer');
        check([{ maxLines: 10, agents: 1 }, { agents: 2 }], 'unknown key "maxLines"');
        check([{ maxChangedLines: -1, agents: 1 }, { agents: 2 }], 'must be a nonnegative integer');
    });

    it('rejects non-string generatedPatterns entries', () => {
        const errors = validatePrGateSection({ ...base, reviewerAgents: tiers, generatedPatterns: [3] });
        expect(errors.some(e => e.includes('"generatedPatterns" = [3] is not valid'))).toBe(true);
    });
});
