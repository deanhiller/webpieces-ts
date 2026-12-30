import { ProcessRowDto } from '@webpieces/tooling-common';

/**
 * A build tree the daemon did not admit counts toward the slots only while it is younger than this (#1578).
 * Older, it is far more likely a hung or watch-mode process than a build in progress, and counting it would
 * hold every admitted build back until a human noticed. It is still NAMED in the status and the alert.
 */
export const UNADMITTED_COUNT_MAX_AGE_SEC = 2 * 3600;

// A process whose parent is one of these is the root of its own tree: the command an agent or a person typed.
const SHELLS: ReadonlySet<string> = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'login']);

// Package-manager wrappers and their verbs, dropped before the program is named.
const RUNNERS: ReadonlySet<string> = new Set(['pnpm', 'npm', 'yarn', 'npx', 'pnpx', 'bun', 'bunx']);
const RUNNER_VERBS: ReadonlySet<string> = new Set(['run', 'run-script', 'exec', 'dlx', 'x']);
const INTERPRETERS: ReadonlySet<string> = new Set(['node', 'bun', 'tsx', 'ts-node']);

// The nx targets that are a BUILD (compile/test/lint) — a long-running `nx serve` dev server is not one.
const NX_BUILD_TARGETS: ReadonlySet<string> = new Set([
    'ci', 'build', 'test', 'lint', 'e2e', 'typecheck', 'check', 'compile', 'verify',
]);
// Tools that are a build whenever they run once (not in watch mode).
const ONE_SHOT_BUILD_TOOLS: ReadonlySet<string> = new Set(['vitest', 'eslint', 'tsc', 'jest']);
const WATCH_WORDS: ReadonlySet<string> = new Set(['--watch', '-w', 'watch', 'dev', 'serve']);

/** One process tree in the machine's process table, summed. Data-only. */
export class ProcessTreeDto {
    // eslint-disable-next-line @typescript-eslint/max-params
    constructor(
        readonly rootPid: number,
        readonly rootCommand: string,
        readonly mb: number,
        /** The ROOT's age — the tree's own, never its oldest member's. */
        readonly ageSec: number,
        /** The daemon entry id this tree belongs to, or '' when the daemon did not admit it. */
        readonly admittedId: string,
        /** A build (nx build target, vitest, eslint, tsc, jest, nx run-executor) the daemon did NOT admit. */
        readonly unadmittedBuild: boolean,
    ) {}

    /** Counted toward the daemon's slots (#1578): an unadmitted build young enough to be a build in progress. */
    countsTowardSlots(): boolean {
        return this.unadmittedBuild && this.ageSec < UNADMITTED_COUNT_MAX_AGE_SEC;
    }
}

/** One admitted build's root process, as the daemon knows it. Data-only. */
export class AdmittedRoot {
    constructor(readonly pid: number, readonly id: string) {}
}

/**
 * The machine's process table grouped into TREES (#1578) — what the daemon names as its biggest memory users,
 * and how it recognises builds it never admitted.
 *
 *   • An ADMITTED build's whole subtree is attributed to it.
 *   • Every other process belongs to the tree of its highest ancestor below a shell (or below pid 1): the
 *     command somebody actually typed — `nx serve lang-angular`, `pnpm nx run app:ci`, a Claude session with
 *     its MCP servers, an app with its helpers. One line per tree, with that ROOT's age.
 *
 * It replaced grouping by a cut-off command label, which put 76 unrelated processes (~20 GB) under one
 * `node /Users/…/m…` and labelled ten minutes of agent builds "336 h old" from a 14-day-old MCP server.
 */
export class ProcessForest {
    trees(rows: readonly ProcessRowDto[] | null, admitted: readonly AdmittedRoot[]): ProcessTreeDto[] {
        if (rows === null) return [];
        const byPid = new Map<number, ProcessRowDto>();
        const children = new Map<number, ProcessRowDto[]>();
        for (const row of rows) {
            byPid.set(row.pid, row);
            children.set(row.ppid, [...(children.get(row.ppid) ?? []), row]);
        }
        const owner = new Map<number, number>();
        const admittedIds = new Map<number, string>();
        for (const root of admitted) {
            if (!byPid.has(root.pid)) continue;
            admittedIds.set(root.pid, root.id);
            for (const pid of this.subtree(root.pid, children)) owner.set(pid, root.pid);
        }
        const sums = new Map<number, number>();
        for (const row of rows) {
            const root = owner.get(row.pid) ?? this.rootOf(row, byPid, owner);
            sums.set(root, (sums.get(root) ?? 0) + row.memMb);
        }
        return [...sums.keys()].map((pid: number): ProcessTreeDto => {
            const mb = sums.get(pid) ?? 0;
            const row = byPid.get(pid);
            const command = row?.command ?? '(unknown)';
            const id = admittedIds.get(pid) ?? '';
            return new ProcessTreeDto(pid, command, mb, row?.ageSec ?? 0, id, id === '' && this.isBuild(command));
        });
    }

    /** The summed memory of `pid` and every process below it; 0 when it is not in the table. */
    subtreeMb(rows: readonly ProcessRowDto[] | null, pid: number): number {
        if (rows === null) return 0;
        const byPid = new Map<number, ProcessRowDto>();
        const children = new Map<number, ProcessRowDto[]>();
        for (const row of rows) {
            byPid.set(row.pid, row);
            children.set(row.ppid, [...(children.get(row.ppid) ?? []), row]);
        }
        return this.subtree(pid, children).reduce((sum: number, p: number): number => sum + (byPid.get(p)?.memMb ?? 0), 0);
    }

    /** Is this command line a build (compile, test, lint) rather than a server, a session or an app? */
    isBuild(command: string): boolean {
        const words = this.programWords(command);
        const program = words[0] ?? '';
        const args = words.slice(1);
        if (words.some((w: string): boolean => w.includes('run-executor'))) return true;
        if (args.some((a: string): boolean => WATCH_WORDS.has(a))) return false;
        if (ONE_SHOT_BUILD_TOOLS.has(program)) return true;
        if (program !== 'nx') return false;
        const positional = args.filter((a: string): boolean => !a.startsWith('-'));
        const sub = positional[0] ?? '';
        if (sub === 'run') return NX_BUILD_TARGETS.has((positional[1] ?? '').split(':')[1] ?? '');
        if (sub === 'run-many' || sub === 'affected') return this.namesBuildTarget(args);
        return NX_BUILD_TARGETS.has(sub);
    }

    // The highest ancestor that is not a shell, not pid 1, and not inside an admitted build.
    private rootOf(row: ProcessRowDto, byPid: Map<number, ProcessRowDto>, owner: Map<number, number>): number {
        let current = row;
        const seen = new Set<number>([row.pid]);
        for (;;) {
            const parent = byPid.get(current.ppid);
            if (parent === undefined || parent.pid <= 1 || seen.has(parent.pid)) return current.pid;
            if (owner.has(parent.pid) || this.isShell(parent.command)) return current.pid;
            seen.add(parent.pid);
            current = parent;
        }
    }

    private subtree(rootPid: number, children: Map<number, ProcessRowDto[]>): number[] {
        const pids: number[] = [];
        const pending = [rootPid];
        const seen = new Set<number>();
        while (pending.length > 0) {
            const pid = pending.pop() ?? 0;
            if (seen.has(pid)) continue;
            seen.add(pid);
            pids.push(pid);
            pending.push(...(children.get(pid) ?? []).map((r: ProcessRowDto): number => r.pid));
        }
        return pids;
    }

    private isShell(command: string): boolean {
        const first = command.trim().split(/\s+/)[0] ?? '';
        return SHELLS.has(this.base(first.replace(/^-/, '')));
    }

    // The words from the program on: env assignments, an interpreter and a package-manager wrapper dropped.
    private programWords(command: string): string[] {
        const words = command.trim().split(/\s+/).filter((w: string): boolean => w !== '');
        let at = 0;
        while (at < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[at])) at += 1;
        if (at < words.length && INTERPRETERS.has(this.base(words[at]))) at += 1;
        while (at < words.length && words[at].startsWith('-') && at > 0 && INTERPRETERS.has(this.base(words[at - 1]))) at += 1;
        if (at < words.length && RUNNERS.has(this.base(words[at]))) {
            at += 1;
            if (at < words.length && RUNNER_VERBS.has(words[at])) at += 1;
        }
        const rest = words.slice(at);
        if (rest.length > 0) rest[0] = this.base(rest[0]).replace(/\.(c|m)?js$/, '');
        return rest;
    }

    private namesBuildTarget(args: readonly string[]): boolean {
        for (let i = 0; i < args.length; i++) {
            const flag = ['-t', '--target', '--targets'].find((f: string): boolean => args[i] === f || args[i].startsWith(`${f}=`));
            if (flag === undefined) continue;
            const value = args[i] === flag ? (args[i + 1] ?? '') : args[i].slice(flag.length + 1);
            if (value.split(',').some((t: string): boolean => NX_BUILD_TARGETS.has(t.trim()))) return true;
        }
        return false;
    }

    private base(word: string): string {
        return word.split('/').pop() ?? word;
    }
}
