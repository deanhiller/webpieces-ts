import { injectable, bindingScopeValues } from 'inversify';
import { MAX_PROCESS_NAME, NodeProcessName } from '@webpieces/rules-config';

import { WorkTicket } from './work-ticket';

/** The environment a build runs with, and the one line to say when its processes could not be named. Data-only. */
export class BuildEnvironment {
    constructor(
        readonly env: NodeJS.ProcessEnv,
        /** '' when the build's node processes will show as `wp-<…>`, else why they will show as `node`. */
        readonly notice: string,
    ) {}
}

/**
 * Ticket-specific build naming takes precedence over session naming. NodeProcessName owns independent
 * executable provisioning and liveness-aware cleanup for both callers (#1556). Naming may never fail a build.
 */
@injectable(bindingScopeValues.Singleton)
export class BuildProcessName {
    constructor(private readonly nodeName: NodeProcessName) {}

    /** `wp-<tracker>-<number>` cut to `MAX_PROCESS_NAME`, or for `none` `wp-<repo>` (see NodeProcessName.repoName). */
    nameFor(repoRoot: string, ticket: WorkTicket): string {
        if (!ticket.isNone())
            return `wp-${ticket.label}`.slice(0, MAX_PROCESS_NAME).replace(/-+$/, '');
        return this.nodeName.repoName(repoRoot);
    }

    /** The environment to run `repoRoot`'s build with: `base` with the shim directory first on PATH. */
    environmentFor(
        repoRoot: string,
        ticket: WorkTicket,
        base: NodeJS.ProcessEnv,
    ): BuildEnvironment {
        // `sh` shims and independent executable copies are a POSIX answer; Windows names processes differently.
        if (process.platform === 'win32') return new BuildEnvironment(base, '');
        const named = this.nodeName.ensure(this.nameFor(repoRoot, ticket), 'build');
        if (named.failure !== '') {
            return new BuildEnvironment(
                base,
                `Build processes will show as \`node\`, not \`${named.name}\`: ${named.failure}.`,
            );
        }
        return new BuildEnvironment(this.nodeName.prependToPath(named.dir, base), '');
    }
}
