import { ApiError, ApiRetriesExhaustedError } from '../errors/ApiError';
import { ApiMethodInfo } from './ApiMethodInfo';
import { CallOutcome } from './ErrorClassifier';
import { QueueRetryClassifier } from './QueueRetryClassifier';
import { WEBPIECES_DEFAULT_ERROR_CLASSIFIER } from './WebpiecesDefaultErrorClassifier';

/**
 * The webpieces built-in {@link QueueRetryClassifier} — the terminal rung, used when no queue-retry
 * classifier on the `CallScope` ladder claims an error. "Retry transient failures, never bugs"
 * (issue #1566's intent, made the DEFAULT rather than a fixed rule by #1573):
 *
 * - **retry (keep the real status):** every error the webpieces built-in table rates TRANSIENT —
 *   unavailable (503), dependency-timeout (504), dependency-backoff, bad-gateway (502), rate-limited
 *   (429), request-timeout (408), connection, an `ApiCodedError` of 408/429;
 * - **retry:** {@link ApiRetriesExhaustedError}. The error classifier rates it FAILURE only so that
 *   in-process layers do not retry AGAIN; what ran out was a transient failure, so whether the queue
 *   tries later is the caller's GCP retry configuration to decide. It keeps its 502;
 * - **retry:** a plain (non-`ApiError`) error carrying a numeric gRPC `code` of 14 (UNAVAILABLE) or
 *   4 (DEADLINE_EXCEEDED) — what a Google SDK client rejects with when the service is down or slow;
 * - **ack with 200:** everything else — `ApiImplementationBugError` and any non-Api error (500),
 *   `ApiDownstreamBugError` / the deprecated `ApiDependencyError` (566), 501, and every 4xx. Replaying
 *   a bug replays the same failure until the queue gives up.
 *
 * It reads the WEBPIECES built-in transient table, never `ApiRegistry.classify`'s ladder, so an app's
 * `ErrorClassifier` changes RPC retry without silently changing queue retry. An app that wants both to
 * agree registers one class on both ladders.
 *
 * It looks at the TOP-LEVEL error only and does NOT walk the `cause` chain (a decision on #1573): a
 * handler that catches a transient failure and rethrows it as a bug type has declared it a bug. Do not
 * rewrap framework errors to change their type; rethrow them, or register your own classifier.
 *
 * The gRPC rule lives here and NOT in the default `ErrorClassifier`, so `RetryStrategy` and the
 * logging still treat a raw gRPC error exactly as before — `@Rpc` is untouched.
 */
export class WebpiecesDefaultQueueRetryClassifier implements QueueRetryClassifier {
    static readonly GRPC_DEADLINE_EXCEEDED = 4;
    static readonly GRPC_UNAVAILABLE = 14;

    /** Terminal tier — NEVER returns undefined. */
    shouldQueueRetry(error: Error, methodInfo: ApiMethodInfo): boolean {
        if (error instanceof ApiRetriesExhaustedError) {
            return true;
        }
        if (this.isTransientGrpc(error)) {
            return true;
        }
        return (
            WEBPIECES_DEFAULT_ERROR_CLASSIFIER.classify(error, methodInfo) ===
            CallOutcome.TRANSIENT_FAILURE
        );
    }

    private isTransientGrpc(error: Error): boolean {
        if (error instanceof ApiError) {
            return false;
        }
        const code = Object.getOwnPropertyDescriptor(error, 'code')?.value;
        return (
            code === WebpiecesDefaultQueueRetryClassifier.GRPC_UNAVAILABLE ||
            code === WebpiecesDefaultQueueRetryClassifier.GRPC_DEADLINE_EXCEEDED
        );
    }
}

/** Process-wide built-in instance — stateless, so one shared instance is enough. */
export const WEBPIECES_DEFAULT_QUEUE_RETRY_CLASSIFIER = new WebpiecesDefaultQueueRetryClassifier();
