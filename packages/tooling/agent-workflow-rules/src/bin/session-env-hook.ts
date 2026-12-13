#!/usr/bin/env node
import 'reflect-metadata';
import * as fs from 'fs';
import { Container, injectable } from 'inversify';

import { NamedNodeDir, NodeProcessName } from '@webpieces/rules-config';
import { ProcessBindings } from '@webpieces/tooling-common';
import { toError } from '@webpieces/tooling-common/to-error';

/**
 * `wp-session-env-hook` — the Claude Code SessionStart hook that names every node process of an agent
 * session `wp-<repo>` in Activity Monitor (#1493). Registered by session-env-registration.ts, which carries
 * the documentation the mechanism rests on.
 *
 * It acquires an independent immutable runtime through NodeProcessName, shared with builds, then
 * appends a guarded PATH line to CLAUDE_ENV_FILE. The actual Claude agent owns this env-file dependency;
 * ordinary shell ancestors do not retain it. Failed provisioning leaves the session environment alone.
 */
@injectable()
export class SessionEnvHook {
    constructor(private readonly nodeName: NodeProcessName) {}

    /** Append this session's PATH line to `env.CLAUDE_ENV_FILE`. Returns what was appended ('' when nothing). */
    run(env: NodeJS.ProcessEnv, cwd: string): string {
        const envFile = env['CLAUDE_ENV_FILE'] ?? '';
        if (envFile === '') return '';
        const projectDir = env['CLAUDE_PROJECT_DIR'] ?? '';
        const named = this.nodeName.ensure(
            this.nodeName.repoName(projectDir === '' ? cwd : projectDir),
            'session',
        );
        const text = new SessionEnvLine(named).render();
        fs.appendFileSync(envFile, text);
        return text;
    }
}

/** The shell text one session's env file gets. */
export class SessionEnvLine {
    constructor(private readonly named: NamedNodeDir) {}

    render(): string {
        const head = `# webpieces (#1493): node processes this session starts show as ${this.named.name} in Activity Monitor`;
        if (this.named.failure !== '')
            return `${head} — NOT this session, they stay node: ${this.oneLine(this.named.failure)}\n`;
        const dir = `'${this.named.dir.replace(/'/g, `'\\''`)}'`;
        // Idempotent (the env file may be evaluated by a shell that already ran it) and guarded (a pruned
        // directory falls out of PATH rather than leaving a dangling `node`). A `wp-*` build prepends its own
        // directory in front of this one, so the build's more specific name wins.
        return (
            `${head}; a wp-* build still prepends its own name.\n` +
            `if [ -x ${dir}/node ]; then case ":$PATH:" in *:${dir}:*) ;; *) PATH=${dir}:"$PATH"; export PATH ;; esac; fi\n`
        );
    }

    private oneLine(text: string): string {
        return text.replace(/[\r\n]+/g, ' ');
    }
}

// webpieces-disable no-function-outside-class -- this IS the bin's process entry point; a class here would be a namespace around one call
export function main(env: NodeJS.ProcessEnv, cwd: string): void {
    // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
    try {
        const container = new Container({ autobind: true });
        new ProcessBindings().bind(container);
        container.get(SessionEnvHook).run(env, cwd);
        // webpieces-disable catch-must-propagate -- a SessionStart hook may never fail a session; the session keeps plain node
    } catch (err: unknown) {
        const error = toError(err);
        void error;
    }
}

if (require.main === module) {
    main(process.env, process.cwd());
    process.exitCode = 0;
}
