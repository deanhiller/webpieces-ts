import { policyFixture, specTempDirs, checkoutLayout } from '@webpieces/tooling-testkit';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

import fixtureConfig from '../adapters/__goldens__/fixture-webpieces.config.json';
import { run } from './runner';
import { AiType, BlockedResult, NormalizedEdit, NormalizedToolInput } from '@webpieces/hook-runtime';

/**
 * Match-rule owner allowlists for a Codex edit into a registered worktree (issue #1451).
 *
 * Feature-level: the real `run()` the rules hook calls, a real webpieces.config.json, and checkouts
 * laid out on disk exactly as git lays them out (CheckoutLayout) — no git process is started.
 *
 *   <tmp>/coordinator                              the coordinator's primary clone (config lives here)
 *   <tmp>/coordinator/.claude/worktrees/agent-x    a REGISTERED nested worktree (Claude's convention)
 *   <tmp>/outside-worker                           a REGISTERED worktree OUTSIDE the coordinator root
 *   <tmp>/lookalike                                a plain directory with the same layout, no `.git`
 *   <tmp>/forged                                   a `.git` pointer at outside-worker's record, whose
 *                                                  back-pointer names somebody else
 *
 * The one owner allowlist under test is `services/server/helper-fsdb-svr/**`, guarding raw `fetch(`.
 */
const OWNER = path.join('services', 'server', 'helper-fsdb-svr', 'src', 'HelperStore.ts');
const API = path.join('services', 'server', 'helper-svr', 'src', 'HelperController.ts');
const BROWSER = path.join('apps', 'web', 'src', 'helper.component.ts');

let tmp = '';
let coordinator = '';
let nested = '';
let outside = '';
let lookalike = '';
let forged = '';

function matchRuleConfig(): Record<string, unknown> {
    // webpieces-disable no-any-unknown -- the fixture is the complete validated config; the test only narrows it
    const config = JSON.parse(JSON.stringify(fixtureConfig)) as Record<string, any>;
    config.hookGuards['branch-creation-guard'].autoReapMergedBranches = false;
    for (const name of Object.keys(config.hookGuards)) config.hookGuards[name].mode = 'OFF';
    for (const name of Object.keys(config.rules)) config.rules[name].mode = 'OFF';
    const noFetch = config['match-rules'].find((r: { name: string }) => r.name === 'no-fetch');
    noFetch.allowedPaths = ['services/server/helper-fsdb-svr/**'];
    config['match-rules'] = [noFetch];
    return config;
}

function write(checkoutRoot: string, rel: string): string {
    const file = path.join(checkoutRoot, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    return file;
}

function verdict(aiType: AiType, file: string): BlockedResult | null {
    const input = new NormalizedToolInput(file, [new NormalizedEdit('', 'export const r = fetch(url);\n', false)]);
    return run('Write', input, coordinator, 'rules', aiType);
}

function denied(aiType: AiType, file: string): string {
    const result = verdict(aiType, file);
    expect(result).toBeInstanceOf(BlockedResult);
    return result!.report;
}

beforeAll(() => {
    tmp = specTempDirs.makeReal('wp-owner-path-');
    coordinator = path.join(tmp, 'coordinator');
    nested = path.join(coordinator, '.claude', 'worktrees', 'agent-x');
    outside = path.join(tmp, 'outside-worker');
    lookalike = path.join(tmp, 'lookalike');
    forged = path.join(tmp, 'forged');
    checkoutLayout.primaryWithWorktree(coordinator, nested, 'dean/agent-x');
    checkoutLayout.linkedWorktree(coordinator, outside, 'dean/outside-worker');
    fs.mkdirSync(lookalike, { recursive: true });
    fs.mkdirSync(forged, { recursive: true });
    fs.writeFileSync(path.join(forged, '.git'), `gitdir: ${path.join(coordinator, '.git', 'worktrees', 'outside-worker')}\n`);
    policyFixture.writeOwnerConfig(coordinator, matchRuleConfig());
});

afterAll(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
});

describe('Codex: owner allowlists judged against the file\'s own registered worktree root', () => {
    it('gives the canonical path and the outside-root registered worktree path the SAME owner decision (allowed)', () => {
        expect(verdict('codex', write(coordinator, OWNER))).toBeNull();
        expect(verdict('codex', write(outside, OWNER))).toBeNull();
    });

    it('gives a registered NESTED worktree the same owner decision too', () => {
        expect(verdict('codex', write(nested, OWNER))).toBeNull();
    });

    it('keeps non-owner API and browser paths DENIED in both checkouts', () => {
        for (const rel of [API, BROWSER]) {
            denied('codex', write(coordinator, rel));
            denied('codex', write(outside, rel));
        }
    });

    it('names the worktree-relative path the allowlist was judged against in the diagnostic', () => {
        const report = denied('codex', write(outside, API));
        expect(report).toContain(`allowedPaths judged against ${API}, relative to its registered worktree root`);
    });

    it('grants NOTHING to an unregistered lookalike directory or a forged `.git` pointer', () => {
        const lookalikeReport = denied('codex', write(lookalike, OWNER));
        expect(lookalikeReport).toContain(path.relative(coordinator, path.join(lookalike, OWNER)));
        expect(lookalikeReport).not.toContain('judged against');
        const forgedReport = denied('codex', write(forged, OWNER));
        expect(forgedReport).toContain(path.relative(coordinator, path.join(forged, OWNER)));
        expect(forgedReport).not.toContain('judged against');
    });
});

describe('Claude Code: unchanged — the coordinator-relative path, exactly as before #1451', () => {
    it('allows the canonical owner path and denies the canonical non-owner path, as it always has', () => {
        expect(verdict('claude-code', write(coordinator, OWNER))).toBeNull();
        const report = denied('claude-code', write(coordinator, API));
        expect(report).toContain(API);
        expect(report).not.toContain('judged against');
    });

    it('judges a .claude/worktrees/<name> path relative to the COORDINATOR, so the owner glob still misses', () => {
        const file = write(nested, OWNER);
        const report = denied('claude-code', file);
        expect(report).toContain(path.join('.claude', 'worktrees', 'agent-x', OWNER));
        expect(report).not.toContain('judged against');
    });

    it('judges an outside-root registered worktree path relative to the COORDINATOR too', () => {
        const file = write(outside, OWNER);
        const report = denied('claude-code', file);
        expect(report).toContain(path.relative(coordinator, file));
        expect(report).not.toContain('judged against');
    });
});
