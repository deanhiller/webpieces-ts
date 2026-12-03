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

    /**
     * When the process that holds `pid` NOW was started (epoch ms), or null when the OS cannot say (#1483).
     * This is what tells a live build from a RECYCLED pid: a ledger row written before the process holding
     * its pid was even started cannot belong to it. Null must mean "unknown", never "dead" — callers fall
     * back to `isAlive` alone.
     */
    abstract processStartMs(pid: number): number | null;

    /** The node binary running this process (`process.execPath`) — what a build's `wp-<repo>` name links to. */
    abstract nodeExecPath(): string;

    /**
     * Make `linkPath` a HARD LINK of `existing` (#1483): left alone when it already is one (same inode),
     * replaced when it points at an older binary. Returns '' on success, else why it could not (EXDEV when
     * HOME and node are on different volumes, a read-only directory …). Never throws: a build whose process
     * could not be renamed still runs, as plain `node`.
     */
    abstract ensureHardLink(existing: string, linkPath: string): string;
}
new ProcessEdgeCopies().register(MachineApi);
