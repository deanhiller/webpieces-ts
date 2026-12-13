import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { injectable, bindingScopeValues } from 'inversify';

import { AtomicFile, DotWebpieces, MachineApi } from '@webpieces/tooling-common';
import { toError } from '@webpieces/tooling-common/to-error';
import { HOME_CONFIG_DIR } from './home-config';
import { NamedNodeCache } from './named-node-cache';

/** Outside legacy `bin`: older installed age-only pruners cannot remove immutable live paths. */
export const NODE_NAME_BIN_DIR = 'process-names-v2';
/** macOS `proc_name()` holds at most this many characters (2 × MAXCOMLEN); a longer name is cut there anyway. */
export const MAX_PROCESS_NAME = 32;
/**
 * `<generation>/lib` — where a split (Homebrew) named copy looks for its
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
        /** `~/.webpieces/process-names-v2/<runtime>/<name>/<generation>/bin` — the directory to put FIRST on PATH. */
        readonly dir: string,
        /** '' when `dir` holds a working `wp-<…>` executable and `node` shim, else why it does not. */
        readonly failure: string,
    ) {}
}

/**
 * Independent named Node executables (#1556), shared by build and session naming. macOS caches vnode
 * identity: hard links can attribute unrelated services to the same name. Copies/COW clones give each
 * intended name a distinct inode while retaining upstream bytes/signature. Runtime content and split
 * library location key immutable paths, including when the caller is itself already a named copy.
 * Publish before executing: executing a staging alias would poison macOS's vnode path cache too.
 * Failures return a reason, so callers keep their original environment.
 */
@injectable(bindingScopeValues.Singleton)
export class NodeProcessName {
    constructor(
        private readonly machine: MachineApi,
        private readonly dotDir: DotWebpieces,
        private readonly atomic: AtomicFile,
        private readonly cache: NamedNodeCache,
    ) {}

    /**
     * `wp-<basename of the MAIN repo root>`, sanitized to `[A-Za-z0-9._-]` and cut to `MAX_PROCESS_NAME`.
     * Every linked worktree of one repo shares one name — the point is telling REPOS apart (#1483).
     */
    repoName(repoRoot: string): string {
        const repo = path
            .basename(this.dotDir.primaryRoot(repoRoot))
            .replace(/[^A-Za-z0-9._-]/g, '-');
        return `wp-${repo === '' ? 'repo' : repo}`.slice(0, MAX_PROCESS_NAME);
    }

    /** Acquire a content-keyed independent runtime; never change an older live executable's bytes. */
    ensure(name: string, scope: 'build' | 'session'): NamedNodeDir {
        const root = path.join(this.machine.homeDir(), HOME_CONFIG_DIR, NODE_NAME_BIN_DIR);
        if (process.platform === 'win32')
            return new NamedNodeDir(name, root, 'process naming is POSIX-only');
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            const node = this.machine.realPath(this.machine.nodeExecPath());
            const lib = path.join(path.dirname(path.dirname(node)), 'lib');
            const library = this.holdsLibnode(lib) ? this.machine.realPath(lib) : '';
            const content = this.machine.executableIdentity(node);
            const identity = createHash('sha256').update(content).update(library).digest('hex');
            const bucket = path.join(root, identity, name);
            const owner = scope === 'session' ? this.machine.agentSessionPid() : null;
            if (scope === 'session' && owner === null)
                return new NamedNodeDir(name, root, 'agent session owner could not be established');
            const entry = this.cache.acquire(bucket, owner ?? this.machine.pid());
            const dir = path.join(entry, 'bin');
            const failure = this.copyNode(node, path.join(dir, name), content);
            if (this.machine.executableIdentity(node) !== content) {
                fs.writeFileSync(`${entry}.retired`, '');
                return new NamedNodeDir(name, dir, 'runtime changed during provisioning');
            }
            this.cache.refresh(entry);
            this.cache.prune(root, entry);
            return new NamedNodeDir(name, dir, failure);
            // webpieces-disable catch-must-propagate -- naming is optional; preserve the original environment on any failure
        } catch (err: unknown) {
            const error = toError(err);
            return new NamedNodeDir(name, root, error.message);
        }
    }

    /** `base` with `dir` first on its PATH (whatever case the platform spells the key in). */
    prependToPath(dir: string, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
        const pathKey =
            Object.keys(base).find((key: string): boolean => key.toUpperCase() === 'PATH') ??
            'PATH';
        const current = base[pathKey] ?? '';
        return { ...base, [pathKey]: current === '' ? dir : `${dir}${path.delimiter}${current}` };
    }

    // '' when `link` is an independent copy of this node that STARTS, with its `node` shim beside it; else why not.
    private copyNode(node: string, link: string, identity: string): string {
        const dir = path.dirname(link);
        // The REAL file: Homebrew's `bin/node` is a symlink into Cellar, and its `lib` sits beside the real one.
        const linked = this.machine.ensureExecutableCopy(node, link, identity);
        if (linked !== '') return `could not copy ${link} (${linked})`;
        const lib = this.shareLibDir(node, path.dirname(dir));
        if (lib !== '') return lib;
        // Any other way an independent copy cannot load degrades to plain node here, instead of failing every node run.
        const started = this.machine.nodeStarts(link);
        if (started !== '') return `${link} does not start (${started})`;
        const shim = this.writeShim(dir, link);
        return shim === '' ? '' : `could not copy ${link} (${shim})`;
    }

    /**
     * A split node (#1513) — Homebrew's — loads `@rpath/libnode.<abi>.dylib` with an rpath of
     * `@loader_path/../lib`, and `@loader_path` is the COPY's directory. Every `<leaf>` directory shares
     * the parent `binRoot`, so the one place that node looks is `<binRoot>/lib`: make it a symlink to the real
     * `lib`. A self-contained node (the official build, nvm) has no libnode beside it and is left alone.
     *
     * '' when nothing is needed or the symlink is right; else why this node cannot run from `binRoot`. A symlink
     * already naming ANOTHER node's lib is never repointed while that lib still exists — a build or session of
     * that node may be loading through it right now — so this node runs as plain `node` instead.
     */
    private shareLibDir(node: string, binRoot: string): string {
        const realLib = this.machine.realPath(path.join(path.dirname(path.dirname(node)), 'lib'));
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

    // `<dir>/node`: exec the independent copy with every argument. Rewritten only when its text changed.
    private writeShim(dir: string, link: string): string {
        const shim = path.join(dir, 'node');
        const text =
            `#!/bin/sh\n# webpieces (#1483): run node as ${path.basename(link)} so Activity Monitor names this repo.\n` +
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
