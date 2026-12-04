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
/**
 * `~/.webpieces/bin/lib` — where a split (Homebrew) node hard-linked into any `bin/<leaf>/` looks for its
 * libnode (`@loader_path/../lib`, #1513). A symlink to that node's real `lib`, never a directory of copies.
 */
const SHARED_LIB_DIR = 'lib';
/** A node's shared library: `libnode.127.dylib` (macOS), `libnode.so.127` (Linux). */
const LIBNODE = /^libnode(\..*)?\.dylib$|^libnode\.so(\..*)?$/;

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
 * A split node (Homebrew's, #1513) also needs its libnode where `@loader_path/../lib` points from the link —
 * `~/.webpieces/bin/lib`, shared by every leaf — so `ensure()` makes that a symlink to the real `lib`, and
 * then checks that the link actually starts.
 *
 * IT MAY NEVER FAIL ITS CALLER. A hard link needs one volume (EXDEV otherwise) and a writable HOME, a split
 * node needs the shared `lib` symlink, and the link has to start; on any failure the caller keeps plain
 * `node` and gets `failure` to say so.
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
        return new NamedNodeDir(name, dir, this.linkNode(dir, path.join(dir, name)));
    }

    /** `base` with `dir` first on its PATH (whatever case the platform spells the key in). */
    prependToPath(dir: string, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
        const pathKey = Object.keys(base).find((key: string): boolean => key.toUpperCase() === 'PATH') ?? 'PATH';
        const current = base[pathKey] ?? '';
        return { ...base, [pathKey]: current === '' ? dir : `${dir}${path.delimiter}${current}` };
    }

    // '' when `link` is a hard link of this node that STARTS, with its `node` shim beside it; else why not.
    private linkNode(dir: string, link: string): string {
        // The REAL file: Homebrew's `bin/node` is a symlink into Cellar, and its `lib` sits beside the real one.
        const node = this.machine.realPath(this.machine.nodeExecPath());
        const linked = this.machine.ensureHardLink(node, link);
        if (linked !== '') return `could not link ${link} (${linked})`;
        const lib = this.shareLibDir(node, path.dirname(dir));
        if (lib !== '') return lib;
        // Any other way a hard link cannot load degrades to plain node here, instead of failing every node run.
        const started = this.machine.nodeStarts(link);
        if (started !== '') return `${link} does not start (${started})`;
        const shim = this.writeShim(dir, link);
        return shim === '' ? '' : `could not link ${link} (${shim})`;
    }

    /**
     * A split node (#1513) — Homebrew's — loads `@rpath/libnode.<abi>.dylib` with an rpath of
     * `@loader_path/../lib`, and `@loader_path` is the HARD LINK's directory. Every `<leaf>` directory shares
     * the parent `binRoot`, so the one place that node looks is `<binRoot>/lib`: make it a symlink to the real
     * `lib`. A self-contained node (the official build, nvm) has no libnode beside it and is left alone.
     *
     * '' when nothing is needed or the symlink is right; else why this node cannot run from `binRoot`. A symlink
     * already naming ANOTHER node's lib is never repointed while that lib still exists — a build or session of
     * that node may be loading through it right now — so this node runs as plain `node` instead.
     */
    private shareLibDir(node: string, binRoot: string): string {
        const realLib = path.join(path.dirname(path.dirname(node)), 'lib');
        if (!this.holdsLibnode(realLib)) return '';
        const shared = path.join(binRoot, SHARED_LIB_DIR);
        const current = this.machine.readSymlink(shared);
        if (current === realLib) return '';
        if (current === null && this.machine.pathExists(shared)) {
            return `${shared} is not a symlink, so this node cannot find the libnode in ${realLib}`;
        }
        if (current !== null && this.holdsLibnode(path.resolve(binRoot, current))) {
            return `${shared} already points at ${current}, the lib of a different node another build or session may still be running`;
        }
        const made = this.machine.replaceSymlink(realLib, shared);
        return made === '' ? '' : `could not point ${shared} at ${realLib} (${made})`;
    }

    private holdsLibnode(dir: string): boolean {
        return this.machine.listDir(dir).some((entry: string): boolean => LIBNODE.test(entry));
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
