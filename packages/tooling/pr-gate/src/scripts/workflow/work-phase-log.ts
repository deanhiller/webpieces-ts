import * as fs from 'fs';
import * as path from 'path';
import { injectable, bindingScopeValues } from 'inversify';
import { DotWebpieces, GitCheckout, LOGS_STATE_DIR, TimerApi } from '@webpieces/tooling-common';
import { AiHarnessEnv } from './ai-harness-env';
import { toError } from '@webpieces/tooling-common/to-error';

/** The per-tree log every work-phase transition appends one line to (#1529). */
export const WORK_PHASES_LOG = 'work-phases.log';

/**
 * One work-phase transition, as `work-phases.log` records it. Data-only.
 *
 * `event` is the transition (`START`, `JOIN`, …) and `detail` its own `key=value` tokens. `cfg` is the
 * `commands.start-work` stamp IN EFFECT when the line was written (`rounds:1,minFiles:4,agents:1`), so two
 * date windows can be compared even across a config edit — the A/B the audit reads (#1529).
 */
export class WorkPhaseEvent {
    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        readonly ticket: string,
        readonly branch: string,
        readonly kind: string,
        readonly harness: string,
        readonly agent: string,
        readonly cfg: string,
        readonly event: string,
        readonly detail: string,
    ) {}
}

/**
 * Appends `<tree>/.webpieces/logs/work-phases.log` lines:
 *
 *   t=<iso> ms=<epoch> ticket=gh-1529 branch=<b> kind=feature harness=claude agent=coordinator cfg=rounds:1,… START base=<sha> wp=<version>
 *
 * Per TREE (`DotWebpieces.tree()` — the `.webpieces/` of the checkout the work happens in), so there is one writer per
 * file and no torn appends past PIPE_BUF. Swallows every error, exactly like BranchMutationLog: a log must
 * never fail the command it is observing.
 */
@injectable(bindingScopeValues.Singleton)
export class WorkPhaseLog {
    constructor(
        private readonly dotDir: DotWebpieces,
        private readonly timer: TimerApi,
        private readonly checkout: GitCheckout,
    ) {}

    /** Who is acting, for the `harness=` column: codex, claude, or a human at a terminal. */
    harness(): string {
        const present = new AiHarnessEnv().present(process.env);
        if (present.some((name: string): boolean => name.startsWith('CODEX'))) return 'codex';
        if (present.length > 0) return 'claude';
        return 'human';
    }

    /** The `agent=` column: a linked worktree is a subagent's, the primary clone the coordinator's. */
    agentRole(tree: string): string {
        return this.checkout.isLinkedWorktree(tree) ? 'subagent' : 'coordinator';
    }

    /** The log file for `tree`. */
    pathFor(tree: string): string {
        return this.dotDir.treeFile(tree, LOGS_STATE_DIR, WORK_PHASES_LOG);
    }

    append(tree: string, event: WorkPhaseEvent): void {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            const file = this.pathFor(tree);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.appendFileSync(file, this.render(event) + '\n');
        // webpieces-disable catch-must-propagate -- an audit log must never fail the wp-start-work run it observes (BranchMutationLog's contract)
        } catch (err: unknown) {
            const error = toError(err);
            void error;
        }
    }

    /** One line, every field `key=value` and whitespace-free, so a `grep`/`awk` reads it without quoting rules. */
    render(event: WorkPhaseEvent): string {
        const ms = this.timer.now();
        const token = (value: string): string => (value === '' ? '-' : value.replace(/\s+/g, '_'));
        return [
            `t=${new Date(ms).toISOString()}`,
            `ms=${ms}`,
            `ticket=${token(event.ticket)}`,
            `branch=${token(event.branch)}`,
            `kind=${token(event.kind)}`,
            `harness=${token(event.harness)}`,
            `agent=${token(event.agent)}`,
            `cfg=${token(event.cfg)}`,
            event.event,
            event.detail,
        ].join(' ').trimEnd();
    }
}
