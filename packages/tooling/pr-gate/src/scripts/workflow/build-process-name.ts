import * as fs from 'fs';
import * as path from 'path';
import { injectable, bindingScopeValues } from 'inversify';

import { HOME_CONFIG_DIR } from '@webpieces/rules-config';
import { AtomicFile, DotWebpieces, MachineApi } from '@webpieces/tooling-common';
import { toError } from '@webpieces/tooling-common/to-error';

/** `~/.webpieces/bin/<repo>/` — one directory per repo, holding its `wp-<repo>` hard link and `node` shim. */
export const BUILD_BIN_DIR = 'bin';
/** macOS `proc_name()` holds at most this many characters (2 × MAXCOMLEN); a longer name is cut there anyway. */
export const MAX_PROCESS_NAME = 32;

/** The environment a build runs with, and the one line to say when its processes could not be named. Data-only. */
export class BuildEnvironment {
    constructor(
        readonly env: NodeJS.ProcessEnv,
        /** '' when the build's node processes will show as `wp-<repo>`, else why they will show as `node`. */
        readonly notice: string,
    ) {}
}

/**
 * Names a build's node processes `wp-<repo>` in Activity Monitor (#1483), so with four builds and a dozen
 * agents running a human can see WHICH repo is eating the CPU, and stop one repo's build tree.
 *
 * ─── WHY A HARD LINK, AND NOT `process.title` OR A SYMLINK ───────────────────────────────────────────────
 * Measured on macOS (Darwin 25.3, node 22): Activity Monitor shows `proc_name()`, which the kernel takes from
 * the basename of the file EXECUTED. `process.title` changes only `ps`'s argv, and a symlink is resolved
 * before exec, so both still read `node`. A hard link IS the file under another name: exec it and the
 * process is `wp-<repo>` — and every child nx spawns with `process.execPath` inherits that name.
 *
 * So each build gets `~/.webpieces/bin/<repo>/wp-<repo>` (a hard link of the node running this command) and a
 * `node` shim beside it that `exec`s the link with `"$@"`, and that directory goes FIRST on the build's PATH:
 * every `#!/usr/bin/env node` the build starts (pnpm, nx) finds the shim.
 *
 * `<repo>` is the basename of the MAIN repo root, so every linked worktree of one repo shares one name —
 * several builds showing one name is fine (decided on #1483); the point is telling REPOS apart.
 *
 * IT MAY NEVER FAIL A BUILD. A hard link needs one volume (EXDEV otherwise) and a writable HOME; on any
 * failure the build runs with its environment untouched, as plain `node`, and the caller prints `notice`.
 */
@injectable(bindingScopeValues.Singleton)
export class BuildProcessName {
    constructor(
        private readonly machine: MachineApi,
        private readonly dotDir: DotWebpieces,
        private readonly atomic: AtomicFile,
    ) {}

    /** `wp-<basename of the main repo root>`, sanitized to `[A-Za-z0-9._-]` and cut to `MAX_PROCESS_NAME`. */
    nameFor(repoRoot: string): string {
        const repo = path.basename(this.dotDir.primaryRoot(repoRoot)).replace(/[^A-Za-z0-9._-]/g, '-');
        return `wp-${repo === '' ? 'repo' : repo}`.slice(0, MAX_PROCESS_NAME);
    }

    /** The environment to run `repoRoot`'s build with: `base` with the shim directory first on PATH. */
    environmentFor(repoRoot: string, base: NodeJS.ProcessEnv): BuildEnvironment {
        // `sh` shims and hard-linked executables are a POSIX answer; Windows names processes differently.
        if (process.platform === 'win32') return new BuildEnvironment(base, '');
        const name = this.nameFor(repoRoot);
        const dir = path.join(this.machine.homeDir(), HOME_CONFIG_DIR, BUILD_BIN_DIR, name.slice('wp-'.length));
        const link = path.join(dir, name);
        const failure = this.machine.ensureHardLink(this.machine.nodeExecPath(), link);
        const shimFailure = failure === '' ? this.writeShim(dir, link) : '';
        const why = failure !== '' ? failure : shimFailure;
        if (why !== '') {
            return new BuildEnvironment(base,
                `Build processes will show as \`node\`, not \`${name}\`: could not link ${link} (${why}).`);
        }
        const pathKey = Object.keys(base).find((key: string): boolean => key.toUpperCase() === 'PATH') ?? 'PATH';
        const current = base[pathKey] ?? '';
        return new BuildEnvironment(
            { ...base, [pathKey]: current === '' ? dir : `${dir}${path.delimiter}${current}` }, '');
    }

    // `<dir>/node`: exec the hard link with every argument. Rewritten only when its text changed.
    private writeShim(dir: string, link: string): string {
        const shim = path.join(dir, 'node');
        const text = `#!/bin/sh\n# webpieces (#1483): run node as ${path.basename(link)} so Activity Monitor names this repo.\n` +
            `exec '${link.replace(/'/g, `'\\''`)}' "$@"\n`;
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            const current = fs.existsSync(shim) ? fs.readFileSync(shim, 'utf8') : '';
            // Atomic, because another build of this repo may be exec'ing the shim at this very moment.
            if (current !== text) this.atomic.writeAtomic(shim, text);
            if ((fs.statSync(shim).mode & 0o111) === 0) fs.chmodSync(shim, 0o755);
            return '';
            // webpieces-disable catch-must-propagate -- naming a process may never fail a build; the reason is returned and printed
        } catch (err: unknown) {
            const error = toError(err);
            return error.message;
        }
    }
}
