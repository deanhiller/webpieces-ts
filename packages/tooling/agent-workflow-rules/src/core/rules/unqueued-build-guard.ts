import type { BashContext, Violation } from '@webpieces/hook-runtime';
import { Violation as V } from '@webpieces/hook-runtime';
import { BashRuleBase, EmptyRuleConfig } from '@webpieces/hook-runtime';
import { FixHint } from '@webpieces/hook-runtime';
import { CommandScanner } from '@webpieces/hook-runtime';
import { L0_FAULT_NONE } from '@webpieces/rules-config';
import { logGuardDecision, GuardDecision, Verdict, MATRIX_L2_UNROWED } from '../decision-log';
import { ProjectBuildHit, WholeRepoBuildScan } from './whole-repo-build-scan';

/** The rule's name, its decision-log id and its safeguard-catalog id — one string for all three. */
export const UNQUEUED_BUILD_GUARD = 'unqueued-build-guard';

/**
 * Refuses a PROJECT-scoped build or test run straight from Bash — `nx run <p>:ci`, `nx test <p>`,
 * `nx run-many … -p …`, `nx affected … --base=…`, `vitest run <directory>` — and hands back the SAME
 * command wrapped in `pnpm wp-build <tracker> <number> -- …`, which runs it verbatim through the build
 * daemon (#1577). Which shapes count is `WholeRepoBuildScan.firstProjectBuildHit`'s job.
 *
 * ─── Why: the build daemon can only govern builds it admitted ─────────────────────────────────────────
 * Measured 2026-12-30: agents in one repo's worktrees ran `pnpm nx run <app>:ci` straight from Bash — 8+
 * process trees, 1.6–5.2 GB each, ~20 GB in total. `wp-buildd` counted "2 running", kept admitting, the
 * machine reached 53 GB, and the daemon then pre-empted one of its OWN builds instead of any of the ones
 * using the memory. Agents ran them because webpieces' own refusal told them to ("Narrower still: pnpm nx
 * run <project>:ci"). That advice now names `wp-build -- <command>`, and this guard is what makes it stick.
 *
 * ─── What stays allowed ─────────────────────────────────────────────────────────────────────────────
 * ONE spec file (`vitest run path/x.spec.ts`) — it uses little memory and is the inner loop. Every
 * regeneration target. Anything run through `wp-build`: its program is `wp-build`, never `nx`, and the
 * nested command a `wp-*` bin spawns is never an agent's Bash call, so this hook never sees it.
 *
 * ─── ALWAYS ON, with no key ──────────────────────────────────────────────────────────────────────────
 * Like whole-repo-build-guard, and for the same live-incident reason (fault Y): a keyless guard cannot
 * fail a consumer's config load on upgrade. It is loaded outside the config-driven set.
 */
export class UnqueuedBuildGuardRule extends BashRuleBase<EmptyRuleConfig> {
    constructor() {
        super(new EmptyRuleConfig(), UNQUEUED_BUILD_GUARD, UNQUEUED_BUILD_GUARD);
    }

    private readonly scanner = new CommandScanner();

    readonly description =
        'Block a project build or test run (nx run <p>:ci, nx run-many -p, nx affected --base, vitest run ' +
        '<directory>) that bypasses the machine-wide build daemon, and name the same command run through ' +
        'pnpm wp-build <tracker> <number> -- <command>. One spec file runs bare.';

    /** The command this rule last refused, so the fix hint and the message wrap the same words. */
    private refusedCommand = '';

    get fixHint(): FixHint {
        const command = this.refusedCommand !== '' ? this.refusedCommand : 'nx run <project>:ci';
        return new FixHint(
            'That build runs outside the build daemon, which then cannot count its memory.',
            'Run the same command through the build daemon — it runs verbatim, into the usual build log:\n' +
            `  pnpm wp-build <tracker> <number> -- ${command}\n` +
            '  pnpm exec vitest run <path/to/one.spec.ts>   # ONE spec file runs bare',
        );
    }

    check(ctx: BashContext): readonly Violation[] {
        const hit = new WholeRepoBuildScan(this.scanner, ctx.effectiveCwd === ctx.workspaceRoot)
            .firstProjectBuildHit(ctx.commandCode);
        if (hit === null) return this.allow(ctx);
        this.refusedCommand = hit.command;
        return this.block(ctx, hit);
    }

    // Short on purpose, like whole-repo-build-guard's: the ONE command to run next, then the log pointer
    // (true here, because the cure IS a wp-build and wp-build always writes it), then the one bare shape.
    private message(hit: ProjectBuildHit): string {
        return `Blocked: ${hit.shape} runs outside the machine-wide build daemon, which then cannot count its memory.\n`
            + 'Run the SAME command through it — it runs verbatim, admitted and logged like every wp-build:\n\n'
            + `    pnpm wp-build <tracker> <number> -- ${hit.command}\n\n`
            + '(<tracker> <number> is your ticket — gh 1491, linear ONE-5705, or none. The output goes to a FILE:\n'
            + ' it prints "FullLog : <path>"; grep THAT instead of re-running.)\n'
            + 'One spec FILE runs bare: pnpm exec vitest run <path/to/one.spec.ts>';
    }

    private allow(ctx: BashContext): readonly Violation[] {
        this.logDecision(ctx, 'ALLOW', 'not-an-unqueued-project-build');
        return [];
    }

    private block(ctx: BashContext, hit: ProjectBuildHit): readonly Violation[] {
        // BLOCK_AI_CURE: the cure is one command the agent runs itself, already spelled out.
        this.logDecision(ctx, 'BLOCK_AI_CURE', hit.shape);
        return [new V(1, this.truncate(ctx.command), this.message(hit))];
    }

    private truncate(s: string): string {
        const MAX = 120;
        return s.length <= MAX ? s : s.slice(0, MAX) + '…';
    }

    private logDecision(ctx: BashContext, verdict: Verdict, reason: string): void {
        logGuardDecision(
            ctx.workspaceRoot,
            new GuardDecision(UNQUEUED_BUILD_GUARD, 'Bash', ctx.command, '-', verdict, reason, '-', L0_FAULT_NONE, MATRIX_L2_UNROWED),
        );
    }
}
