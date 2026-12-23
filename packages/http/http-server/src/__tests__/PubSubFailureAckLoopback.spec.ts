import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import { createServer, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';
import { injectable } from 'inversify';
import {
    ApiBadRequestError,
    ApiConnectionError,
    ApiDependencyError,
    ApiDependencyTimeoutError,
    ApiDownstreamBugError,
    ApiImplementationBugError,
    ApiMethodInfo,
    ApiRegistry,
    CallScope,
    QueueCallerAnswer,
    QueueRetryClassifier,
    ApiNotImplementedError,
    ApiPath,
    ApiRetriesExhaustedError,
    ApiUnavailableError,
    AuthorizationType,
    CLOUDTASKS,
    CRON,
    Endpoint,
    HeaderRegistry,
    LogManager,
    Logger,
    LoggerFactory,
    POST,
    PubSub,
    RPC,
    Rpc,
    WRITE,
    WpAuthPublic,
    WpAuthorization,
} from '@webpieces/core-util';
import { WebpiecesRouterFactory } from '@webpieces/http-routing';
import { WebpiecesExpressRouter } from '../WebpiecesExpressRouter';

/**
 * Issue #1566: a `@PubSub` endpoint's caller (Cloud Tasks, Cloud Scheduler) retries ANY non-2xx, so
 * a BUG is acked with 200 — still logged as a failure — while a TRANSIENT failure keeps its real
 * status so the caller's own retry configuration applies. An `@Rpc` endpoint is unchanged.
 *
 * Driven through a real Express server and a real HTTP request: the status is a property of the
 * bytes on the socket, so that is where it is asserted.
 */

class TaskDto {
    constructor(public readonly value: string) {}
}

/** What the next controller call throws. Shared by every controller below. */
class Failure {
    static next: Error = new Error('unset');
}

/** Records every log line, so a spec can assert the acked failure is STILL reported. */
class CapturingLoggerFactory implements LoggerFactory {
    readonly lines: string[] = [];
    getLogger(_name: string): Logger {
        const record = (message: string): void => {
            this.lines.push(message);
        };
        return { trace: record, debug: record, info: record, warn: record, error: record };
    }
    failLine(): string | undefined {
        return this.lines.find((line: string) => line.includes('[API-server-resp-FAIL]'));
    }
}

@PubSub()
@ApiPath('/tasks')
abstract class WorkTaskApi {
    @WpAuthPublic('Test fixture')
    @WpAuthorization({ authType: AuthorizationType.ANONYMOUS, reason: 'Test fixture' })
    @Endpoint(POST, '/work', WRITE, CLOUDTASKS)
    work(_request: TaskDto): Promise<void> {
        throw new Error('contract');
    }

    @WpAuthPublic('Test fixture')
    @WpAuthorization({ authType: AuthorizationType.ANONYMOUS, reason: 'Test fixture' })
    @Endpoint(POST, '/nightly', WRITE, CRON)
    nightly(_request: TaskDto): Promise<void> {
        throw new Error('contract');
    }
}

@injectable()
class WorkTaskController extends WorkTaskApi {
    override async work(_request: TaskDto): Promise<void> {
        throw Failure.next;
    }
    override async nightly(_request: TaskDto): Promise<void> {
        throw Failure.next;
    }
}

@Rpc()
@ApiPath('/rpc')
abstract class WorkRpcApi {
    @WpAuthPublic('Test fixture')
    @WpAuthorization({ authType: AuthorizationType.ANONYMOUS, reason: 'Test fixture' })
    @Endpoint(POST, '/work', WRITE, RPC)
    work(_request: TaskDto): Promise<TaskDto> {
        throw new Error('contract');
    }
}

@injectable()
class WorkRpcController extends WorkRpcApi {
    override async work(_request: TaskDto): Promise<TaskDto> {
        throw Failure.next;
    }
}

class LoopbackApp {
    server?: Server;
    url = '';

    async boot(): Promise<void> {
        const router = await WebpiecesRouterFactory.create({ appBindings: [] });
        router.addRoutes(WorkTaskApi, WorkTaskController);
        router.addRoutes(WorkRpcApi, WorkRpcController);
        const app = express();
        new WebpiecesExpressRouter(router).bindExpress(app);
        this.server = createServer(app);
        await new Promise<void>((resolve: () => void) => this.server!.listen(0, '127.0.0.1', resolve));
        this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    }

    /** POST `path` with the controller primed to throw `failure`; returns the HTTP status. */
    async statusFor(path: string, failure: Error): Promise<number> {
        Failure.next = failure;
        const response = await fetch(this.url + path, {
            method: 'POST',
            headers: new Headers({ 'content-type': 'application/json' }),
            body: JSON.stringify(new TaskDto('x')),
        });
        await response.text();
        return response.status;
    }

    async close(): Promise<void> {
        if (!this.server) return;
        this.server.closeAllConnections();
        await new Promise<void>((resolve: () => void) => this.server!.close(() => resolve()));
    }
}

const app = new LoopbackApp();
const capturing = new CapturingLoggerFactory();

beforeAll(async () => {
    HeaderRegistry.configure([], true);
    LogManager.setFactory(capturing);
    await app.boot();
});
afterAll(async () => app.close());
beforeEach(() => {
    capturing.lines.length = 0;
    ApiRegistry.resetForTests();
});

/** A client policy (issue #1573): the queue retries one error type, defers on everything else. */
class RetryThisType implements QueueRetryClassifier {
    // webpieces-disable no-any-unknown -- an error CLASS used only for an instanceof test
    constructor(private readonly type: abstract new (...args: never[]) => Error) {}
    shouldQueueRetry(error: Error, _methodInfo: ApiMethodInfo): boolean | undefined {
        return error instanceof this.type ? true : undefined;
    }
}

/** A client policy that never lets the queue retry. */
class AckEverything implements QueueRetryClassifier {
    shouldQueueRetry(_error: Error, _methodInfo: ApiMethodInfo): boolean {
        return false;
    }
}

describe('@PubSub CLOUDTASKS endpoint: bugs are acked, transient failures keep their status', () => {
    it('a plain Error (implementation bug) answers 200 and is still logged as a failure', async () => {
        expect(await app.statusFor('/tasks/work', new Error('boom in handler'))).toBe(200);
        expect(capturing.failLine()).toContain('boom in handler');
    });

    it('a downstream dependency defect (566) answers 200 and is still logged as a failure', async () => {
        expect(await app.statusFor('/tasks/work', new ApiDependencyError('downstream broke'))).toBe(200);
        expect(capturing.failLine()).toBeDefined();
    });

    it('a downstream bug (ApiDownstreamBugError, 566) and our own bug (500) answer 200', async () => {
        expect(await app.statusFor('/tasks/work', new ApiDownstreamBugError('peer bug'))).toBe(200);
        expect(await app.statusFor('/tasks/work', new ApiImplementationBugError('our bug'))).toBe(200);
    });

    it('a 501 and a 400 validation failure answer 200', async () => {
        expect(await app.statusFor('/tasks/work', new ApiNotImplementedError('later'))).toBe(200);
        expect(await app.statusFor('/tasks/work', new ApiBadRequestError('bad field'))).toBe(200);
    });

    it('a server-side connection failure keeps 502, so the queue retries it', async () => {
        expect(await app.statusFor('/tasks/work', new ApiConnectionError('refused'))).toBe(502);
    });

    it('503 and 504 pass through unchanged', async () => {
        expect(await app.statusFor('/tasks/work', new ApiUnavailableError('down'))).toBe(503);
        expect(await app.statusFor('/tasks/work', new ApiDependencyTimeoutError('slow'))).toBe(504);
    });

    it('retries-exhausted keeps its status: a transient failure an inner layer gave up on', async () => {
        const status = await app.statusFor(
            '/tasks/work',
            new ApiRetriesExhaustedError(3, new ApiUnavailableError('down')),
        );
        expect(status).toBe(502);
    });
});

describe('@PubSub CRON endpoint behaves exactly like CLOUDTASKS', () => {
    it('a bug answers 200 and is still logged; a transient failure keeps its status', async () => {
        expect(await app.statusFor('/tasks/nightly', new Error('cron bug'))).toBe(200);
        expect(capturing.failLine()).toContain('cron bug');
        expect(await app.statusFor('/tasks/nightly', new ApiUnavailableError('down'))).toBe(503);
    });
});

describe('the queue-retry verdict is the client\'s, on its own ladder (#1573)', () => {
    it('a client registering a QueueRetryClassifier makes the queue retry an error the default acks', async () => {
        ApiRegistry.setQueueRetryClassifier(
            new RetryThisType(ApiDependencyError),
            CallScope.method(WorkTaskApi, 'work'),
        );
        expect(await app.statusFor('/tasks/work', new ApiDependencyError('busy, retry later'))).toBe(566);
        // Scoped to that method: the CRON method still acks it.
        expect(await app.statusFor('/tasks/nightly', new ApiDependencyError('busy'))).toBe(200);
    });

    it('QueueCallerAnswer.wouldRetry gives specs the same answer the real edge sends', async () => {
        const cases: Error[] = [
            new Error('bug'),
            new ApiDownstreamBugError('peer bug'),
            new ApiUnavailableError('down'),
            new ApiRetriesExhaustedError(2, new ApiUnavailableError('down')),
            new ApiBadRequestError('bad field'),
        ];
        for (const failure of cases) {
            const status = await app.statusFor('/tasks/work', failure);
            const queueRetries = status < 200 || status >= 300;
            expect(QueueCallerAnswer.wouldRetry(failure, WorkTaskApi, 'work'), failure.name).toBe(
                queueRetries,
            );
        }
    });

    it('an @Rpc route never consults the queue-retry ladder', async () => {
        ApiRegistry.setQueueRetryClassifier(new AckEverything(), CallScope.all());
        // The same policy acks a transient failure on the @PubSub route ...
        expect(await app.statusFor('/tasks/work', new ApiUnavailableError('down'))).toBe(200);
        // ... and the @Rpc route keeps every real status.
        expect(await app.statusFor('/rpc/work', new ApiUnavailableError('down'))).toBe(503);
        expect(await app.statusFor('/rpc/work', new ApiBadRequestError('bad field'))).toBe(400);
        expect(await app.statusFor('/rpc/work', new ApiDownstreamBugError('peer bug'))).toBe(566);
    });
});

describe('@Rpc endpoint is unchanged', () => {
    it('the same failures keep their real status', async () => {
        expect(await app.statusFor('/rpc/work', new Error('boom'))).toBe(500);
        expect(await app.statusFor('/rpc/work', new ApiDependencyError('downstream broke'))).toBe(566);
        expect(await app.statusFor('/rpc/work', new ApiBadRequestError('bad field'))).toBe(400);
        expect(await app.statusFor('/rpc/work', new ApiConnectionError('refused'))).toBe(502);
        expect(await app.statusFor('/rpc/work', new ApiUnavailableError('down'))).toBe(503);
    });
});
