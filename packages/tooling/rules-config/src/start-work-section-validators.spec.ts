import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { specTempDirs } from '@webpieces/tooling-testkit';

import { validateStartWorkSection } from './start-work-section-validators';
import { buildStartWorkConfig, START_WORK_NOT_CONFIGURED } from './start-work-config';
import { buildCommandsConfig } from './commands-config';

// commands.start-work (#1529): REQUIRED, no default, seeded OFF; ON demands every key an agent is told or charged.

const PROMPTS = { common: 'read the architecture', bug: 'reproduce it first', feature: 'state offline behaviour' };
const ON = { maxDesignRounds: 1, designReviewMinFiles: 4, reviewerAgents: 1, prompts: PROMPTS };

describe('validateStartWorkSection', () => {
    it('a missing block fails, printing the entry to paste seeded "maxDesignRounds": 0 and saying there is no default', () => {
        const errors = validateStartWorkSection(undefined);
        expect(errors).toHaveLength(1);
        expect(errors[0]).toContain('[start-work] Not configured');
        expect(errors[0]).toContain('"start-work": {\n      "maxDesignRounds": 0\n    }');
        expect(errors[0]).toContain('There is no default');
        expect(errors[0]).toContain('pnpm wp-start-work <tracker> <number> --branch <name> --kind bug|feature');
    });

    it('accepts { "maxDesignRounds": 0 } alone — OFF needs nothing else', () => {
        expect(validateStartWorkSection({ maxDesignRounds: 0 })).toEqual([]);
    });

    it('an empty block still fails: maxDesignRounds is the decision and has no default', () => {
        expect(validateStartWorkSection({}).join('\n')).toContain('Missing required field "maxDesignRounds"');
    });

    it('accepts a complete ON block', () => {
        expect(validateStartWorkSection(ON)).toEqual([]);
    });

    it('ON without the keys it needs names every one of them', () => {
        const errors = validateStartWorkSection({ maxDesignRounds: 2 }).join('\n');
        expect(errors).toContain('Missing required field "designReviewMinFiles"');
        expect(errors).toContain('Missing required field "reviewerAgents"');
        expect(errors).toContain('Missing required field "prompts"');
    });

    it('ON rejects an empty or missing prompt', () => {
        const errors = validateStartWorkSection({ ...ON, prompts: { common: ' ', bug: 'x' } }).join('\n');
        expect(errors).toContain('"prompts.common" is required and must be non-empty');
        expect(errors).toContain('"prompts.feature" is required and must be non-empty');
        expect(errors).not.toContain('"prompts.bug"');
    });

    it('rejects bad types', () => {
        const errors = validateStartWorkSection({
            maxDesignRounds: -1, designReviewMinFiles: 'four', reviewerAgents: 1.5, prompts: [],
        }).join('\n');
        expect(errors).toContain('"maxDesignRounds" = -1 is not valid');
        expect(errors).toContain('"designReviewMinFiles" = "four" is not valid');
        expect(errors).toContain('[start-work] "reviewerAgents" = 1.5 is not valid');
        expect(errors).toContain('"prompts" must be an object');
        expect(validateStartWorkSection('on')[0]).toContain('"start-work" must be an object');
    });

    it('rejects unknown keys, inside prompts too, and retired *Why keys', () => {
        const errors = validateStartWorkSection({
            maxDesignRounds: 0, alwaysReview: true, maxDesignRoundsWhy: 'because', prompts: { chore: 'x' },
        }).join('\n');
        expect(errors).toContain('[start-work] Unknown key "alwaysReview"');
        expect(errors).toContain('"maxDesignRoundsWhy" is a retired inline documentation key');
        expect(errors).toContain('[start-work] prompts Unknown key "chore"');
    });

    it('validates checklists with pr-gate\'s validator, labelled [start-work], including a doc that does not exist', () => {
        const repo = specTempDirs.make('wp-startwork-cfg-');
        fs.mkdirSync(path.join(repo, '.claude', 'design-review'), { recursive: true });
        fs.writeFileSync(path.join(repo, '.claude', 'design-review', 'offline.md'), '# offline\n');
        const good = { id: 'offline', doc: '.claude/design-review/offline.md', patterns: ['apps/mobile/**'], required: true };
        expect(validateStartWorkSection({ ...ON, checklists: [good] }, repo)).toEqual([]);
        const errors = validateStartWorkSection(
            { ...ON, checklists: [{ ...good, doc: '.claude/design-review/gone.md' }, { id: 'x', doc: 'a.md' }] }, repo).join('\n');
        expect(errors).toContain('[start-work] start-work.checklists in webpieces.config.json "offline".doc ".claude/design-review/gone.md" does not exist');
        expect(errors).toContain('[start-work] checklists[1] ("x") is missing "required"');
        // Worded for the DESIGN review, never for the PR gate the shared validator was written for.
        expect(errors).toContain('The design does not leave review until this reviewer passes');
        expect(errors).not.toContain('wp-finish-upsert-pr');
        expect(validateStartWorkSection({ ...ON, reviewerAgents: undefined }).join('\n'))
            .toContain('design-reviewer agents are disabled for this project while the start-work flow stays on');
    });
});

describe('buildStartWorkConfig', () => {
    it('OFF at 0, ON at ≥ 1, and the cfg= stamp names rounds, minFiles and agents', () => {
        expect(buildStartWorkConfig({ maxDesignRounds: 0 }, 'webpieces-reviewer').enabled).toBe(false);
        const on = buildStartWorkConfig({ ...ON, maxDesignRounds: 2 }, 'webpieces-reviewer');
        expect(on.enabled).toBe(true);
        expect(on.stamp()).toBe('rounds:2,minFiles:4,agents:1');
        expect(on.prompts.feature).toBe('state offline behaviour');
        expect(on.reviewer.agentName).toBe('webpieces-reviewer');
    });

    it('a repo with no config file at all is OFF', () => {
        expect(START_WORK_NOT_CONFIGURED.enabled).toBe(false);
        expect(buildCommandsConfig(undefined).startWork.enabled).toBe(false);
    });
});
