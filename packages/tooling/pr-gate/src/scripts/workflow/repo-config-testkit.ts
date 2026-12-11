import { policyFixture } from '@webpieces/tooling-testkit';
import { RulePackRegistry, SelectedPolicyPack } from '@webpieces/rules-config';
const fixtureRuleRegistry = new RulePackRegistry(policyFixture.manifests());
import * as fs from 'fs';
import * as path from 'path';
import { InformAiError } from '@webpieces/tooling-common';

import {
    allRuleNames,
    DEFAULT_REVIEWER_AGENT_NAME,
    PackPolicyDeclaration,
    PackPolicyFiles,
    retiredRuleFor,
    sectionForRule,
    seedEntryForRule,
} from '@webpieces/rules-config';

/**
 * THIS repo's own `webpieces.config.json`, prepared for use inside a temp clone.
 *
 * Specs that exercise a command end-to-end need a config the REAL validator accepts, and using the
 * repo's own file (rather than a hand-rolled minimal one) is what keeps them honest — a stub drifts out
 * from under the validator on the next config change. These adjustments are needed to make that file
 * usable outside this checkout, and all are the same for every such spec, so they live here once:
 *
 *  1. `checklists` is dropped. Its `doc` paths are validated REPO-RELATIVE and point at
 *     `.claude/review/*.md`, which exist here and not in a temp clone.
 *  2. Explicit owner files are read from the root declarations and converted to the frozen
 *     PolicyFixture transport ONLY inside these tests. Production loading accepts only owner files.
 *     Every locally-known rule is completed from its SEED. The repo's config is validated by the PUBLISHED
 *     validator and therefore lags local source by one release
 *     (`.claude/rules/published-vs-local-source.md`): a rule added in this working tree cannot get a
 *     config entry or newly-required field until its release ships,
 *     while the LOCAL validator a spec runs already demands one. Without this, adding any rule turns
 *     these specs red for exactly one release — a failure that says nothing about the code under test.
 *  3. Every RETIRED rule entry is dropped — the same one-release lag pointing the other way. When a rule
 *     is retired in this working tree, the repo's config must KEEP its entry until the release carrying
 *     the retirement ships (deleting it early would fail the published validator and block every Bash
 *     call), while the LOCAL validator already REJECTS it. Same trade as (2), same fix.
 *  4. A `commands.pr-gate.reviewerAgentName` naming the webpieces default WITHOUT `overrideReviewerAgent`
 *     is dropped — the same one-release lag again (issue #947). The published validator still REQUIRES the
 *     key, so the repo's config must carry it until the release making it optional ships, while the LOCAL
 *     validator already rejects a name without the override. A follow-up PR removes it from the live config.
 *
 * A testkit, not product code: nothing in a published bin imports it (same role as ai-hook-rules'
 * `shim-testkit.ts`).
 */
export class RepoConfigFixture {
    /** The repo's config as a mutable object, checklists dropped and local seed fields completed. */
    // webpieces-disable no-any-unknown -- the repo's own config document, opaque until a spec edits it
    load(): Record<string, unknown> {
        const source = path.join(
            __dirname,
            '..',
            '..',
            '..',
            '..',
            '..',
            '..',
            'webpieces.config.json',
        );
        // webpieces-disable no-any-unknown -- parsed JSON, narrowed by the accessors below
        const config = JSON.parse(fs.readFileSync(source, 'utf8')) as Record<string, unknown>;
        // webpieces-disable no-any-unknown -- narrowing one nested section
        const commands = config['commands'] as Record<string, Record<string, unknown>>;
        delete commands['pr-gate']['checklists'];
        delete commands['pr-gate']['checklistsWhy'];
        const prGate = commands['pr-gate'];
        // Local source requires this before the published validator permits the live repo to add it.
        prGate['maxReviewerRounds'] = 2;
        // Same lag (#1529): local source REQUIRES commands.start-work, and the published validator rejects
        // it as unknown, so the live config gains the block only after the release that defines it. Seeded
        // OFF here — exactly the entry the missing-block error tells a consumer to paste.
        if (!('start-work' in commands)) commands['start-work'] = { maxDesignRounds: 0 };
        if (
            prGate['overrideReviewerAgent'] !== true &&
            prGate['reviewerAgentName'] === DEFAULT_REVIEWER_AGENT_NAME
        ) {
            delete prGate['reviewerAgentName'];
        }
        this.loadOwnedRules(config, path.dirname(source));
        this.completeRulesFromSeed(config);
        return config;
    }

    // webpieces-disable no-any-unknown -- test-only transport for PolicyFixture.writeOwnerConfig, never a production accepted shape
    private loadOwnedRules(config: Record<string, unknown>, root: string): void {
        // webpieces-disable no-any-unknown -- parsed owner entries remain opaque until fixture validation
        const rules: Record<string, unknown> = {};
        // webpieces-disable no-any-unknown -- parsed owner entries remain opaque until fixture validation
        const guards: Record<string, unknown> = {};
        // The live repository is still governed by the installed release. Only this test transport
        // reads its declaration paths before projecting into the local source's current fixture layout.
        // webpieces-disable no-any-unknown -- installed tooling validates this repository input; fixture output uses strict current validation
        const declarations = (config['rulePacks'] as PackPolicyDeclaration[]).map(
            (entry) => new PackPolicyDeclaration(entry.package, entry.config),
        );
        // Check live ownership before projecting into the fixture's deliberately frozen packs.
        // Newly published policies remain enforced by the real repository; these workflow fixtures
        // carry only policies their selected manifests own. Unknown live keys still fail here.
        // Ownership only — the INSTALLED manifests are one release behind this source, so validating
        // them against the local registry would judge a published pack by unreleased rules (#1253).
        const liveOwned = new Set(
            new PackPolicyFiles()
                .select(root, declarations)
                .flatMap((pack: SelectedPolicyPack) => pack.manifest.ownedRules.map((rule) => rule.id)),
        );
        for (const declaration of declarations) {
            // webpieces-disable no-any-unknown -- repository owner JSON, consumed by the real fixture validator
            const entries = JSON.parse(
                fs.readFileSync(path.join(root, declaration.config), 'utf8'),
            ) as Record<string, unknown>;
            for (const name of Object.keys(entries)) {
                if (!liveOwned.has(name))
                    throw new InformAiError(`Unknown rule ${name}. Declare its owning pack.`);
                if (!fixtureRuleRegistry.hasRule(name)) continue;
                if (retiredRuleFor(name, fixtureRuleRegistry) !== null) continue;
                const section =
                    sectionForRule(name, fixtureRuleRegistry) === 'hookGuards' ? guards : rules;
                section[name] = entries[name];
            }
        }
        config['rules'] = rules;
        config['hookGuards'] = guards;
    }

    /** Write `config` (usually a `load()` result a spec has edited) as the config of `dir`. */
    // webpieces-disable no-any-unknown -- see load()
    writeTo(dir: string, config: Record<string, unknown>): void {
        policyFixture.writeOwnerConfig(dir, config);
    }

    // webpieces-disable no-any-unknown -- see load()
    private completeRulesFromSeed(config: Record<string, unknown>): void {
        // webpieces-disable no-any-unknown -- narrowing the two rule sections
        const rules = config['rules'] as Record<string, unknown>;
        // webpieces-disable no-any-unknown -- narrowing the two rule sections
        const guards = config['hookGuards'] as Record<string, unknown>;
        for (const name of allRuleNames(fixtureRuleRegistry)) {
            const section =
                sectionForRule(name, fixtureRuleRegistry) === 'hookGuards' ? guards : rules;
            const seed = seedEntryForRule(name, fixtureRuleRegistry);
            // webpieces-disable no-any-unknown -- one rule's opaque config entry, merged over its typed seed
            const existing = section[name] as Record<string, unknown> | undefined;
            section[name] = existing === undefined ? seed : { ...seed, ...existing };
        }
    }
}
