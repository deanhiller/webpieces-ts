import { ProcessEdgeCopies } from './process-edge-copies';

/**
 * THE machine edge (#1474): the facts about the computer that machine-wide build coordination reads —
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

    /** The executable running this process, including an already named runtime. */
    abstract nodeExecPath(): string;

    /** SHA-256 of executable bytes and permission bits; throws if the source cannot be read. */
    abstract executableIdentity(existing: string): string;

    /**
     * Publish expectedIdentity as an independent copy/COW clone, never a hard/symlink. Reuse only matching bytes/mode on a
     * single-link regular inode. Stage privately, fsync and rename atomically; never execute staging or
     * modify an existing inode. Returns '' or a truthful failure; never throws.
     */
    abstract ensureExecutableCopy(
        existing: string,
        copyPath: string,
        expectedIdentity: string,
    ): string;

    /** Nearest Claude agent ancestor for the session hook, or null when it cannot be established. */
    abstract agentSessionPid(): number | null;

    /**
     * Which candidate cache paths current-user processes reference in arguments/environments or executable
     * mappings. Returns only matching paths, never raw environments. Null means incomplete/unreadable
     * inspection, never proof of inactivity.
     */
    abstract referencedPaths(candidates: readonly string[]): string[] | null;

    /**
     * `file` with every symlink resolved (#1513) — Homebrew's `/opt/homebrew/bin/node` is a symlink into
     * `Cellar`, and the `lib` a split node loads sits beside the REAL file. `file` itself when it cannot be
     * resolved. Never throws.
     */
    abstract realPath(file: string): string;

    /** The entry names in `dir`, or `[]` when it is missing or unreadable. Never throws. */
    abstract listDir(dir: string): string[];

    /** Does anything exist at `file` — a dangling symlink included? Never throws. */
    abstract pathExists(file: string): boolean;

    /** The target `file` points at when it is a symlink, else null (missing, or not a symlink). Never throws. */
    abstract readSymlink(file: string): string | null;

    /**
     * Make `linkPath` a SYMLINK to `target` (#1513), replacing an existing symlink in one atomic rename so a
     * process loading through it never sees it missing. Returns '' on success, else why it could not. Never
     * throws.
     */
    abstract replaceSymlink(target: string, linkPath: string): string;

    /**
     * Does the node binary at `binary` start (`<binary> -e 0`)? Returns '' when it exits 0, else one line
     * saying why not — a dyld "Library not loaded" when a split node's `lib` is not where it looks (#1513).
     * Never throws.
     */
    abstract nodeStarts(binary: string): string;

    /**
     * Ask the person at this process's terminal one question (#1516) and return the line they typed, or null
     * when stdin is NOT a terminal — a piped, scripted or agent-run command, where nobody can answer. End of
     * input before a line is ''. This is how `--priority EMERGENCY` asks "are you a human?"; a feature test
     * scripts the answer (or the absence of a terminal) on `MockMachineApi`, so no spec ever reads real stdin.
     */
    abstract askTerminal(prompt: string): Promise<string | null>;
}
new ProcessEdgeCopies().register(MachineApi);
