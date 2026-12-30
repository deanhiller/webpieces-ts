import { execSync } from 'child_process';

import { GitCommandCapture } from '@webpieces/rules-config';
import { toError } from '@webpieces/tooling-common/to-error';

/**
 * How a PreToolUse guard answers a `$(git …)` in the configured build command: synchronously, in the
 * workspace root — a guard's `check()` returns its verdicts synchronously. Any failure answers null, which
 * leaves the template untouched: a guard may degrade its own message, never fail the tool call it is judging.
 */
export class ExecSyncGitCapture implements GitCommandCapture {
    constructor(private readonly workspaceRoot: string) {}

    capture(gitCommandLine: string): string | null {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            return execSync(gitCommandLine, {
                cwd: this.workspaceRoot, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
            }).trim();
            // webpieces-disable catch-must-propagate -- a guard degrades its own message when git cannot answer; it must never fail the tool call it is judging
        } catch (err: unknown) {
            const error = toError(err);
            void error;
            return null;
        }
    }
}
