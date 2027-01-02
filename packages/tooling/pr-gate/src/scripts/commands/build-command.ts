import { RepoRootFinder } from '@webpieces/rules-config';
import { injectable, bindingScopeValues } from 'inversify';

import { QueuePriority } from '../buildd/build-daemon-protocol';
import { BuildAffected, BuildGateOptions, QUEUE_PLACE_FIFO } from '../workflow/build-affected';
import { ScopedBuildCommand } from '../workflow/scoped-build-command';
import { BUILD_STAGE } from '../workflow/build-gate-log';
import { WorkTicket } from '../workflow/work-ticket';

/**
 * What `wp-build` was asked to do. Data-only (a class, per CLAUDE.md).
 *
 * `ticket` is the REQUIRED `<tracker> <number>` (or `none`) the build is for (#1491): it names the build's
 * processes `wp-<tracker>-<number>` and is recorded on its ledger rows. It changes nothing about WHAT runs.
 *
 * `priority` (#1508) is `--priority NORMAL|HIGH|HOTFIX|EMERGENCY` — where the build stands with the build
 * daemon, and nothing else. EMERGENCY replaced `--force`: it starts at once like `--force` did, but stays visible
 * in the line, the ledger and the memory accounting. HIGH is open to anyone; HOTFIX (#1584) is open to anyone on a
 * `/hotfix/` branch, checked before this runs; EMERGENCY is confirmed by a human at the terminal prompt before this
 * runs (#1516). It does
 * not touch the command, and it must never grow a field that does: `wp-build` runs
 * `commands.pr-gate.buildCommand` verbatim, and a flag that changed the command would make it a different build
 * from the one the PR gate runs — which is the exact drift this bin exists to delete.
 *
 * `scopedCommand` (#1577) is everything after `--` in `wp-build <tracker> <number> -- <command>`: an nx or
 * vitest command to run INSTEAD of `commands.pr-gate.buildCommand`, verbatim, through the same gate. [] runs
 * the configured build. It is a different build from the PR gate's on purpose, and it is never recorded as
 * gate verification (wp-build records none at all — only stage ② does).
 */
export class BuildOptions {
    priority: QueuePriority;
    ticket: WorkTicket;
    scopedCommand: string[];

    // REQUIRED, no default. A defaulted parameter would keep a call site compiling unchanged if this class ever
    // grew another field — silently meaning "NORMAL" at a call site that was never revisited. That is the same
    // argument HomeConfig's constructor makes about its own required parameters; a defaulted parameter is
    // exactly the shim this repo does not ship.
    constructor(priority: QueuePriority, ticket: WorkTicket, scopedCommand: string[]) {
        this.priority = priority;
        this.ticket = ticket;
        this.scopedCommand = scopedCommand;
    }
}

/**
 * `wp-build` — run THE project's build, and nothing else.
 *
 * ─── Why this bin exists ───────────────────────────────────────────────────────────────────────────
 * The correct verification command has lived in `commands.pr-gate.buildCommand` all along, and NOTHING
 * SURFACED IT. So every repo hand-composed its own verify chain, and those chains drifted: one sibling
 * repo's `ci:local` was `prettier --check .` (whole repo) + `wp-ci` (whole monorepo) +
 * `nx affected -t test` with NO `--base` (whole repo again) — three whole-world passes on an inner
 * loop, none of them the command the gate runs. `wp-build` closes that by making the configured value
 * the only thing anyone has to type.
 *
 * ─── It composes NOTHING, deliberately ─────────────────────────────────────────────────────────────
 * This command runs `commands.pr-gate.buildCommand` VERBATIM and adds no leg of its own — no format
 * check, no lint pass, no extra test run. Composition is exactly what drifted. Anything that must run
 * on every build belongs INSIDE `buildCommand`, where the PR gate runs it too; a leg added here would
 * be a leg the gate never sees, which is the same defect one level in.
 *
 * ─── ONE resolver, and ONE gate ────────────────────────────────────────────────────────────────────
 * `BuildAffected.runBuildGate` is the single code path that resolves the command
 * (`resolveBuildCommand`), announces it, runs it, captures its output to a log file, and renders the
 * failure. `wp-build` calls THAT — it does not re-read the config key and does not hand-write a second
 * failure string. A second reader is a second thing that can drift, and a second failure message is a
 * second thing that can teach a command the gate does not run; drift is the entire reason this bin
 * exists, so reproducing it one level in would be self-defeating.
 *
 * Only `BuildGateOptions` differs from stage ② and stage ③ — the label, the command to re-run, the
 * headline, and the log-file stage id.
 *
 * ─── The output goes to a FILE, unconditionally ────────────────────────────────────────────────────
 * Every caller of the gate captures, and there is no flag or config key that selects otherwise. That is
 * the reason this bin is worth running: the build's full stdout+stderr land in `.webpieces/logs/build.log`
 * (previous run kept as `build.log.bak` beside it), and the console gets the pointer FIRST, a heartbeat, then the pointer again at
 * that file. A measured session burned ~19 minutes re-running `nx affected` five times with no code
 * change in between, purely to see a different slice of output that had scrolled past. Reading a
 * different slice must cost a `grep`, not a build — see BuildGateLog.
 */
@injectable(bindingScopeValues.Singleton)
export class BuildCommand {
    constructor(
        private readonly buildAffected: BuildAffected,
        private readonly repoRootFinder: RepoRootFinder,
        private readonly scopedBuildCommand: ScopedBuildCommand,
    ) {}

    run(opts: BuildOptions): Promise<void> {
        return this.runGate(opts, false);
    }

    /** Human-terminal form used by wp-human-post-pr; build.log remains complete while output is live. */
    runStreaming(opts: BuildOptions): Promise<void> {
        return this.runGate(opts, true);
    }

    // NOTHING REFUSES (#1495): every build — this one and both gate stages — waits for the build daemon to
    // admit it inside runBuildGate. The old "too many concurrent builds" refusal is gone with the file queue.
    private runGate(opts: BuildOptions, stream: boolean): Promise<void> {
        const repoRoot = this.repoRootFinder.resolveRepoRoot(process.cwd());
        if (opts.scopedCommand.length > 0) return this.runScoped(repoRoot, opts);
        // runBuildGate announces the resolved command, runs it, and throws CliExitError on failure so
        // runMain owns the exit — the same three things it does for stage ② and stage ③. It also writes
        // this build's START/DONE pair to the ledger.
        const gateOptions = new BuildGateOptions(
            '🛠️  wp-build',
            `pnpm wp-build ${opts.ticket.args}`,
            'Build failed.',
            BUILD_STAGE,
            QUEUE_PLACE_FIFO,
            opts.ticket,
            opts.priority,
        );
        return stream
            ? this.buildAffected.runBuildGateStreaming(repoRoot, gateOptions)
            : this.buildAffected.runBuildGate(repoRoot, gateOptions);
    }

    /**
     * `wp-build <tracker> <number> -- <command>` (#1577): the caller's nx/vitest command through the SAME gate
     * and the SAME stage, so it waits for the build daemon, carries the `wp-<tracker>-<number>` process name and
     * ledger rows, and writes the same `build.log` (the previous run kept as `build.log.bak`).
     */
    private async runScoped(repoRoot: string, opts: BuildOptions): Promise<void> {
        const scoped = this.scopedBuildCommand.resolve(repoRoot, opts.scopedCommand, opts.ticket.args);
        const gateOptions = new BuildGateOptions(
            '🛠️  wp-build (your command, verbatim)',
            `pnpm wp-build ${opts.ticket.args} -- ${scoped.typed}`,
            'Build failed.',
            BUILD_STAGE,
            QUEUE_PLACE_FIFO,
            opts.ticket,
            opts.priority,
        );
        return this.buildAffected.runScopedBuildGate(repoRoot, scoped.command, scoped.notice, gateOptions);
    }
}
