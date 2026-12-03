import * as fs from 'fs';
import * as path from 'path';
import { MachineApi } from '@webpieces/tooling-common';

/** One `ensureHardLink` call the program made. Data only. */
export class HardLinkCallDto {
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
 * The node binary is a fake path, and `ensureHardLink` never links anything real: it records the call and
 * writes a placeholder file at the link path — or, after `failHardLinks(reason)`, returns that reason.
 */
export class MockMachineApi extends MachineApi {
    private readonly dead = new Set<number>();
    private readonly starts = new Map<number, number>();
    private ownPid = 4242;
    private linkFailure = '';
    readonly hardLinks: HardLinkCallDto[] = [];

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

    /** Every `ensureHardLink` from now on fails with `reason` (e.g. EXDEV). */
    failHardLinks(reason: string): this {
        this.linkFailure = reason;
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
        return '/opt/mock-node/bin/node';
    }

    override ensureHardLink(existing: string, linkPath: string): string {
        this.hardLinks.push(new HardLinkCallDto(existing, linkPath));
        if (this.linkFailure !== '') return this.linkFailure;
        fs.mkdirSync(path.dirname(linkPath), { recursive: true });
        fs.writeFileSync(linkPath, `hard link of ${existing}\n`);
        return '';
    }
}
