import { Container } from 'inversify';

import { BuildDaemon } from '../scripts/buildd/build-daemon';
import { BuildDaemonVersion } from '../scripts/buildd/build-daemon-client';
import { BuildDaemonHostApi, DaemonConnection, DaemonServer } from '../scripts/buildd/build-daemon-host-api';
import { DaemonCodec, DaemonMessage } from '../scripts/buildd/build-daemon-protocol';

/**
 * One end of an in-memory socket. Every message goes through the REAL codec (JSON line out, decode in), and
 * is delivered on a later microtask — the same "never re-entrant" shape a socket has. Closing either end
 * closes both, and each end's `onClose` fires once.
 */
export class MemoryConnection extends DaemonConnection {
    peer: MemoryConnection | null = null;
    /** Every line this end sent, raw — what a contract test asserts on. */
    readonly sentLines: string[] = [];
    private readonly codec = new DaemonCodec();
    private handler: (message: DaemonMessage) => void = (): void => undefined;
    private closedHandler: () => void = (): void => undefined;
    private ended = false;

    override send(message: DaemonMessage): void {
        if (this.ended) return;
        const line = this.codec.encode(message);
        this.sentLines.push(line);
        const peer = this.peer;
        queueMicrotask((): void => peer?.receive(line));
    }

    /** Deliver a raw line, as if another release wrote it. */
    receive(line: string): void {
        if (this.ended) return;
        const message = this.codec.decode(line.trimEnd());
        if (message !== null) this.handler(message);
    }

    override onMessage(handler: (message: DaemonMessage) => void): void {
        this.handler = handler;
    }

    override onClose(handler: () => void): void {
        this.closedHandler = handler;
    }

    override close(): void {
        this.end();
        const peer = this.peer;
        queueMicrotask((): void => peer?.end());
    }

    isClosed(): boolean {
        return this.ended;
    }

    private end(): void {
        if (this.ended) return;
        this.ended = true;
        queueMicrotask((): void => this.closedHandler());
    }
}

class MemoryServer extends DaemonServer {
    constructor(private readonly host: MockBuildDaemonHost, private readonly socketPath: string) {
        super();
    }

    override close(): void {
        this.host.unlisten(this.socketPath);
    }
}

/** A desktop alert the daemon raised. Data-only. */
export class RaisedAlert {
    constructor(readonly title: string, readonly message: string) {}
}

/**
 * The feature-test {@link BuildDaemonHostApi}: sockets are pairs of {@link MemoryConnection}s, and
 * `startDaemon` runs a REAL `BuildDaemon` from the same container IN this process — of the version the test
 * says (`nextDaemonVersion`, else the client's own). So client + daemon run end to end with no process, no
 * socket file and no sleep; the daemon's clock is the test's `MockTimerApi`.
 */
export class MockBuildDaemonHost extends BuildDaemonHostApi {
    readonly alerts: RaisedAlert[] = [];
    /** Why each daemon this host started stopped (or refused to start), in order. */
    readonly stops: string[] = [];
    readonly startedVersions: string[] = [];
    /** Every client-side end handed out by `connect`, in order. */
    readonly clientEnds: MemoryConnection[] = [];
    /** The version the next `startDaemon` runs as; null → the client's own `BuildDaemonVersion`. */
    nextDaemonVersion: string | null = null;
    /** What `startDaemon` answers; '' starts one. */
    launchFailure = '';
    private readonly listeners = new Map<string, (connection: DaemonConnection) => void>();
    private pendingStart: Promise<void> | null = null;
    private listening: () => void = (): void => undefined;

    constructor(private readonly container: Container) {
        super();
    }

    override async connect(socketPath: string): Promise<DaemonConnection | null> {
        // A daemon still starting is awaited only when NOTHING listens yet — while an older one listens (a
        // takeover), connecting reaches it, exactly as the real socket would until the new one binds.
        if (this.pendingStart !== null && !this.listeners.has(socketPath)) {
            await this.pendingStart;
            this.pendingStart = null;
        }
        const onConnection = this.listeners.get(socketPath);
        if (onConnection === undefined) return null;
        const client = new MemoryConnection();
        const server = new MemoryConnection();
        client.peer = server;
        server.peer = client;
        this.clientEnds.push(client);
        onConnection(server);
        return client;
    }

    override listen(socketPath: string, onConnection: (connection: DaemonConnection) => void): Promise<DaemonServer> {
        this.listeners.set(socketPath, onConnection);
        this.listening();
        return Promise.resolve(new MemoryServer(this, socketPath));
    }

    unlisten(socketPath: string): void {
        this.listeners.delete(socketPath);
    }

    isListening(socketPath: string): boolean {
        return this.listeners.has(socketPath);
    }

    override startDaemon(logPath: string): string {
        void logPath;
        if (this.launchFailure !== '') return this.launchFailure;
        const version = this.nextDaemonVersion ?? this.container.get(BuildDaemonVersion).current();
        this.startedVersions.push(version);
        this.pendingStart = new Promise<void>((resolve: () => void): void => {
            this.listening = resolve;
        });
        const resolveStart = this.listening;
        void this.container.get(BuildDaemon).run(version).then((reason: string): void => {
            this.stops.push(reason);
            resolveStart();
        });
        return '';
    }

    override alert(title: string, message: string): void {
        this.alerts.push(new RaisedAlert(title, message));
    }
}

/** A `BuildDaemonVersion` that answers what the test says — the release a client (or daemon) "runs". */
export class FixedDaemonVersion extends BuildDaemonVersion {
    version = '';

    override current(): string {
        return this.version;
    }
}
