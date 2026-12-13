import * as fs from 'fs';
import * as path from 'path';
import { MachineApi } from '@webpieces/tooling-common';

/** One `ensureExecutableCopy` call the program made. Data only. */
export class ExecutableCopyCallDto {
    constructor(
        readonly existing: string,
        readonly linkPath: string,
    ) {}
}

/**
 * The feature-test {@link MachineApi}: a throwaway HOME the test owns (so `~/.webpieces` is a temp
 * directory, never the developer's), a fixed pid, and a process table the TEST edits — `kill(pid)` makes a
 * pid read as dead, which is how a spec stands in for a build that was SIGKILLed mid-run, and
 * `startedAt(pid, ms)` says when the process holding a pid NOW was started, which is how a spec stands in
 * for a pid the kernel recycled (#1483). A pid with no start time scripted reads as "unknown".
 *
 * The node binary is a fake path, and `ensureExecutableCopy` never links anything real: it records the call and
 * writes a placeholder file at the link path — or, after `failExecutableCopies(reason)`, returns that reason.
 *
 * The rest of the file system the linking reads outside HOME is SCRIPTED (#1513): `nodeAt(path)` says where
 * the node binary is, `resolves(path, real)` stands in for a symlink chain, and `dirHolds(dir, names)` for a
 * directory's listing. Symlinks the program makes are kept in memory (`symlinks`), and the test can stage one
 * with `symlinkAt`. `nodeStarts` records every binary it was asked about (`startChecks`) and answers ''
 * unless `failNodeStarts(reason)` was called.
 *
 * The terminal (#1516) is ABSENT by default — `askTerminal` answers null, as for a piped or agent-run command.
 * `terminalTypes(...lines)` makes it a terminal where the person types those lines in order (an exhausted
 * script reads as end of input, ''); `terminalPrompts` records every question asked.
 */
export class MockMachineApi extends MachineApi {
    private readonly dead = new Set<number>();
    private readonly starts = new Map<number, number>();
    private ownPid = 4242;
    private linkFailure = '';
    private symlinkFailure = '';
    private startFailure = '';
    private identity = 'mock-runtime-v1';
    private references: string | null = '';
    private sessionPid: number | null = 4242;
    private execPath = '/opt/mock-node/bin/node';
    private readonly realPaths = new Map<string, string>();
    private readonly listings = new Map<string, string[]>();
    readonly executableCopies: ExecutableCopyCallDto[] = [];
    /** Every symlink in the mocked file system: link path → target. */
    readonly symlinks = new Map<string, string>();
    /** Every binary `nodeStarts` was asked about, in order. */
    readonly startChecks: string[] = [];
    /** Every question `askTerminal` put to the terminal, in order (#1516). */
    readonly terminalPrompts: string[] = [];
    // null = no terminal (the default: a spec, like an agent, has none); else the lines typed, in order.
    private terminalAnswers: string[] | null = null;

    constructor(private readonly home: string) {
        super();
    }

    setPid(pid: number): this {
        this.ownPid = pid;
        return this;
    }

    /** From now on `pid` is a process that no longer exists. */
    kill(pid: number): this {
        this.dead.add(pid);
        return this;
    }

    /** The process holding `pid` was started at `ms` (epoch). */
    startedAt(pid: number, ms: number): this {
        this.starts.set(pid, ms);
        return this;
    }

    /** Every `ensureExecutableCopy` from now on fails with `reason` (e.g. EXDEV). */
    failExecutableCopies(reason: string): this {
        this.linkFailure = reason;
        return this;
    }

    /** The node binary running this process is `execPath` (default `/opt/mock-node/bin/node`). */
    nodeAt(execPath: string): this {
        this.execPath = execPath;
        return this;
    }

    /** `file` is a symlink chain that resolves to `real`. */
    resolves(file: string, real: string): this {
        this.realPaths.set(file, real);
        return this;
    }

    /** `dir` exists and lists exactly `names`. */
    dirHolds(dir: string, names: string[]): this {
        this.listings.set(dir, names);
        return this;
    }

    /** Stage an existing symlink at `linkPath` pointing at `target`. */
    symlinkAt(linkPath: string, target: string): this {
        this.symlinks.set(linkPath, target);
        return this;
    }

    /** Every `replaceSymlink` from now on fails with `reason` (e.g. EACCES). */
    failSymlinks(reason: string): this {
        this.symlinkFailure = reason;
        return this;
    }

    /** Every copied node from now on fails to start, saying `reason` (e.g. a dyld "Library not loaded"). */
    failNodeStarts(reason: string): this {
        this.startFailure = reason;
        return this;
    }

    /** stdin is a terminal, and the person types `lines` in answer to successive questions. */
    terminalTypes(...lines: string[]): this {
        this.terminalAnswers = [...lines];
        return this;
    }

    override homeDir(): string {
        return this.home;
    }

    override pid(): number {
        return this.ownPid;
    }

    override isAlive(pid: number): boolean {
        return !this.dead.has(pid);
    }

    override processStartMs(pid: number): number | null {
        return this.starts.get(pid) ?? null;
    }

    override nodeExecPath(): string {
        return this.execPath;
    }

    runtimeIdentity(identity: string): this {
        this.identity = identity;
        return this;
    }

    referencesNow(references: string | null): this {
        this.references = references;
        return this;
    }

    sessionOwner(pid: number | null): this {
        this.sessionPid = pid;
        return this;
    }

    override executableIdentity(_existing: string): string {
        return this.identity;
    }

    override agentSessionPid(): number | null {
        return this.sessionPid;
    }

    override referencedPaths(candidates: readonly string[]): string[] | null {
        const references = this.references;
        return references === null
            ? null
            : candidates.filter((candidate: string): boolean => references.includes(candidate));
    }

    override ensureExecutableCopy(
        existing: string,
        linkPath: string,
        expectedIdentity: string,
    ): string {
        this.executableCopies.push(new ExecutableCopyCallDto(existing, linkPath));
        if (expectedIdentity !== this.identity) return 'runtime changed before copying';
        if (this.linkFailure !== '') return this.linkFailure;
        fs.mkdirSync(path.dirname(linkPath), { recursive: true });
        if (!fs.existsSync(linkPath))
            fs.writeFileSync(linkPath, `independent copy of ${existing}\n`);
        return '';
    }

    override realPath(file: string): string {
        return this.realPaths.get(file) ?? file;
    }

    override listDir(dir: string): string[] {
        return this.listings.get(dir) ?? [];
    }

    override pathExists(file: string): boolean {
        return this.symlinks.has(file) || this.listings.has(file) || fs.existsSync(file);
    }

    override readSymlink(file: string): string | null {
        return this.symlinks.get(file) ?? null;
    }

    override replaceSymlink(target: string, linkPath: string): string {
        if (this.symlinkFailure !== '') return this.symlinkFailure;
        this.symlinks.set(linkPath, target);
        return '';
    }

    override nodeStarts(binary: string): string {
        this.startChecks.push(binary);
        return this.startFailure;
    }

    override askTerminal(prompt: string): Promise<string | null> {
        this.terminalPrompts.push(prompt);
        if (this.terminalAnswers === null) return Promise.resolve(null);
        return Promise.resolve(this.terminalAnswers.shift() ?? '');
    }
}
