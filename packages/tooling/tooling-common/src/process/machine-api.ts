import { ProcessEdgeCopies } from './process-edge-copies';

/**
 * THE machine edge (#1474): the three facts about the computer that machine-wide build coordination reads —
 * whose home directory holds `~/.webpieces`, which process this is, and whether another process is still
 * alive. Production answers from node and the kernel (`MachineClient`); a feature test binds
 * `MockMachineApi` from `@webpieces/tooling-testkit`, so a spec never reads or writes the developer's real
 * `~/.webpieces`, and a "killed build" is a pid the TEST marks dead rather than a process it has to kill.
 */
export abstract class MachineApi {
    constructor() {
        new ProcessEdgeCopies().refuseUnbound(new.target, MachineApi);
    }

    /** The user's home directory — the parent of `~/.webpieces`. */
    abstract homeDir(): string;

    /** This process's pid, as written into machine-wide ledger and queue rows. */
    abstract pid(): number;

    /**
     * Is `pid` still addressable? Being wrong in the "alive" direction costs one extra wait; being wrong
     * the other way lets a build start past the limit — so only a provable death answers false.
     */
    abstract isAlive(pid: number): boolean;
}
new ProcessEdgeCopies().register(MachineApi);
