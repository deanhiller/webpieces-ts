import { ApiRegistry } from './ApiRegistry';
import { ApiMethodInfo } from './ApiMethodInfo';
import { getApiKind } from './api-kind';
import { HttpResponseDto, HttpResponseStatus } from './HttpResponseDto';

/**
 * The status a `@PubSub` endpoint answers its QUEUE caller after the handler threw — ONE
 * implementation, shared by the edge and by specs (issue #1573).
 *
 * The edge (`ExpressWrapper.handleError` in `@webpieces/http-server`) calls {@link answer} on every
 * failure. Specs call {@link wouldRetry}, which runs the SAME translator and the SAME {@link answer},
 * because an in-process `createApiClient` call never reaches the express edge — a spec asserting
 * "the handler rethrows, so Cloud Tasks retries" could otherwise pass while production acks the
 * task with 200.
 *
 * ```ts
 * expect(QueueCallerAnswer.wouldRetry(new ApiUnavailableError('fsdb down'), DeliveryApi, 'send')).toBe(true);
 * expect(QueueCallerAnswer.wouldRetry(new Error('bug'), DeliveryApi, 'send')).toBe(false);
 * ```
 *
 * The verdict itself is `ApiRegistry.shouldQueueRetry` — the client's `QueueRetryClassifier` ladder.
 * `@Rpc` contracts are never touched: their caller reads the error.
 */
export class QueueCallerAnswer {
    /**
     * The response the edge sends. Unchanged unless the contract is `@PubSub` AND the response is
     * not already 2xx AND the queue-retry verdict is "do not retry" — then the status becomes 200 and
     * the headers and body are kept.
     */
    // webpieces-disable no-function-outside-class -- stateless edge rule shared by ExpressWrapper and specs
    static answer(
        error: Error,
        apiClass: Function | undefined,
        methodName: string | undefined,
        response: HttpResponseDto,
    ): HttpResponseDto {
        if (apiClass === undefined || methodName === undefined || getApiKind(apiClass) !== 'pubsub') {
            return response;
        }
        if (response.status.code >= 200 && response.status.code < 300) {
            return response;
        }
        const methodInfo = new ApiMethodInfo('server', apiClass.name, methodName, apiClass);
        if (ApiRegistry.shouldQueueRetry(error, methodInfo)) {
            return response;
        }
        return new HttpResponseDto(new HttpResponseStatus(200, 'OK'), response.headers, response.body);
    }

    /**
     * SPEC HELPER: would the queue deliver this `@PubSub` request again if `methodName` threw
     * `error`? Translates the error through the route's registered `ErrorTranslator` exactly as the
     * edge does, applies {@link answer}, and reports whether the status is non-2xx.
     *
     * (The edge also republishes a 266 end-user answer at the caller surface's status first; a 266 is
     * already a 2xx, so it is never retried either way.)
     *
     * @throws Error when `apiClass` is not a `@PubSub` contract — a queue is not its caller.
     */
    // webpieces-disable no-function-outside-class -- stateless spec helper over the edge rule
    static wouldRetry(error: Error, apiClass: Function, methodName: string): boolean {
        if (getApiKind(apiClass) !== 'pubsub') {
            throw new Error(
                `${apiClass.name} is not a @PubSub contract, so no queue calls ${methodName}; ` +
                    `QueueCallerAnswer.wouldRetry only answers for @PubSub contracts.`,
            );
        }
        const wire = ApiRegistry.getErrorTranslator(apiClass, methodName).toWire(error);
        const answered = QueueCallerAnswer.answer(error, apiClass, methodName, wire);
        return answered.status.code < 200 || answered.status.code >= 300;
    }
}
