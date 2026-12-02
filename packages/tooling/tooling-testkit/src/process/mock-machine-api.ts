import { MachineApi } from '@webpieces/tooling-common';

/**
 * The feature-test {@link MachineApi}: a throwaway HOME the test owns (so `~/.webpieces` is a temp
 * directory, never the developer's), a fixed pid, and a process table the TEST edits — `kill(pid)` makes a
 * pid read as dead, which is how a spec stands in for a build that was SIGKILLed mid-run.
 */
export class MockMachineApi extends MachineApi {
    private readonly dead = new Set<number>();
    private ownPid = 4242;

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

    override homeDir(): string {
        return this.home;
    }

    override pid(): number {
        return this.ownPid;
    }

    override isAlive(pid: number): boolean {
        return !this.dead.has(pid);
    }
}
