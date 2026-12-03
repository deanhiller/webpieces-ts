import { specTempDirs } from '@webpieces/tooling-testkit';
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

import { applyHook, installTargets, GUARDS_HOOK, RULES_HOOK, InstallTarget } from './setup';
import { GUARDS_BIN, RULES_BIN, REGISTRATION_SURFACE, managedSurfaceDrift, readSettings, registrationStale, expectedEntries, repairRegistration, writeSettings, CLAUDE_REGISTRATION } from './hook-registration';
import type { ClaudeSettings, HookEntry } from './settings-shape';
import { BASH_CWD_ENV_KEY, BASH_CWD_ENV_VALUE } from './managed-env';
import { SHIM_MARKER, renderShim, shimPath } from './shim';
import { runUpgradeShim } from './upgrade-shim';


/**
 * THE TWO-HOOK ABSOLUTE REGISTRATION, end to end.
 *
 * This replaces `three-hook-registration.spec.ts`. That form was H1 `guarantee-root.sh` ABSOLUTE plus
 * H2/H3 RELATIVE, on the theory that a relative path lets each git tree run its own release. MEASURED:
 * it never did — a linked worktree has no `node_modules`, so the shim's upward walk always executed the
 * MAIN tree's binary. The relative pair only bought a hazard (a hook that cannot resolve exits 127, a
 * NON-BLOCKING error, i.e. a silent unguarded allow), and L-1 existed solely to police it by denying
 * every `cd` into a subdirectory.
 *
 * Both hooks are ABSOLUTE now, so resolution is structural and L-1 is deleted. What this suite must
 * pin: the expected registration is two ABSOLUTE entries, a superseded RELATIVE registration is reported
 * stale and rewritten (by the in-process repair and by `wp-upgrade-shim`), and a fresh install and the
 * reference template both carry the absolute form.
 */

function mktmp(): string {
    return specTempDirs.make('wp-2hook-');
}

function targetsIn(root: string): InstallTarget[] {
    return installTargets(root, path.join(root, 'fake-home'));
}

function commandsIn(settingsPath: string): string[] {
    const entries: readonly HookEntry[] = readSettings(settingsPath).hooks?.PreToolUse ?? [];
    return entries.flatMap((e: HookEntry): string[] => e.hooks.map((h: { command: string }): string => h.command));
}

/** A settings.json with the two managed hooks registered RELATIVE — the superseded spelling. */
function stageRelativeForm(root: string): string {
    const settingsPath = path.join(root, '.claude', 'settings.json');
    const settings: ClaudeSettings = {
        hooks: {
            PreToolUse: [
                { matcher: 'Write|Edit|MultiEdit', hooks: [{ type: 'command', command: `sh "${SHIM_MARKER}" ${RULES_BIN}` }] },
                { matcher: 'Write|Edit|MultiEdit|Bash|Read', hooks: [{ type: 'command', command: `sh "${SHIM_MARKER}" ${GUARDS_BIN}` }] },
            ],
        },
        env: { [BASH_CWD_ENV_KEY]: BASH_CWD_ENV_VALUE },
    };
    writeSettings(settingsPath, settings);
    return settingsPath;
}

describe('the expected registration is TWO absolute entries', () => {
    it('both commands are absolute via $CLAUDE_PROJECT_DIR', () => {
        const entries = expectedEntries(CLAUDE_REGISTRATION, [GUARDS_BIN, RULES_BIN]);
        expect(entries).toHaveLength(2);
        for (const entry of entries) {
            expect(entry.command).toContain('$CLAUDE_PROJECT_DIR');
            expect(entry.command).toContain(SHIM_MARKER);
        }
    });

    /**
     * THE REGRESSION THIS EXISTS FOR. A relative spelling silently reverts the repo to "each tree runs
     * its own script", which is the model this release removed — and it does so without any drift being
     * reported, because a relative command is still a managed command.
     */
    it('the shim command is never emitted RELATIVE again', () => {
        expect(CLAUDE_REGISTRATION.shimCommand(GUARDS_BIN)).toBe(`sh "$CLAUDE_PROJECT_DIR/${SHIM_MARKER}" ${GUARDS_BIN}`);
        expect(CLAUDE_REGISTRATION.shimCommand(GUARDS_BIN).startsWith(`sh "${SHIM_MARKER}"`)).toBe(false);
    });
});

describe('migrating a settings.json that registers the hooks RELATIVE', () => {
    it('registrationStale() reports it, so fault S fires and the cure runs', () => {
        const root = mktmp();
        const settingsPath = stageRelativeForm(root);
        expect(registrationStale(CLAUDE_REGISTRATION, readSettings(settingsPath))).toBe(true);
        expect(managedSurfaceDrift(root)).toContain(REGISTRATION_SURFACE);
    });

    it('repairRegistration() rewrites both entries to the absolute form', () => {
        const root = mktmp();
        const settingsPath = stageRelativeForm(root);
        const settings = readSettings(settingsPath);
        expect(repairRegistration(CLAUDE_REGISTRATION, settings)).toBe(true);
        writeSettings(settingsPath, settings);

        expect(commandsIn(settingsPath).sort()).toEqual([CLAUDE_REGISTRATION.shimCommand(GUARDS_BIN), CLAUDE_REGISTRATION.shimCommand(RULES_BIN)].sort());
    });
});

describe('wp-upgrade-shim completes the migration', () => {
    it('rewrites the registration and leaves no drift', () => {
        const root = mktmp();
        const settingsPath = stageRelativeForm(root);
        fs.mkdirSync(path.dirname(shimPath(root)), { recursive: true });
        fs.writeFileSync(shimPath(root), renderShim(), { mode: 0o755 });

        expect(runUpgradeShim(root)).toBe(0);

        expect(commandsIn(settingsPath).sort()).toEqual([CLAUDE_REGISTRATION.shimCommand(GUARDS_BIN), CLAUDE_REGISTRATION.shimCommand(RULES_BIN)].sort());
        expect(managedSurfaceDrift(root)).toEqual([]);
    });
});

describe('a fresh install writes the two-hook absolute form', () => {
    it('installs both hooks absolute', () => {
        const root = mktmp();
        const targets = targetsIn(root);
        applyHook(GUARDS_HOOK, targets[0], targets, root);
        applyHook(RULES_HOOK, targets[0], targets, root);

        const commands = commandsIn(targets[0].settingsPath);
        expect(commands).toHaveLength(2);
        expect(commands.every((c: string): boolean => c.includes('$CLAUDE_PROJECT_DIR'))).toBe(true);
    });
});

/**
 * THE REFERENCE FILE — `templates/claude-settings-hook.json`, the thing a consumer copies.
 *
 * Nothing tested it, and it regressed twice in one branch: it lost the managed `env` entry (so a
 * consumer copying it would be reported STALE by the guard the same package ships) and it named
 * `wp-setup-ai-hooks`, a bin that has not existed since it was renamed. That dead name already has its
 * own spec at l0-matrix.spec.ts because a deny once prescribed it and was uninstallable — an install
 * reference is a worse place to reintroduce it than a deny.
 *
 * So it is pinned against the RENDERERS rather than proofread: a template that cannot drift from
 * expectedEntries() cannot teach a removed spelling.
 */
describe('templates/claude-settings-hook.json is the shape this release installs', () => {
    const template = (): ClaudeSettings => JSON.parse(fs.readFileSync(
        path.join(__dirname, '..', '..', 'templates', 'claude-settings-hook.json'), 'utf8',
    )) as ClaudeSettings;

    it('registers exactly what expectedEntries() wants, absolute', () => {
        const entries: readonly HookEntry[] = template().hooks?.PreToolUse ?? [];
        const commands = entries.flatMap((e: HookEntry): string[] => e.hooks.map((h: { command: string }): string => h.command));
        expect(commands.sort()).toEqual([CLAUDE_REGISTRATION.shimCommand(GUARDS_BIN), CLAUDE_REGISTRATION.shimCommand(RULES_BIN)].sort());
    });

    it('carries the managed env entry — without it a consumer copying this file is instantly stale', () => {
        expect(template().env?.[BASH_CWD_ENV_KEY]).toBe(BASH_CWD_ENV_VALUE);
    });

    it('names the installer that exists, never the bin renamed away from', () => {
        const raw = fs.readFileSync(path.join(__dirname, '..', '..', 'templates', 'claude-settings-hook.json'), 'utf8');
        expect(raw).toContain('wp-install-ai-hooks');
        expect(raw).not.toContain('wp-setup-ai-hooks');
    });
});
