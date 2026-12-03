import { spawn } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { injectable, bindingScopeValues } from 'inversify';
import { toError } from '@webpieces/tooling-common/to-error';

import { BuildDaemonHostApi, DaemonConnection, DaemonServer } from './build-daemon-host-api';
import { DaemonCodec, DaemonMessage } from './build-daemon-protocol';

/** The compiled daemon entry point, beside the other `wp-*` bins: `src/scripts/wp-buildd.js`. */
const DAEMON_ENTRY = path.join(__dirname, '..', 'wp-buildd.js');

/** A unix-socket connection speaking the contract's JSON lines. */
class SocketConnection extends DaemonConnection {
    private readonly codec = new DaemonCodec();
    private buffer = '';
    private handler: (message: DaemonMessage) => void = (): void => undefined;
    private closed: () => void = (): void => undefined;
    private ended = false;

    constructor(private readonly socket: net.Socket) {
        super();
        socket.setEncoding('utf8');
        socket.on('data', (chunk: string): void => this.receive(chunk));
        socket.on('close', (): void => this.end());
        socket.on('error', (): void => this.end());
    }

    override send(message: DaemonMessage): void {
        if (!this.ended) this.socket.write(this.codec.encode(message));
    }

    override onMessage(handler: (message: DaemonMessage) => void): void {
        this.handler = handler;
    }

    override onClose(handler: () => void): void {
        this.closed = handler;
    }

    override close(): void {
        this.socket.end();
        this.socket.destroy();
        this.end();
    }

    private receive(chunk: string): void {
        this.buffer += chunk;
        let newline = this.buffer.indexOf('\n');
        while (newline !== -1) {
            const line = this.buffer.slice(0, newline);
            this.buffer = this.buffer.slice(newline + 1);
            const message = this.codec.decode(line);
            if (message !== null) this.handler(message);
            newline = this.buffer.indexOf('\n');
        }
    }

    private end(): void {
        if (this.ended) return;
        this.ended = true;
        this.closed();
    }
}

class SocketServer extends DaemonServer {
    constructor(private readonly server: net.Server, private readonly socketPath: string) {
        super();
    }

    override close(): void {
        this.server.close();
        fs.rmSync(this.socketPath, { force: true });
    }
}

/** The production {@link BuildDaemonHostApi}: node's `net` unix sockets, a detached spawn, and `osascript`. */
@injectable(bindingScopeValues.Singleton)
export class BuildDaemonHostClient extends BuildDaemonHostApi {
    override connect(socketPath: string): Promise<DaemonConnection | null> {
        return new Promise<DaemonConnection | null>((resolve: (c: DaemonConnection | null) => void): void => {
            const socket = net.createConnection(socketPath);
            const fail = (): void => resolve(null);
            socket.once('error', fail);
            socket.once('connect', (): void => {
                socket.off('error', fail);
                resolve(new SocketConnection(socket));
            });
        });
    }

    override listen(socketPath: string, onConnection: (connection: DaemonConnection) => void): Promise<DaemonServer> {
        // Only the lock holder listens, so a socket file already here is a crashed daemon's leftover.
        fs.rmSync(socketPath, { force: true });
        return new Promise<DaemonServer>((resolve: (s: DaemonServer) => void, reject: (e: Error) => void): void => {
            const server = net.createServer((socket: net.Socket): void => onConnection(new SocketConnection(socket)));
            server.once('error', (err: Error): void => reject(toError(err)));
            server.listen(socketPath, (): void => {
                fs.chmodSync(socketPath, 0o600);
                resolve(new SocketServer(server, socketPath));
            });
        });
    }

    override startDaemon(logPath: string): string {
        if (!fs.existsSync(DAEMON_ENTRY)) return `the daemon entry point ${DAEMON_ENTRY} does not exist`;
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
        try {
            fs.mkdirSync(path.dirname(logPath), { recursive: true });
            const fd = fs.openSync(logPath, 'a');
            const child = spawn(process.execPath, [DAEMON_ENTRY], { detached: true, stdio: ['ignore', fd, fd] });
            child.unref();
            fs.closeSync(fd);
            return '';
            // webpieces-disable catch-must-propagate -- the caller turns this answer into the build's one failure
        } catch (err: unknown) {
            const error = toError(err);
            return error.message;
        }
    }

    override alert(title: string, message: string): void {
        if (process.platform !== 'darwin') return;
        const script = [
            'on run argv',
            'set r to display alert (item 1 of argv) message (item 2 of argv) buttons {"Dismiss", "Open Activity Monitor"}',
            'if button returned of r is "Open Activity Monitor" then tell application "Activity Monitor" to activate',
            'end run',
        ];
        const args = script.flatMap((line: string): string[] => ['-e', line]);
        const child = spawn('osascript', [...args, title, message], { detached: true, stdio: 'ignore' });
        child.on('error', (): void => undefined);
        child.unref();
    }
}
