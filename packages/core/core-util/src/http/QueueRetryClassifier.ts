import { ApiMethodInfo } from './ApiMethodInfo';

/**
 * Decides whether the QUEUE that delivered a `@PubSub` request should deliver it again after the
 * handler threw — the client's own policy, separate from {@link ErrorClassifier} on purpose (issue
 * #1573).
 *
 * WHY A SEPARATE LADDER: `ErrorClassifier.classify` also drives the in-process `RetryStrategy` and
 * the logging's expected-vs-failure split. If the `@PubSub` edge read that verdict, a client could
 * not change what the queue retries without also changing what every RPC retries. So the ONE reader
 * of this verdict is the `@PubSub` edge (`ExpressWrapper` through {@link QueueCallerAnswer}); `@Rpc`
 * routes, `RetryStrategy`, `ClientRegistry` and `LogApiCall` never consult it.
 *
 * What the edge does with the answer — the queue's caller (Cloud Tasks, Cloud Scheduler, a push
 * subscription) retries ANY non-2xx:
 * - `true`  -> keep the real status (502 / 503 / 504 ...), so the caller's own GCP retry config
 *   decides whether and when to deliver it again;
 * - `false` -> answer 200 (ack), so the task is NOT replayed. The failure is still logged and
 *   reported exactly as before; only the status sent back changes.
 *
 * Registered with `ApiRegistry.setQueueRetryClassifier(c, scope)` on the same `CallScope` ladder as
 * the error classifier, and resolved by `ApiRegistry.shouldQueueRetry` most specific first:
 * 1. `CallScope.method(XxxApi, 'method')`  2. `CallScope.api(XxxApi)`  3. `CallScope.all()`
 * 4. {@link WebpiecesDefaultQueueRetryClassifier} — the terminal rung, which never defers.
 *
 * This is BEHAVIOR, so it is an interface (per CLAUDE.md). One class may implement both this and
 * `ErrorClassifier` and be registered on both ladders.
 *
 * Specs: assert the edge's answer with `QueueCallerAnswer.wouldRetry(error, XxxApi, 'method')` — it
 * runs the same code the edge runs, which an in-process `createApiClient` call never does.
 */
export interface QueueRetryClassifier {
    /**
     * @param error - the already-normalized error the `@PubSub` handler threw (`toError(err)`)
     * @param methodInfo - the call identity (`side` is always `'server'` here)
     * @returns `true` to let the queue retry (keep the real status), `false` to ack it with 200, or
     *   `undefined` to DEFER to the next rung (method -> API -> ALL -> webpieces default).
     */
    shouldQueueRetry(error: Error, methodInfo: ApiMethodInfo): boolean | undefined;
}
