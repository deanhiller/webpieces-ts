import { describe, it, expect, vi } from 'vitest';

// The decision log writes to disk; silence it so these tests never touch the fs.
type DecisionLogModule = typeof import('../decision-log');
vi.mock('../decision-log', async (importActual: () => Promise<DecisionLogModule>) => {
    const actual = await importActual();
    return {
        ...actual,
        logGuardDecision: (): void => undefined,
    };
});

import { BashContext, Rule } from '@webpieces/hook-runtime';
import { buildCommandsConfig } from '@webpieces/rules-config';
import { loadKeylessBashRules } from '../load-rules';
import { UnqueuedBuildGuardRule, UNQUEUED_BUILD_GUARD } from './unqueued-build-guard';
import { WholeRepoBuildGuardRule } from './whole-repo-build-guard';

/**
 * #1577: a project build run straight from Bash is invisible to the machine-wide build daemon. Measured: ~20 GB
 * of `nx run <app>:ci` trees the daemon never admitted, and it pre-empted its OWN build instead. This guard
 * refuses those shapes and hands back the same command wrapped in `pnpm wp-build <tracker> <number> -- …`.
 */
function ctx(command: string): BashContext {
    return new BashContext(command, '/repo');
}

function refusal(command: string): string | null {
    const violations = new UnqueuedBuildGuardRule().check(ctx(command));
    return violations.length === 0 ? null : violations[0].message ?? '';
}

function blocked(command: string): boolean {
    return refusal(command) !== null;
}

describe('unqueued-build-guard refuses a project build that bypasses the build daemon', () => {
    it('refuses nx run of a build target, under any runner', () => {
        expect(blocked('pnpm nx run lang-angular:ci')).toBe(true);
        expect(blocked('nx run core-util:test')).toBe(true);
        expect(blocked('pnpm exec nx run core-util:lint')).toBe(true);
        expect(blocked('npx nx run core-util:build:production')).toBe(true);
    });

    it('refuses nx <target> <project>', () => {
        expect(blocked('pnpm nx test core-util')).toBe(true);
        expect(blocked('nx ci lang-angular')).toBe(true);
    });

    it('refuses a narrowed nx run-many, and nx affected WITH a base', () => {
        expect(blocked('pnpm nx run-many -t test -p core-util core-context')).toBe(true);
        expect(blocked('pnpm nx run-many --target=ci --projects=core-util')).toBe(true);
        expect(blocked('pnpm nx affected -t ci --base=abc123')).toBe(true);
    });

    it('refuses vitest of a directory, several paths, or a whole project', () => {
        expect(blocked('pnpm exec vitest run packages/core/core-util')).toBe(true);
        expect(blocked('pnpm exec vitest run a.spec.ts b.spec.ts')).toBe(true);
        expect(blocked('pnpm exec vitest run --project core-util')).toBe(true);
    });

    it('refuses the project build hidden mid-chain', () => {
        expect(blocked('git status && pnpm nx run core-util:ci')).toBe(true);
    });
});

describe('unqueued-build-guard leaves alone what may run bare', () => {
    it('allows ONE spec file — the inner loop', () => {
        expect(blocked('pnpm exec vitest run packages/tooling/x/src/foo.spec.ts')).toBe(false);
        expect(blocked('pnpm exec vitest run src/foo.test.tsx -t "a name"')).toBe(false);
    });

    // The guard's own cure must never trip it: an agent that obeys is not refused for obeying.
    it('allows every wp-build, including the scoped form its refusal prints', () => {
        expect(blocked('pnpm wp-build gh 1577')).toBe(false);
        expect(blocked('pnpm wp-build gh 1577 -- nx run lang-angular:ci')).toBe(false);
        expect(blocked('pnpm wp-build none -- vitest run packages/core')).toBe(false);
        expect(blocked('pnpm wp-build gh 1577 -- nx affected -t test')).toBe(false);
    });

    it('allows regeneration targets and non-build nx verbs', () => {
        expect(blocked('pnpm nx run architecture:generate')).toBe(false);
        expect(blocked('pnpm nx run-many --target=di-graph-generate')).toBe(false);
        expect(blocked('pnpm nx graph')).toBe(false);
        expect(blocked('pnpm nx show projects')).toBe(false);
    });

    // One segment, one refusal: the whole-repo shapes stay whole-repo-build-guard's.
    it('does not double-refuse a whole-repo build', () => {
        expect(blocked('pnpm nx run-many -t ci')).toBe(false);
        expect(blocked('pnpm exec vitest run')).toBe(false);
        expect(blocked('pnpm nx affected -t test')).toBe(false);
        expect(new WholeRepoBuildGuardRule('pnpm wp-ci').check(ctx('pnpm nx affected -t test')).length).toBe(1);
    });

    it('does not block a commit message that merely mentions the refused commands', () => {
        expect(blocked("git commit -m 'stop running pnpm nx run lang-angular:ci bare'")).toBe(false);
    });
});

describe('unqueued-build-guard hands back the agent\'s own command, wrapped', () => {
    it('names pnpm wp-build -- with the command runner-stripped, exactly as wp-build accepts it', () => {
        const message = refusal('pnpm exec nx run lang-angular:ci --skip-nx-cache') ?? '';
        expect(message).toContain('pnpm wp-build <tracker> <number> -- nx run lang-angular:ci --skip-nx-cache');
        expect(message).toContain('FullLog');
        expect(message).toContain('vitest run <path/to/one.spec.ts>');
    });

    it('puts the same command in the fix hint', () => {
        const rule = new UnqueuedBuildGuardRule();
        rule.check(ctx('pnpm nx test core-util'));
        expect(rule.fixHint.mainMessage).toContain('pnpm wp-build <tracker> <number> -- nx test core-util');
    });

    it('never teaches the bare nx run <project>:ci it refuses', () => {
        const message = refusal('pnpm nx run core-util:ci') ?? '';
        expect(message).not.toMatch(/^\s*pnpm nx run/m);
    });

    it('stays short — a guard message is read mid-task, not studied', () => {
        expect((refusal('pnpm nx run core-util:ci') ?? '').split('\n').length).toBeLessThanOrEqual(8);
    });
});

describe('unqueued-build-guard ships inside the existing hook, keyless', () => {
    it('is one of the keyless Bash rules, so no new hook registration and no config key exist for it', () => {
        const startWork = buildCommandsConfig({ 'start-work': { maxDesignRounds: 0 } }).startWork;
        const names = loadKeylessBashRules('pnpm wp-ci', startWork).map((r: Rule): string => r.name);
        expect(names).toContain(UNQUEUED_BUILD_GUARD);
    });
});
