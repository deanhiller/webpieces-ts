import * as fs from 'fs';
import * as path from 'path';
import { injectable, bindingScopeValues } from 'inversify';

import { AtomicFile, DotWebpieces, MachineApi } from '@webpieces/tooling-common';
import { toError } from '@webpieces/tooling-common/to-error';
import { HOME_CONFIG_DIR } from './home-config';

/** `~/.webpieces/bin/<leaf>/` — one directory per process name, holding its `wp-<leaf>` hard link and `node` shim. */
export const NODE_NAME_BIN_DIR = 'bin';
/** macOS `proc_name()` holds at most this many characters (2 × MAXCOMLEN); a longer name is cut there anyway. */
export const MAX_PROCESS_NAME = 32;

/** Where a named node lives, and why it could not be made. Data-only. */
export class NamedNodeDir {
    constructor(
        /** The process name, e.g. `wp-monorepo6`. */
        readonly name: string,
        /** `~/.webpieces/bin/<name without wp->` — the directory to put FIRST on PATH. */
        readonly dir: string,
        /** '' when `dir` holds a working `wp-<…>` link and `node` shim, else why it does not. */
        readonly failure: string,
    ) {}
}

/**
 * Makes a `node` that Activity Monitor names something other than `node` (#1483), for whoever needs one:
 * a `wp-*` build (pr-gate's BuildProcessName) and an agent's whole Claude Code session
 * (agent-workflow-rules' `wp-session-env-hook`, #1493). ONE implementation, because the two must agree on
 * the directory layout — a build inside a session prepends its own directory IN FRONT of the session's,
 * and both are pruned by the same rule.
 *
 * ─── WHY A HARD LINK, AND NOT `process.title` OR A SYMLINK ───────────────────────────────────────────────
 * Measured on macOS (Darwin 25.3, node 22): Activity Monitor shows `proc_name()`, which the kernel takes from
 * the basename of the file EXECUTED. `process.title` changes only `ps`'s argv, and a symlink is resolved
 * before exec, so both still read `node`. A hard link IS the file under another name: exec it and the
 * process is `wp-<name>` — and every child started with `process.execPath` inherits that name.
 *
 * So `ensure()` makes `~/.webpieces/bin/<leaf>/wp-<leaf>` (a hard link of the node running this command) and
 * a `node` shim beside it that `exec`s the link with `"$@"`. Put that directory FIRST on PATH and every
 * `#!/usr/bin/env node` (pnpm, nx, vitest) finds the shim.
 *
 * IT MAY NEVER FAIL ITS CALLER. A hard link needs one volume (EXDEV otherwise) and a writable HOME; on any
 * failure the caller keeps plain `node` and gets `failure` to say so.
 */
@injectable(bindingScopeValues.Singleton)
export class NodeProcessName {
    constructor(
        private readonly machine: MachineApi,
        private readonly dotDir: DotWebpieces,
        private readonly atomic: AtomicFile,
    ) {}

    /**
     * `wp-<basename of the MAIN repo root>`, sanitized to `[A-Za-z0-9._-]` and cut to `MAX_PROCESS_NAME`.
     * Every linked worktree of one repo shares one name — the point is telling REPOS apart (#1483).
     */
    repoName(repoRoot: string): string {
        const repo = path.basename(this.dotDir.primaryRoot(repoRoot)).replace(/[^A-Za-z0-9._-]/g, '-');
        return `wp-${repo === '' ? 'repo' : repo}`.slice(0, MAX_PROCESS_NAME);
    }

    /**
     * Make (or confirm) `~/.webpieces/bin/<leaf>/` for process name `name` (`wp-<leaf>`), and mark the
     * directory as IN USE now — its mtime is refreshed on every call, so an age-based prune of
     * `~/.webpieces/bin` sees a directory a live session or build just asked for as fresh.
     */
    ensure(name: string): NamedNodeDir {
        const dir = path.join(this.machine.homeDir(), HOME_CONFIG_DIR, NODE_NAME_BIN_DIR, name.slice('wp-'.length));
        // `sh` shims and hard-linked executables are a POSIX answer; Windows names processes differently.
        if (process.platform === 'win32') return new NamedNodeDir(name, dir, 'process naming is POSIX-only');
        const link = path.join(dir, name);
        const failure = this.machine.ensureHardLink(this.machine.nodeExecPath(), link);
        const why = failure !== '' ? failure : this.writeShim(dir, link);
        return new NamedNodeDir(name, dir, why === '' ? '' : `could not link ${link} (${why})`);
    }

    /** `base` with `dir` first on its PATH (whatever case the platform spells the key in). */
    prependToPath(dir: string, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
        const pathKey = Object.keys(base).find((key: string): boolean => key.toUpperCase() === 'PATH') ?? 'PATH';
        const current = base[pathKey] ?? '';
        return { ...base, [pathKey]: current === '' ? dir : `${dir}${path.delimiter}${current}` };
    }

    // `<dir>/node`: exec the hard link with every argument. Rewritten only when its text changed.
    private writeShim(dir: string, link: string): string {
        const shim = path.join(dir, 'node');
        const text = `#!/bin/sh\n# webpieces (#1483): run node as ${path.basename(link)} so Activity Monitor names this repo.\n` +
            `exec '${link.replace(/'/g, `'\\''`)}' "$@"\n`;
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            const current = fs.existsSync(shim) ? fs.readFileSync(shim, 'utf8') : '';
            // Atomic, because another build or session of this repo may be exec'ing the shim at this very moment.
            if (current !== text) this.atomic.writeAtomic(shim, text);
            if ((fs.statSync(shim).mode & 0o111) === 0) fs.chmodSync(shim, 0o755);
            const now = new Date();
            fs.utimesSync(dir, now, now);
            return '';
            // webpieces-disable catch-must-propagate -- naming a process may never fail its caller; the reason is returned and printed
        } catch (err: unknown) {
            const error = toError(err);
            return error.message;
        }
    }
}
