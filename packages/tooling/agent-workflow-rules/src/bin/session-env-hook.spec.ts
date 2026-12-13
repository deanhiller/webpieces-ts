import 'reflect-metadata';
import { describe, it, expect, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { Container } from 'inversify';

import { MachineApi, ProcessBindings } from '@webpieces/tooling-common';
import { CheckoutLayout, MockMachineApi, specTempDirs } from '@webpieces/tooling-testkit';

import { SessionEnvHook } from './session-env-hook';
import {
    SESSION_ENV_BIN,
    SESSION_ENV_COMMAND,
    SESSION_ENV_SURFACE,
    SESSION_START_EVENT,
} from './session-env-registration';
import {
    GUARDS_BIN,
    RULES_BIN,
    CLAUDE_REGISTRATION,
    managedSurfaceDrift,
    readSettings,
    repairRegistrationAt,
    writeSettings,
} from './hook-registration';
import { anchorNeighbourHooks } from './neighbour-hooks';
import { BASH_CWD_ENV_KEY, BASH_CWD_ENV_VALUE } from './managed-env';
import type { ClaudeSettings, HookEntry } from './settings-shape';

/**
 * #1493 — every node process an agent session starts shows as `wp-<repo>` in Activity Monitor.
 *
 * The hook is run the way Claude Code runs it — a SessionStart with `$CLAUDE_ENV_FILE` and
 * `$CLAUDE_PROJECT_DIR` in its environment — through the real DAG, with only the MACHINE edge mocked (a temp
 * HOME, a fake node binary, a independent copy that is recorded rather than made). What is asserted is what LEFT the
 * program: the env-file text Claude Code will run before every Bash command, and the `~/.webpieces/bin` tree.
 */
let home: string;
let machine: MockMachineApi;
let hook: SessionEnvHook;
let envFile: string;

async function program(): Promise<SessionEnvHook> {
    const container = new Container({ autobind: true });
    new ProcessBindings().bind(container);
    (await container.rebind(MachineApi)).toConstantValue(machine);
    return container.get(SessionEnvHook);
}

function repo(name: string): string {
    const dir = path.join(specTempDirs.makeReal('wp-session-env-'), name);
    new CheckoutLayout().primary(dir, 'main');
    return dir;
}

beforeEach(async () => {
    home = specTempDirs.makeReal('wp-session-home-');
    machine = new MockMachineApi(home);
    hook = await program();
    envFile = path.join(specTempDirs.makeReal('wp-session-envfile-'), 'sessionstart-hook-0.sh');
});

describe('the SessionStart hook puts a wp-<repo> node first on PATH for the whole session', () => {
    it('writes a guarded, idempotent PATH line to $CLAUDE_ENV_FILE and makes the link + shim it points at', () => {
        const root = repo('monorepo6');
        hook.run({ CLAUDE_ENV_FILE: envFile, CLAUDE_PROJECT_DIR: root }, '/');
        const bin = path.join(
            home,
            '.webpieces',
            'process-names-v2',
            createHash('sha256').update('mock-runtime-v1').digest('hex'),
            'wp-monorepo6',
            '0',
            'bin',
        );
        expect(
            machine.executableCopies.map((l): string => `${l.existing} -> ${l.linkPath}`),
        ).toEqual([`/opt/mock-node/bin/node -> ${path.join(bin, 'wp-monorepo6')}`]);
        expect(fs.readFileSync(path.join(bin, 'node'), 'utf8')).toContain(
            `exec '${path.join(bin, 'wp-monorepo6')}' "$@"`,
        );
        const text = fs.readFileSync(envFile, 'utf8');
        expect(text).toContain(`if [ -x '${bin}'/node ]; then`);
        expect(text).toContain(`*:'${bin}':*) ;;`);
        expect(text).toContain(`PATH='${bin}':"$PATH"; export PATH`);
        expect(text).toContain('a wp-* build still prepends its own name');
    });

    it('a session in a linked worktree takes the MAIN repo name', () => {
        const root = specTempDirs.makeReal('wp-session-wt-');
        const primary = path.join(root, 'mealco-monorepo');
        const worktree = path.join(primary, '.claude', 'worktrees', 'agent-1');
        new CheckoutLayout().primaryWithWorktree(primary, worktree, 'dean/wt');
        hook.run({ CLAUDE_ENV_FILE: envFile, CLAUDE_PROJECT_DIR: worktree }, '/');
        expect(path.basename(machine.executableCopies[0].linkPath)).toBe('wp-mealco-monorepo');
    });

    it('refreshes the directory mtime every session, so an age-based prune of ~/.webpieces/bin sees it in use', () => {
        const root = repo('monorepo6');
        hook.run({ CLAUDE_ENV_FILE: envFile, CLAUDE_PROJECT_DIR: root }, '/');
        const bin = path.join(
            home,
            '.webpieces',
            'process-names-v2',
            createHash('sha256').update('mock-runtime-v1').digest('hex'),
            'wp-monorepo6',
            '0',
            'bin',
        );
        const old = new Date(Date.now() - 10 * 24 * 3600 * 1000);
        fs.utimesSync(bin, old, old);
        hook.run({ CLAUDE_ENV_FILE: envFile, CLAUDE_PROJECT_DIR: root }, '/');
        expect(fs.statSync(bin).mtimeMs).toBeGreaterThan(old.getTime() + 24 * 3600 * 1000);
    });

    it('runtime upgrades select immutable paths while an already named caller reuses its runtime', () => {
        const root = repo('monorepo6');
        hook.run({ CLAUDE_ENV_FILE: envFile, CLAUDE_PROJECT_DIR: root }, '/');
        const first = machine.executableCopies[0].linkPath;
        machine.nodeAt(first);
        hook.run({ CLAUDE_ENV_FILE: envFile, CLAUDE_PROJECT_DIR: root }, '/');
        expect(machine.executableCopies[1].linkPath).toBe(first);
        machine.runtimeIdentity('mock-runtime-v2').nodeAt('/opt/new-node/bin/node');
        hook.run({ CLAUDE_ENV_FILE: envFile, CLAUDE_PROJECT_DIR: root }, '/');
        const second = machine.executableCopies[2].linkPath;
        expect(second).not.toBe(first);
        expect(fs.existsSync(first)).toBe(true);
        expect(fs.readFileSync(envFile, 'utf8')).toContain(path.dirname(second));
    });

    it('retains a real agent dependency after its hook exits, then reclaims a recycled owner PID', () => {
        machine.sessionOwner(100).startedAt(100, 1_000);
        hook.run({ CLAUDE_ENV_FILE: envFile, CLAUDE_PROJECT_DIR: repo('old') }, '/');
        const first = machine.executableCopies[0].linkPath;
        const entry = path.dirname(path.dirname(first));
        const old = new Date(Date.now() - 6 * 24 * 3600 * 1000);
        fs.utimesSync(entry, old, old);
        machine.kill(4242).setPid(200).sessionOwner(200);
        hook.run({ CLAUDE_ENV_FILE: envFile, CLAUDE_PROJECT_DIR: repo('current') }, '/');
        expect(fs.existsSync(first)).toBe(true);
        // The old session exited, and another live process now has its PID. No shell ancestor pins it.
        machine.startedAt(100, 2_000);
        fs.utimesSync(entry, old, old);
        hook.run({ CLAUDE_ENV_FILE: envFile, CLAUDE_PROJECT_DIR: repo('next') }, '/');
        expect(fs.existsSync(first)).toBe(false);
    });

    it('unknown owner birth retains a live dependency; a crashed owner and inactive path are reclaimable', () => {
        hook.run({ CLAUDE_ENV_FILE: envFile, CLAUDE_PROJECT_DIR: repo('old') }, '/');
        const first = machine.executableCopies[0].linkPath;
        const entry = path.dirname(path.dirname(first));
        const old = new Date(Date.now() - 6 * 24 * 3600 * 1000);
        fs.utimesSync(entry, old, old);
        machine.setPid(200);
        hook.run({ CLAUDE_ENV_FILE: envFile, CLAUDE_PROJECT_DIR: repo('new') }, '/');
        expect(fs.existsSync(first)).toBe(true);
        machine.kill(4242);
        fs.utimesSync(entry, old, old);
        hook.run({ CLAUDE_ENV_FILE: envFile, CLAUDE_PROJECT_DIR: repo('last') }, '/');
        expect(fs.existsSync(first)).toBe(false);
    });

    it('unreadable session ancestry fails open instead of publishing an env-file dependency without an owner', () => {
        machine.sessionOwner(null);
        hook.run({ CLAUDE_ENV_FILE: envFile, CLAUDE_PROJECT_DIR: repo('unknown') }, '/');
        expect(fs.readFileSync(envFile, 'utf8')).toContain(
            'agent session owner could not be established',
        );
        expect(fs.readFileSync(envFile, 'utf8')).not.toContain('PATH=');
        expect(machine.executableCopies).toEqual([]);
    });

    it('fails OPEN: when the link cannot be made the env file gets a comment and NO PATH change', () => {
        machine.failExecutableCopies('EXDEV: cross-device link not permitted');
        hook.run({ CLAUDE_ENV_FILE: envFile, CLAUDE_PROJECT_DIR: repo('monorepo6') }, '/');
        const text = fs.readFileSync(envFile, 'utf8');
        expect(text).toContain('they stay node');
        expect(text).toContain('EXDEV');
        expect(text).not.toContain('PATH=');
        expect(
            text.split('\n').filter((l: string): boolean => l !== '' && !l.startsWith('#')),
        ).toEqual([]);
    });

    it('does nothing at all outside a SessionStart (no $CLAUDE_ENV_FILE)', () => {
        expect(hook.run({ CLAUDE_PROJECT_DIR: repo('monorepo6') }, '/')).toBe('');
        expect(machine.executableCopies).toEqual([]);
    });
});

/** A Claude settings file with the two current guard hooks and the managed env entry — and no session hook. */
function stageWithoutSessionHook(root: string): string {
    const settingsPath = path.join(root, '.claude', 'settings.json');
    const settings: ClaudeSettings = {
        hooks: {
            PreToolUse: [
                {
                    matcher: CLAUDE_REGISTRATION.rulesMatcher,
                    hooks: [
                        { type: 'command', command: CLAUDE_REGISTRATION.shimCommand(RULES_BIN) },
                    ],
                },
                {
                    matcher: CLAUDE_REGISTRATION.guardsMatcher,
                    hooks: [
                        { type: 'command', command: CLAUDE_REGISTRATION.shimCommand(GUARDS_BIN) },
                    ],
                },
            ],
            [SESSION_START_EVENT]: [
                {
                    matcher: 'startup',
                    hooks: [
                        {
                            type: 'command',
                            command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/mine.mjs"',
                        },
                    ],
                },
            ],
        },
        env: { [BASH_CWD_ENV_KEY]: BASH_CWD_ENV_VALUE },
    };
    writeSettings(settingsPath, settings);
    return settingsPath;
}

function sessionCommands(settingsPath: string): string[] {
    const entries: readonly HookEntry[] =
        readSettings(settingsPath).hooks?.[SESSION_START_EVENT] ?? [];
    return entries.flatMap((e: HookEntry): string[] =>
        e.hooks.map((h: { command: string }): string => h.command),
    );
}

describe('the SessionStart registration is a MANAGED surface (drift + wp-upgrade-shim repair)', () => {
    it("a settings file without it is drift, and the repair adds exactly one entry beside the consumer's own", () => {
        const root = specTempDirs.makeReal('wp-session-reg-');
        const settingsPath = stageWithoutSessionHook(root);
        expect(managedSurfaceDrift(root)).toContain(SESSION_ENV_SURFACE);
        const repairs = repairRegistrationAt(root);
        expect(repairs.map((r): boolean => r.sessionEnv)).toEqual([true]);
        expect(sessionCommands(settingsPath)).toEqual([
            'node "$CLAUDE_PROJECT_DIR/.claude/hooks/mine.mjs"',
            SESSION_ENV_COMMAND,
        ]);
        expect(managedSurfaceDrift(root)).not.toContain(SESSION_ENV_SURFACE);
        expect(repairRegistrationAt(root)).toEqual([]);
    });

    it('a superseded spelling of the hook is drift and is REPLACED, never kept beside the current one', () => {
        const root = specTempDirs.makeReal('wp-session-old-');
        const settingsPath = stageWithoutSessionHook(root);
        const settings = readSettings(settingsPath);
        settings.hooks![SESSION_START_EVENT]!.push({
            matcher: '*',
            hooks: [{ type: 'command', command: `node_modules/.bin/${SESSION_ENV_BIN}` }],
        });
        writeSettings(settingsPath, settings);
        expect(managedSurfaceDrift(root)).toContain(SESSION_ENV_SURFACE);
        repairRegistrationAt(root);
        expect(
            sessionCommands(settingsPath).filter((c: string): boolean =>
                c.includes(SESSION_ENV_BIN),
            ),
        ).toEqual([SESSION_ENV_COMMAND]);
    });

    it('a settings file with no webpieces hooks is never given one', () => {
        const root = specTempDirs.makeReal('wp-session-none-');
        const settingsPath = path.join(root, '.claude', 'settings.json');
        writeSettings(settingsPath, { hooks: {} });
        expect(managedSurfaceDrift(root)).not.toContain(SESSION_ENV_SURFACE);
        expect(repairRegistrationAt(root)).toEqual([]);
    });

    it('the reference template carries the registration byte for byte', () => {
        const template = path.join(__dirname, '..', '..', 'templates', 'claude-settings-hook.json');
        expect(sessionCommands(template)).toEqual([SESSION_ENV_COMMAND]);
    });

    it('the neighbour-hook anchoring pass never rewrites the registered command', () => {
        const root = specTempDirs.makeReal('wp-session-anchor-');
        const settings: ClaudeSettings = {
            hooks: {
                [SESSION_START_EVENT]: [
                    { matcher: '*', hooks: [{ type: 'command', command: SESSION_ENV_COMMAND }] },
                ],
            },
        };
        expect(anchorNeighbourHooks('$CLAUDE_PROJECT_DIR', settings, root)).toEqual([]);
    });
});
