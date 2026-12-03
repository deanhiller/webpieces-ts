import { injectable, bindingScopeValues } from 'inversify';

import { NodeProcessName } from '@webpieces/rules-config';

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
 * The hard link + `node` shim mechanics (and why a hard link, not `process.title` or a symlink) live in
 * `NodeProcessName` in @webpieces/rules-config, shared with the agent SESSION hook (#1493) that puts the
 * same kind of directory first on PATH for every command an agent runs. A build inside such a session
 * prepends ITS OWN directory in front of the session's, so the build's name always wins.
 *
 * IT MAY NEVER FAIL A BUILD. On any failure the build runs with its environment untouched, as plain `node`,
 * and the caller prints `notice`.
 */
@injectable(bindingScopeValues.Singleton)
export class BuildProcessName {
    constructor(private readonly nodeName: NodeProcessName) {}

    /** `wp-<basename of the main repo root>` — see NodeProcessName.repoName. */
    nameFor(repoRoot: string): string {
        return this.nodeName.repoName(repoRoot);
    }

    /** The environment to run `repoRoot`'s build with: `base` with the shim directory first on PATH. */
    environmentFor(repoRoot: string, base: NodeJS.ProcessEnv): BuildEnvironment {
        // `sh` shims and hard-linked executables are a POSIX answer; Windows names processes differently.
        if (process.platform === 'win32') return new BuildEnvironment(base, '');
        const named = this.nodeName.ensure(this.nameFor(repoRoot));
        if (named.failure !== '') {
            return new BuildEnvironment(base, `Build processes will show as \`node\`, not \`${named.name}\`: ${named.failure}.`);
        }
        return new BuildEnvironment(this.nodeName.prependToPath(named.dir, base), '');
    }
}
