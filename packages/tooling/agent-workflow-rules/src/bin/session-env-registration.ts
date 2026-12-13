import type { ClaudeSettings, HookCommand, HookEntry } from './settings-shape';

/**
 * THE SESSION-WIDE PROCESS NAME HOOK (#1493) — the Claude Code `SessionStart` registration webpieces
 * manages beside its two PreToolUse guard hooks, and the ONE place its spelling is defined.
 *
 * ─── What it is for ───────────────────────────────────────────────────────────────────────────────────
 * #1483 names a `wp-*` BUILD's node processes `wp-<repo>` by putting `~/.webpieces/process-names-v2/<runtime>/<name>/<generation>/bin`
 * (an independent Node copy named `wp-<repo>` plus a `node` shim) first on the build's PATH. Everything an agent starts
 * DIRECTLY — `pnpm exec vitest`, `pnpm install`, a `pnpm nx serve` dev server holding 3 GB for a day —
 * still showed as `node`. This hook puts the same directory first on PATH for EVERY Bash command of the
 * session, so all of them show as `wp-<repo>` in Activity Monitor. A `wp-*` build inside the session still
 * prepends its OWN directory in front, so the build's more specific name wins.
 *
 * ─── The mechanism, and the documentation it rests on ─────────────────────────────────────────────────
 * - settings.json `env` can NOT do this: "Claude Code copies these values into its environment as written.
 *   No shell processes them" (code.claude.com/docs/en/env-vars), so `"PATH": "<dir>:$PATH"` would set PATH
 *   to that literal string and clobber it.
 * - A `SessionStart` hook receives `$CLAUDE_ENV_FILE`, and "Each Bash command runs the file's contents as
 *   shell code before the command itself, so a line there can use anything Bash evaluates, such as the
 *   `$PATH` reference" (code.claude.com/docs/en/hooks, "Persist environment variables"). The file lives in
 *   the session's own `session-env/<session id>/` directory, which every subagent of the session shares.
 * - "If a SessionStart … hook exits with code 2, the session or subagent proceeds", and any other failure
 *   is non-blocking — so the hook can never block a session. It is also written to exit 0 always.
 *
 * ─── Why `sh -c` with an upward walk, and not ai-hook.sh ──────────────────────────────────────────────
 * ai-hook.sh is the FAIL-CLOSED PreToolUse entry point: on a missing or broken bin it emits a deny JSON
 * shaped for a tool call. A session-start hook must do the OPPOSITE — fail OPEN, silently — so it gets its
 * own inline command. The walk up from `$CLAUDE_PROJECT_DIR` finds `node_modules/.bin` exactly the way
 * ai-hook.sh's RESOLVE_BIN does (a nested worktree has none of its own), and when nothing is found the
 * session simply keeps plain `node`. Its stdout is discarded because SessionStart stdout is added to the
 * model's context.
 *
 * Codex: `.codex/hooks.json` has a SessionStart event, but no documented equivalent of `$CLAUDE_ENV_FILE`
 * lets a hook change the environment of later shell commands — so there is no Codex registration. A Codex
 * session's processes still show as `node`; a `wp-*` build it runs is still named by the build itself.
 */
export const SESSION_ENV_BIN = 'wp-session-env-hook';

/** SessionStart fires on startup, resume, clear, compact and fork; every one of them gets a fresh env file. */
export const SESSION_ENV_MATCHER = '*';

/**
 * The registered command. Byte-exact: the drift check compares it, so every quote here matters. It carries
 * no `"` so it reads cleanly in settings.json, and every path inside it is `$`-anchored, which is what
 * keeps the neighbour-hook anchoring pass (neighbour-hooks.ts) from ever treating it as a relative path.
 */
export const SESSION_ENV_COMMAND =
    `sh -c 'd=$CLAUDE_PROJECT_DIR; while [ ! -x "$d/node_modules/.bin/${SESSION_ENV_BIN}" ]; do ` +
    `u=$(dirname -- "$d"); [ "$u" != "$d" ] || exit 0; d=$u; done; ` +
    `"$d/node_modules/.bin/${SESSION_ENV_BIN}" >/dev/null 2>&1; exit 0'`;

export const SESSION_START_EVENT = 'SessionStart';

/** What `managedSurfaceDrift()` calls this surface when it has moved. */
export const SESSION_ENV_SURFACE = `.claude/settings.json hooks.${SESSION_START_EVENT} ${SESSION_ENV_BIN}`;

/**
 * Pure predicates and repairs over ONE settings object. Data in, data out — the caller (hook-registration.ts)
 * owns the "does this file register webpieces hooks at all" gate, exactly as it does for the `env` entry.
 */
export class SessionEnvRegistration {
    /** True unless the settings carry exactly one session-env entry, spelled exactly as this release spells it. */
    stale(settings: ClaudeSettings): boolean {
        const found = this.entries(settings);
        return (
            found.length !== 1 ||
            found[0].matcher !== SESSION_ENV_MATCHER ||
            found[0].command !== SESSION_ENV_COMMAND
        );
    }

    /**
     * Bring the SessionStart registration to this release's spelling IN PLACE — remove every entry that runs
     * the session-env bin, then add the one current entry. Returns true when anything changed.
     */
    apply(settings: ClaudeSettings): boolean {
        if (!this.stale(settings)) return false;
        const hooks = settings.hooks ?? {};
        const kept: HookEntry[] = [];
        for (const entry of hooks[SESSION_START_EVENT] ?? []) {
            const rest = entry.hooks.filter((h: HookCommand): boolean => !this.ours(h));
            if (rest.length > 0) kept.push({ ...entry, hooks: rest });
        }
        kept.push({
            matcher: SESSION_ENV_MATCHER,
            hooks: [{ type: 'command', command: SESSION_ENV_COMMAND }],
        });
        hooks[SESSION_START_EVENT] = kept;
        settings.hooks = hooks;
        return true;
    }

    private entries(settings: ClaudeSettings): readonly SessionEntry[] {
        const found: SessionEntry[] = [];
        const list = settings.hooks?.[SESSION_START_EVENT];
        if (!Array.isArray(list)) return found;
        for (const entry of list) {
            if (!Array.isArray(entry.hooks)) continue;
            for (const hook of entry.hooks) {
                if (this.ours(hook)) found.push(new SessionEntry(entry.matcher, hook.command));
            }
        }
        return found;
    }

    private ours(hook: HookCommand): boolean {
        return typeof hook.command === 'string' && hook.command.includes(SESSION_ENV_BIN);
    }
}

/** One SessionStart command that runs the session-env bin. Data-only. */
class SessionEntry {
    constructor(
        readonly matcher: string,
        readonly command: string,
    ) {}
}
