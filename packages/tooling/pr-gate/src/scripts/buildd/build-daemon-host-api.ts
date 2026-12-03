import { DaemonMessage } from './build-daemon-protocol';

/**
 * One open line to the other side of `~/.webpieces/buildd.sock` — a client's connection to the daemon, or
 * the daemon's end of one client. Messages in and out are the contract's typed messages; the line framing
 * and JSON live behind this.
 */
export abstract class DaemonConnection {
    abstract send(message: DaemonMessage): void;
    /** Every message that arrives from now on. Set once, before anything is sent. */
    abstract onMessage(handler: (message: DaemonMessage) => void): void;
    /** Called once when the other side goes away (or `close()` was called). */
    abstract onClose(handler: () => void): void;
    abstract close(): void;
}

/** The daemon's listening socket. */
export abstract class DaemonServer {
    abstract close(): void;
}

/**
 * THE build daemon's OS edge (#1495): the unix socket, starting a daemon process, and the desktop alert.
 * Production is `BuildDaemonHostClient`; a feature test binds an in-memory host whose `startDaemon` runs a
 * daemon IN the test process and whose sockets are pairs of in-memory connections — so the whole client +
 * daemon DAG runs with no real process, socket or sleep.
 */
export abstract class BuildDaemonHostApi {
    /** Connect to a listening daemon, or null when nothing listens at `socketPath`. Never throws. */
    abstract connect(socketPath: string): Promise<DaemonConnection | null>;

    /** Listen at `socketPath` (replacing a stale socket file). Throws when it cannot. */
    abstract listen(socketPath: string, onConnection: (connection: DaemonConnection) => void): Promise<DaemonServer>;

    /**
     * Launch `wp-buildd` of THIS release, detached, its output appended to `logPath`. '' when launched, else
     * why it could not be — the caller then fails the build rather than run it unqueued.
     */
    abstract startDaemon(logPath: string): string;

    /** A desktop alert that stays until dismissed, spawned detached so it never blocks. macOS only. */
    abstract alert(title: string, message: string): void;
}
