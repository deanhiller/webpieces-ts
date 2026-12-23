import 'reflect-metadata';
import { describe, it, expect, beforeEach } from 'vitest';
import {
    ApiBadGatewayError,
    ApiBadRequestError,
    ApiConnectionError,
    ApiDependencyBackoffError,
    ApiDependencyError,
    ApiDependencyTimeoutError,
    ApiDownstreamBugError,
    ApiImplementationBugError,
    ApiNotImplementedError,
    ApiRetriesExhaustedError,
    ApiUnavailableError,
} from '../../errors/ApiError';
import { ApiRegistry } from '../ApiRegistry';
import { ApiMethodInfo } from '../ApiMethodInfo';
import { CallScope } from '../CallScope';
import { CallOutcome, ErrorClassifier } from '../ErrorClassifier';
import { QueueCallerAnswer } from '../QueueCallerAnswer';
import { QueueRetryClassifier } from '../QueueRetryClassifier';
import { PubSub, Rpc } from '../api-kind';

/**
 * Issue #1573, item 1: whether a `@PubSub` queue retries a failed request is the CLIENT's policy, on
 * its own `CallScope` ladder (`ApiRegistry.setQueueRetryClassifier`), read ONLY by the `@PubSub` edge.
 * Every assertion goes through `QueueCallerAnswer.wouldRetry` — the same translator and the same
 * `answer` the express edge runs — so these specs see the status the queue would actually receive.
 */

@PubSub()
class DeliveryApi {
    send(): Promise<void> {
        return Promise.resolve();
    }
    purge(): Promise<void> {
        return Promise.resolve();
    }
}

@PubSub()
class BillingApi {
    retryPurchase(): Promise<void> {
        return Promise.resolve();
    }
}

@Rpc()
class LookupApi {
    find(): Promise<void> {
        return Promise.resolve();
    }
}

/** A Google SDK rejection: a plain Error with a numeric gRPC `code`. */
class GrpcStatusError extends Error {
    constructor(
        message: string,
        public readonly code: number,
    ) {
        super(message);
    }
}

/** A client policy: answers for one error type, defers on everything else. */
class OneTypeQueueRetry implements QueueRetryClassifier {
    constructor(
        // webpieces-disable no-any-unknown -- an error CLASS used only for an instanceof test
        private readonly type: abstract new (...args: never[]) => Error,
        private readonly retry: boolean,
    ) {}
    shouldQueueRetry(error: Error, _methodInfo: ApiMethodInfo): boolean | undefined {
        return error instanceof this.type ? this.retry : undefined;
    }
}

/** An RPC-side error classifier that calls everything transient. */
class EverythingTransient implements ErrorClassifier {
    classify(_error: Error, _methodInfo: ApiMethodInfo): CallOutcome {
        return CallOutcome.TRANSIENT_FAILURE;
    }
}

const retries = (error: Error, api: Function = DeliveryApi, method: string = 'send'): boolean =>
    QueueCallerAnswer.wouldRetry(error, api, method);

beforeEach(() => {
    ApiRegistry.resetForTests();
});

describe('the webpieces default: retry transient failures, ack bugs', () => {
    it('transient failures keep their real status, so the queue retries them', () => {
        expect(retries(new ApiUnavailableError('fsdb down'))).toBe(true);
        expect(retries(new ApiDependencyTimeoutError('slow'))).toBe(true);
        expect(retries(new ApiDependencyBackoffError('capacity unavailable', 30))).toBe(true);
        expect(retries(new ApiBadGatewayError('proxy'))).toBe(true);
        expect(retries(new ApiConnectionError('refused'))).toBe(true);
    });

    it('retries-exhausted keeps its 502: whether to try later is the queue config to decide', () => {
        expect(retries(new ApiRetriesExhaustedError(3, new ApiUnavailableError('down')))).toBe(true);
    });

    it('bugs are acked with 200: ours, a downstream one, the deprecated dependency, 501 and 4xx', () => {
        expect(retries(new Error('plain bug'))).toBe(false);
        expect(retries(new ApiImplementationBugError('invariant broke'))).toBe(false);
        expect(retries(new ApiDownstreamBugError('the server I called has a bug'))).toBe(false);
        expect(retries(new ApiDependencyError('deprecated'))).toBe(false);
        expect(retries(new ApiNotImplementedError('later'))).toBe(false);
        expect(retries(new ApiBadRequestError('bad field'))).toBe(false);
    });

    it('a Google SDK error carrying gRPC 14 UNAVAILABLE or 4 DEADLINE_EXCEEDED is transient', () => {
        expect(retries(new GrpcStatusError('14 UNAVAILABLE: connection reset', 14))).toBe(true);
        expect(retries(new GrpcStatusError('4 DEADLINE_EXCEEDED', 4))).toBe(true);
        expect(retries(new GrpcStatusError('3 INVALID_ARGUMENT', 3))).toBe(false);
    });

    it('the gRPC rule is queue-only: the RPC classifier still calls a raw gRPC 14 a FAILURE', () => {
        const rpcSide = new ApiMethodInfo('client', 'LookupApi', 'find', LookupApi);
        expect(ApiRegistry.classify(new GrpcStatusError('14 UNAVAILABLE', 14), rpcSide)).toBe(
            CallOutcome.FAILURE,
        );
    });

    it('does NOT walk the cause chain: a bug type wrapping a transient cause is still acked', () => {
        const rewrapped = new ApiImplementationBugError('rewrapped', new ApiUnavailableError('down'));
        expect(retries(rewrapped)).toBe(false);
    });
});

describe('the client decides, per CallScope, on a ladder of its own', () => {
    it('an ALL rung can make the queue retry an error the default would ack', () => {
        ApiRegistry.setQueueRetryClassifier(
            new OneTypeQueueRetry(ApiDependencyError, true),
            CallScope.all(),
        );
        expect(retries(new ApiDependencyError('busy, retry later'))).toBe(true);
        // Everything it defers on still gets the default.
        expect(retries(new Error('bug'))).toBe(false);
    });

    it('the API rung beats ALL for that contract only, and the method rung beats the API rung', () => {
        ApiRegistry.setQueueRetryClassifier(new OneTypeQueueRetry(Error, true), CallScope.all());
        ApiRegistry.setQueueRetryClassifier(
            new OneTypeQueueRetry(Error, false),
            CallScope.api(DeliveryApi),
        );
        ApiRegistry.setQueueRetryClassifier(
            new OneTypeQueueRetry(Error, true),
            CallScope.method(DeliveryApi, 'purge'),
        );

        expect(retries(new Error('x'), DeliveryApi, 'send')).toBe(false);
        expect(retries(new Error('x'), DeliveryApi, 'purge')).toBe(true);
        expect(retries(new Error('x'), BillingApi, 'retryPurchase')).toBe(true);
    });

    it('a client can stop the queue retrying a transient failure', () => {
        ApiRegistry.setQueueRetryClassifier(
            new OneTypeQueueRetry(ApiUnavailableError, false),
            CallScope.method(BillingApi, 'retryPurchase'),
        );
        expect(retries(new ApiUnavailableError('down'), BillingApi, 'retryPurchase')).toBe(false);
    });
});

describe('the two ladders are independent', () => {
    it('an error classifier (RPC retry, logging) does not change the queue verdict', () => {
        ApiRegistry.setErrorClassifier(new EverythingTransient(), CallScope.all());
        expect(retries(new Error('bug'))).toBe(false);
    });

    it('a queue-retry classifier does not change classify, so RetryStrategy is untouched', () => {
        ApiRegistry.setQueueRetryClassifier(new OneTypeQueueRetry(Error, true), CallScope.all());
        const server = new ApiMethodInfo('server', 'DeliveryApi', 'send', DeliveryApi);
        expect(ApiRegistry.classify(new Error('bug'), server)).toBe(CallOutcome.FAILURE);
    });
});

describe('@Rpc contracts are never touched', () => {
    it('the spec helper refuses an @Rpc contract: no queue calls it', () => {
        expect(() => QueueCallerAnswer.wouldRetry(new Error('x'), LookupApi, 'find')).toThrow(
            /LookupApi is not a @PubSub contract/,
        );
    });
});
