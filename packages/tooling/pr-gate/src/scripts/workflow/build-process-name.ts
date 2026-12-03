import * as fs from 'fs';
import * as path from 'path';
import { injectable, bindingScopeValues } from 'inversify';

import { MAX_PROCESS_NAME, NodeProcessName } from '@webpieces/rules-config';
import { TimerApi } from '@webpieces/tooling-common';
import { toError } from '@webpieces/tooling-common/to-error';

import { WorkTicket } from './work-ticket';

/**
 * A `~/.webpieces/bin/<name>/` directory nothing has used for this long is removed (#1491, Dean: 4 days,
 * hardcoded). After an nvm upgrade every old hard link pins the OLD node binary's inode (~100 MB) alive.
 */
export const BIN_DIR_MAX_AGE_MS = 4 * 24 * 60 * 60 * 1000;

/** The environment a build runs with, and the one line to say when its processes could not be named. Data-only. */
export class BuildEnvironment {
    constructor(
        readonly env: NodeJS.ProcessEnv,
        /** '' when the build's node processes will show as `wp-<…>`, else why they will show as `node`. */
        readonly notice: string,
    ) {}
}

/**
 * Names a build's node processes `wp-<tracker>-<number>` in Activity Monitor (#1491) — `wp-<repo>` (#1483)
 * for a build passed `none` — so with four builds and a dozen agents running a human can see WHICH piece of
 * work is eating the CPU, and stop that build tree.
 *
 * The hard link + `node` shim mechanics (and why a hard link, not `process.title` or a symlink) live in
 * `NodeProcessName` in @webpieces/rules-config, shared with the agent SESSION hook (#1493) that puts the
 * same kind of directory first on PATH for every command an agent runs. A build inside such a session
 * prepends ITS OWN directory in front of the session's, so the build's name always wins.
 *
 * `<tracker>-<number>` is the ticket the caller passed (both parts already lowercase `[a-z0-9-]`); the repo
 * is dropped from it so it always fits the 32 characters macOS shows (decided on #1491).
 *
 * Every call also TOUCHES the directory in use and removes sibling directories untouched for
 * `BIN_DIR_MAX_AGE_MS`, so one directory per ticket does not grow without bound. Safe while a build runs:
 * unlinking a hard link does not stop a process executing it, and a removed PATH dir only makes a NEW
 * lookup fall through to the real `node`.
 *
 * IT MAY NEVER FAIL A BUILD. On any failure the build runs with its environment untouched, as plain `node`,
 * and the caller prints `notice`.
 */
@injectable(bindingScopeValues.Singleton)
export class BuildProcessName {
    constructor(
        private readonly nodeName: NodeProcessName,
        private readonly timer: TimerApi,
    ) {}

    /** `wp-<tracker>-<number>` cut to `MAX_PROCESS_NAME`, or for `none` `wp-<repo>` (see NodeProcessName.repoName). */
    nameFor(repoRoot: string, ticket: WorkTicket): string {
        if (!ticket.isNone()) return `wp-${ticket.label}`.slice(0, MAX_PROCESS_NAME).replace(/-+$/, '');
        return this.nodeName.repoName(repoRoot);
    }

    /** The environment to run `repoRoot`'s build with: `base` with the shim directory first on PATH. */
    environmentFor(repoRoot: string, ticket: WorkTicket, base: NodeJS.ProcessEnv): BuildEnvironment {
        // `sh` shims and hard-linked executables are a POSIX answer; Windows names processes differently.
        if (process.platform === 'win32') return new BuildEnvironment(base, '');
        const named = this.nodeName.ensure(this.nameFor(repoRoot, ticket));
        // AFTER the link and shim are written: writing into the directory moves its mtime to the real clock.
        this.touchAndPrune(path.dirname(named.dir), named.dir);
        if (named.failure !== '') {
            return new BuildEnvironment(base, `Build processes will show as \`node\`, not \`${named.name}\`: ${named.failure}.`);
        }
        return new BuildEnvironment(this.nodeName.prependToPath(named.dir, base), '');
    }

    /**
     * Mark `inUse` as used NOW, then remove every sibling directory under `binRoot` untouched for
     * `BIN_DIR_MAX_AGE_MS`. Best-effort, like the linking: a failure here may never fail a build, so each
     * step is skipped quietly — the worst case is a stale directory that the next build removes.
     */
    private touchAndPrune(binRoot: string, inUse: string): void {
        const now = this.timer.now();
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            if (fs.existsSync(inUse)) fs.utimesSync(inUse, new Date(now), new Date(now));
            for (const entry of fs.readdirSync(binRoot, { withFileTypes: true })) {
                const dir = path.join(binRoot, entry.name);
                if (!entry.isDirectory() || dir === inUse) continue;
                if (now - fs.statSync(dir).mtimeMs > BIN_DIR_MAX_AGE_MS) fs.rmSync(dir, { recursive: true, force: true });
            }
            // webpieces-disable catch-must-propagate -- pruning old process-name dirs may never fail a build
        } catch (err: unknown) {
            const error = toError(err);
            void error;
        }
    }
}
