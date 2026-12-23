import {
    WpAuthorization,
    AuthorizationType,
    WpAuth,
    jwt as jwtAuth,
    ClientRole,
    ApiRegistry,
    CallScope,
} from '@webpieces/core-util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IpcClientFactory, IpcServerFactory } from '@webpieces/ipc-bridge';
import {
    ApiError,
    ApiBadGatewayError,
    ApiConnectionError,
    ApiBadRequestError,
    ApiDependencyError,
    ApiDownstreamBugError,
    ApiUnavailableError,
    ApiEndpointNotFoundError,
    ApiImplementationBugError,
    ApiEndUserError,
} from '@webpieces/core-util/errors';
import {
    ApiCallContext,
    IpcCallContext,
    IpcConnection,
    IpcConnectionOptions,
    IpcTransportError,
    IpcLogging,
    IpcRequest,
    IpcTransport,
    WpInternal,
    WpIpcEndpoint,
    MaskLog,
    getIpcMaskSpec,
    ApiCallTimeoutError,
} from '@webpieces/core-util/ipc';
import {
    ApiMethodInfo,
    ApiPath,
    CallOutcome,
    ClientRegistry,
    Endpoint,
    ErrorClassifier,
    POST,
    RPC,
    WRITE,
} from '@webpieces/core-util';
import type { AnyUntrustedContextKey } from '@webpieces/core-util';

class Value {
    constructor(readonly value: string) {}
}
@WpInternal('stable-api')
abstract class TestApi {
    @MaskLog({ value: 'full' })
    @WpIpcEndpoint('echo-v1')
    echo(_request: Value): Promise<Value> {
        throw new Error('contract only');
    }

    @WpIpcEndpoint('notify-v1', { kind: 'notification' })
    notify(_request: Value): Promise<void> {
        throw new Error('contract only');
    }
}
class MemoryTransport implements IpcTransport {
    peer!: MemoryTransport;
    listener?: (message: string) => void;
    closed?: (error: Error) => void;
    failed?: (error: Error) => void;
    sends: string[] = [];
    sendError?: Error;
    drop = false;
    async send(message: string): Promise<void> {
        if (this.sendError) throw this.sendError;
        this.sends.push(message);
        if (!this.drop) this.peer.listener?.(message);
    }
    subscribe(
        receive: (message: string) => void,
        failed: (error: Error) => void,
        closed: (error: Error) => void,
    ): () => void {
        this.listener = receive;
        this.failed = failed;
        this.closed = closed;
        return () => {
            this.listener = undefined;
        };
    }
    close(): void {
        this.peer.closed?.(new Error('Closed'));
    }
}
class CallLogging implements ApiCallContext {
    isActive(): boolean {
        return true;
    }
    set(_key: AnyUntrustedContextKey, _value: unknown): void {}
    remove(_key: AnyUntrustedContextKey): void {}
}
class Logging implements IpcLogging {
    calls: IpcCallContext[] = [];
    context(call: IpcCallContext): ApiCallContext {
        this.calls.push(call);
        return new CallLogging();
    }
}
class Pair {
    readonly a = new MemoryTransport();
    readonly b = new MemoryTransport();
    readonly errors: Error[] = [];
    readonly logging = new Logging();
    readonly left: IpcConnection;
    readonly right: IpcConnection;
    readonly server: IpcServerFactory;
    readonly reverse: IpcServerFactory;
    readonly clients: IpcClientFactory;
    private serial = 0;
    constructor(
        controller: TestApi = new EchoController(),
        settlementHistoryLimit = 100,
        reverseController: TestApi = new EchoController(),
    ) {
        this.a.peer = this.b;
        this.b.peer = this.a;
        const options = new IpcConnectionOptions(
            10,
            () => `call-${++this.serial}`,
            {
                schedule: (callback, delay) => {
                    const timer = setTimeout(callback, delay);
                    return () => clearTimeout(timer);
                },
            },
            { report: (error: Error) => this.errors.push(error) },
            1_000_000,
            settlementHistoryLimit,
            'document-generation-7',
        );
        this.left = new IpcConnection(this.a, options);
        this.right = new IpcConnection(this.b, options);
        this.server = new IpcServerFactory(this.logging);
        this.reverse = new IpcServerFactory(this.logging);
        this.server.create(TestApi, controller);
        this.reverse.create(TestApi, reverseController);
        this.right.setHandler(this.server.handle);
        this.left.setHandler(this.reverse.handle);
        this.clients = new IpcClientFactory(this.left, this.logging, ClientRole.END_USER_CLIENT);
    }
}
class EchoController extends TestApi {
    async echo(request: Value): Promise<Value> {
        return new Value(request.value);
    }
    async notify(_request: Value): Promise<void> {}
}

/** Records every call it judges; answers one verdict for an IPC deadline, defers everything else. */
class RecordingClassifier implements ErrorClassifier {
    readonly seen: ApiMethodInfo[] = [];
    classify(error: Error, methodInfo: ApiMethodInfo): CallOutcome | undefined {
        this.seen.push(methodInfo);
        return error instanceof ApiCallTimeoutError ? CallOutcome.TRANSIENT_FAILURE : undefined;
    }
}

afterEach(() => {
    vi.useRealTimers();
    ClientRegistry.resetForTests();
    ApiRegistry.resetForTests();
});
describe('portable IPC JSON boundary', () => {
    it('requires internal contracts and rejects HTTP/IPC mixtures', () => {
        @ApiPath('/http')
        abstract class HttpApi {
            @WpAuth([jwtAuth()])
            @WpAuthorization({ authType: AuthorizationType.ROLES, roles: ['admin'] })
            @Endpoint(POST, '/call', WRITE, RPC)
            call(_request: Value): Promise<Value> {
                throw new Error('contract only');
            }
        }
        const pair = new Pair();
        expect(() => pair.clients.createClient(HttpApi)).toThrow(/@WpInternal/);
        expect(() => {
            @WpInternal('mixed')
            @ApiPath('/mixed')
            class MixedApi {
                @WpIpcEndpoint('call')
                call(_request: Value): Promise<Value> {
                    return Promise.resolve(new Value('x'));
                }
            }
            return MixedApi;
        }).toThrow(/cannot use @ApiPath/);
    });

    it('supports duplex calls, acknowledged void and explicit IDs', async () => {
        const pair = new Pair();
        const client = pair.clients.createClient(TestApi);
        const reverse = new IpcClientFactory(
            pair.right,
            pair.logging,
            ClientRole.SERVER,
        ).createClient(TestApi);
        expect(await client.echo(new Value('secret'))).toEqual(new Value('secret'));
        expect(await reverse.echo(new Value('reverse'))).toEqual(new Value('reverse'));
        expect(await client.notify(new Value('event'))).toBeUndefined();
        expect(JSON.parse(pair.a.sends[0]!).apiId).toBe('stable-api');
        expect(getIpcMaskSpec(TestApi, 'echo')?.stringify({ value: 'secret' })).toBe(
            '{"value":"*****"}',
        );
        expect(pair.logging.calls[0]).toEqual(pair.logging.calls[1]);
        expect(await Promise.resolve(client)).toBe(client);
        expect((client as unknown as Record<string | symbol, unknown>)['then']).toBeUndefined();
        expect(
            (client as unknown as Record<string | symbol, unknown>)[Symbol.toStringTag],
        ).toBeUndefined();
    });
    it('reconstructs user exceptions rather than returning payloads or fake void success', async () => {
        class Failing extends EchoController {
            override async echo(_request: Value): Promise<Value> {
                throw new ApiEndUserError('Passwords do not match', 'passwordMismatch');
            }
            override async notify(_request: Value): Promise<void> {
                throw new ApiEndUserError('Rejected event', 'event');
            }
        }
        const pair = new Pair(new Failing());
        const client = pair.clients.createClient(TestApi);
        await expect(client.echo(new Value('secret'))).rejects.toMatchObject({
            name: 'ApiEndUserError',
            errorCode: 'passwordMismatch',
            message: 'Passwords do not match',
        });
        await expect(client.notify(new Value('secret'))).rejects.toBeInstanceOf(ApiEndUserError);
        expect(pair.b.sends.join('')).not.toContain('secret');
    });
    it('parks the caller stack on the rejected error, same instance and class (#1175)', async () => {
        class Failing extends EchoController {
            override async echo(_request: Value): Promise<Value> {
                throw new ApiEndUserError('Passwords do not match', 'passwordMismatch');
            }
        }
        const client = new Pair(new Failing()).clients.createClient(TestApi);
        // A NAMED caller frame: the call site's top frame must be this, not the IPC plumbing.
        const submitPasswordForm = (): Promise<unknown> =>
            client.echo(new Value('x')).catch((err: unknown) => err);
        const failure = await submitPasswordForm();
        expect(failure).toBeInstanceOf(ApiEndUserError);
        const callSite = (failure as ApiError).callSite;
        expect(callSite?.label).toBe('TestApi.echo');
        expect((callSite?.stack ?? '').split('\n')[1]).toContain('submitPasswordForm');
        expect(Object.keys(failure as object)).not.toContain('callSite');
    });
    it('across IpcConnection, the status table says whose fault it is (#1565)', async () => {
        class DownstreamBug extends EchoController {
            override async echo(_request: Value): Promise<Value> {
                throw new ApiDependencyError('the db behind the peer has a bug');
            }
        }
        class CannotConnect extends EchoController {
            override async echo(_request: Value): Promise<Value> {
                throw new ApiConnectionError('ECONNREFUSED private-host:8443');
            }
        }
        const bug = new Pair(new DownstreamBug());
        const bugFailure = await bug.clients
            .createClient(TestApi)
            .echo(new Value('x'))
            .catch((error: unknown) => error);
        expect((bugFailure as Error).constructor).toBe(ApiDependencyError);
        expect(JSON.parse(bug.b.sends[0]!).error.kind).toBe('dependency');

        const unreachable = new Pair(new CannotConnect());
        const unreachableFailure = await unreachable.clients
            .createClient(TestApi)
            .echo(new Value('x'))
            .catch((error: unknown) => error);
        // A connection failure is transient, never "the peer has a bug".
        expect((unreachableFailure as Error).constructor).toBe(ApiBadGatewayError);
        expect(JSON.parse(unreachable.b.sends[0]!).error.kind).toBe('bad-gateway');
        expect(unreachable.b.sends.join('')).not.toContain('private-host');
    });
    it('a bug on the OTHER side arrives as ApiDownstreamBugError, in BOTH directions (#1573)', async () => {
        /** Throws whatever the test primes it with, on either side of the link. */
        class Throws extends EchoController {
            constructor(private readonly failure: Error) {
                super();
            }
            override async echo(_request: Value): Promise<Value> {
                throw this.failure;
            }
        }
        const failureOf = async (client: TestApi): Promise<Error> =>
            client.echo(new Value('x')).then(
                () => new Error('the call was expected to fail'),
                (error: unknown) => error as Error,
            );

        // Left (e.g. the phone shell) calls right (e.g. the WebView), whose handler has a bug.
        const peerBug = new Pair(new Throws(new ApiImplementationBugError('webview invariant broke')));
        const leftSees = await failureOf(peerBug.clients.createClient(TestApi));
        expect(leftSees.constructor).toBe(ApiDownstreamBugError);
        expect(leftSees).not.toBeInstanceOf(ApiImplementationBugError);
        expect(JSON.parse(peerBug.b.sends[0]!).error.kind).toBe('implementation');

        // A plain Error on the peer is the same: the peer's bug, never ours.
        const plain = new Pair(new Throws(new Error('private stack detail')));
        expect((await failureOf(plain.clients.createClient(TestApi))).constructor).toBe(
            ApiDownstreamBugError,
        );
        expect(plain.b.sends.join('')).not.toContain('private stack detail');

        // The reverse direction: right calls left, whose handler has the bug.
        const reverseBug = new Pair(
            new EchoController(),
            100,
            new Throws(new ApiImplementationBugError('shell invariant broke')),
        );
        const rightClient = new IpcClientFactory(
            reverseBug.right,
            reverseBug.logging,
            ClientRole.SERVER,
        ).createClient(TestApi);
        expect((await failureOf(rightClient)).constructor).toBe(ApiDownstreamBugError);

        // A downstream bug the peer itself received passes through unchanged, never re-wrapped.
        const relayed = new Pair(new Throws(new ApiDownstreamBugError('the db behind the peer')));
        expect((await failureOf(relayed.clients.createClient(TestApi))).constructor).toBe(
            ApiDownstreamBugError,
        );
        expect(JSON.parse(relayed.b.sends[0]!).error.kind).toBe('downstream-bug');
    });
    it('a bug on THIS side (a bad request we sent) is ApiImplementationBugError, and a connection failure is neither', async () => {
        class RejectsInput extends EchoController {
            override async echo(_request: Value): Promise<Value> {
                throw new ApiBadRequestError('value is required');
            }
        }
        const ours = new Pair(new RejectsInput());
        const oursFailure = await ours.clients
            .createClient(TestApi)
            .echo(new Value('x'))
            .catch((error: unknown) => error);
        expect((oursFailure as Error).constructor).toBe(ApiImplementationBugError);

        const down = new Pair();
        down.a.sendError = new Error('native bridge disconnected');
        const downFailure = await down.clients
            .createClient(TestApi)
            .echo(new Value('x'))
            .catch((error: unknown) => error);
        expect(downFailure).toBeInstanceOf(IpcTransportError);
        expect(downFailure).not.toBeInstanceOf(ApiImplementationBugError);
        expect(downFailure).not.toBeInstanceOf(ApiDownstreamBugError);
    });
    it('distinguishes local transport failure from a remote unavailable implementation', async () => {
        class Unavailable extends EchoController {
            override async echo(_request: Value): Promise<Value> {
                throw new ApiUnavailableError('private remote backend detail');
            }
        }
        const remote = new Pair(new Unavailable());
        // Issue #968: IPC now applies the same uniform rule as HTTP. `unavailable` is a SERVER-side
        // kind, so the peer broke and this process reports an ApiDependencyError — not the peer type
        // verbatim, which used to make the caller look like the faulty service in its own metrics.
        await expect(
            remote.clients.createClient(TestApi).echo(new Value('x')),
        ).rejects.toBeInstanceOf(ApiDependencyError);
        const local = new Pair();
        const cause = new Error('native bridge disconnected');
        local.a.sendError = cause;
        const failure = await local.clients
            .createClient(TestApi)
            .echo(new Value('x'))
            .catch((error) => error);
        expect(failure).toBeInstanceOf(IpcTransportError);
        expect(failure).not.toBeInstanceOf(ApiError);
        expect(failure.cause).toBe(cause);
        expect(local.b.sends).toHaveLength(0);
        const closed = new Pair();
        closed.a.drop = true;
        const pending = closed.clients.createClient(TestApi).echo(new Value('x'));
        closed.a.closed?.(cause);
        await expect(pending).rejects.toMatchObject({ name: 'IpcTransportError', cause });
    });
    it('rejects unknown methods and duplicate registrations while passing JSON DTO shapes through', async () => {
        const pair = new Pair();
        expect(() => pair.server.create(TestApi, new EchoController())).toThrow('Duplicate');
        expect(() => pair.left.setHandler(pair.reverse.handle)).toThrow('already');
        const reply = await pair.left.request(
            new IpcRequest('stable-api', 'missing', pair.left.newContext(), new Value('x')),
            TestApi,
        );
        expect(reply.type).toBe('failure');
        if (reply.type === 'failure') expect(reply.error.kind).toBe('endpoint-not-found');
        expect(await pair.clients.createClient(TestApi).echo({ value: 'shape' })).toEqual({
            value: 'shape',
        });
    });
    it('owns send failures, deadlines, late replies, closure and malformed messages', async () => {
        vi.useFakeTimers();
        const pair = new Pair();
        pair.a.drop = true;
        const pending = pair.clients.createClient(TestApi).echo(new Value('x'));
        const failed = expect(pending).rejects.toBeInstanceOf(ApiCallTimeoutError);
        await vi.advanceTimersByTimeAsync(11);
        await failed;
        expect(pair.a.sends).toHaveLength(1);
        const old = JSON.parse(pair.a.sends[0]!);
        pair.a.listener?.(
            JSON.stringify({
                version: 1,
                type: 'success',
                context: old.context,
                body: new Value('late'),
            }),
        );
        expect(pair.errors.at(-1)?.message).toContain('classification=expired');
        expect(pair.errors.at(-1)?.message).toContain('terminal=expired');
        expect(pair.errors.at(-1)?.message).toContain('ageMs=1');
        expect(pair.errors.at(-1)?.message).toContain('callId="call-1"');
        expect(pair.errors.at(-1)?.message).toContain('txId="call-1"');
        expect(pair.errors.at(-1)?.message).toContain('connectionId="document-generation-7"');
        pair.a.drop = false;
        pair.a.sendError = new Error('send broke');
        await expect(pair.clients.createClient(TestApi).echo(new Value('x'))).rejects.toMatchObject(
            { name: 'IpcTransportError' },
        );
        pair.a.sendError = undefined;
        pair.a.drop = true;
        const closing = pair.clients.createClient(TestApi).echo(new Value('x'));
        pair.left.dispose();
        await expect(closing).rejects.toMatchObject({ name: 'IpcTransportError' });
        const malformed = new Pair();
        malformed.a.drop = true;
        const outstanding = malformed.clients.createClient(TestApi).echo(new Value('x'));
        malformed.a.listener?.('not json');
        await expect(outstanding).rejects.toBeInstanceOf(Error);
    });
    it('an IPC deadline carries the @WpInternal contract CLASS and reaches its per-contract classifier (#1350)', async () => {
        vi.useFakeTimers();
        const perContract = new RecordingClassifier();
        const all = new RecordingClassifier();
        ApiRegistry.setErrorClassifier(perContract, CallScope.api(TestApi));
        ApiRegistry.setErrorClassifier(all, CallScope.all());
        const pair = new Pair();
        pair.a.drop = true;
        const pending = pair.clients
            .createClient(TestApi)
            .echo(new Value('x'))
            .catch((error: Error) => error);
        await vi.advanceTimersByTimeAsync(11);
        const failure = await pending;
        expect(failure).toBeInstanceOf(ApiCallTimeoutError);
        const timeout = failure as ApiCallTimeoutError;
        expect(timeout.context.contract).toBe(TestApi);
        // Non-enumerable: the context still logs and compares as data.
        expect(Object.keys(timeout.context)).not.toContain('contract');
        // The client's log path classified the deadline on TestApi's rung; ALL was never reached.
        expect(perContract.seen.length).toBeGreaterThan(0);
        expect(perContract.seen.every((info: ApiMethodInfo) => info.contract === TestApi)).toBe(true);
        expect(all.seen).toHaveLength(0);
        expect(
            ApiRegistry.classify(
                timeout,
                new ApiMethodInfo('client', timeout.context.apiName, timeout.context.methodName, timeout.context.contract),
            ),
        ).toBe(CallOutcome.TRANSIENT_FAILURE);
    });
    it('classifies duplicate, mismatched and unknown replies with bounded payload-free history', async () => {
        const pair = new Pair(new EchoController(), 2);
        const client = pair.clients.createClient(TestApi);
        await client.echo(new Value('credential-one'));
        await client.echo(new Value('credential-two'));
        await client.echo(new Value('credential-three'));
        const replies = pair.b.sends.map((json: string): object => JSON.parse(json));

        pair.a.listener?.(JSON.stringify(replies[2]));
        expect(pair.errors.at(-1)?.message).toContain('classification=duplicate-settled');
        expect(pair.errors.at(-1)?.message).toContain('terminal=resolved');

        const mismatched = JSON.parse(pair.b.sends[2]!);
        mismatched.context.txId = 'other-transaction';
        pair.a.listener?.(JSON.stringify(mismatched));
        expect(pair.errors.at(-1)?.message).toContain('classification=correlation-mismatched');

        // call-1 fell out of the two-entry history, so its otherwise valid reply is genuinely unknown.
        pair.a.listener?.(JSON.stringify(replies[0]));
        expect(pair.errors.at(-1)?.message).toContain('classification=unknown');
        expect(pair.errors.map((error: Error): string => error.message).join('\n')).not.toContain(
            'credential-',
        );
    });
    it('isolates out-of-order concurrent calls and propagates parent identity explicitly', async () => {
        // The 10ms protocol deadline must not depend on a loaded CI runner scheduling real timers.
        vi.useFakeTimers();
        class Delayed extends EchoController {
            override async echo(request: Value): Promise<Value> {
                await new Promise((resolve) =>
                    setTimeout(resolve, request.value === 'slow' ? 2 : 0),
                );
                return request;
            }
        }
        const pair = new Pair(new Delayed());
        const parent = new IpcCallContext('transaction', 'parent');
        const client = pair.clients.withContext(parent).createClient(TestApi);
        const replies = Promise.all([
            client.echo(new Value('slow')),
            client.echo(new Value('fast')),
        ]);
        await vi.advanceTimersByTimeAsync(3);
        expect(await replies).toEqual([new Value('slow'), new Value('fast')]);
        const contexts = pair.a.sends.map((json) => JSON.parse(json).context);
        expect(contexts.map((c) => c.parentCallId)).toEqual(['parent', 'parent']);
        expect(contexts[0].callId).not.toBe(contexts[1].callId);
        expect(contexts.every((c) => c.txId === 'transaction')).toBe(true);
    });
    it('fails mismatched correlation and unsupported protocol without resolving unrelated calls', async () => {
        const pair = new Pair();
        pair.a.drop = true;
        const promise = pair.clients.createClient(TestApi).echo(new Value('x'));
        const request = JSON.parse(pair.a.sends[0]!);
        request.context.txId = 'wrong';
        pair.a.listener?.(
            JSON.stringify({
                version: 1,
                type: 'success',
                context: request.context,
                body: new Value('x'),
            }),
        );
        await expect(promise).rejects.toBeInstanceOf(ApiImplementationBugError);
    });
});
