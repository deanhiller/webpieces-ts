import { Attempt, CallContext, CallStrategy } from './CallStrategy';
import { CallDeadline } from './CallDeadline';
import { DeadlineScheduler } from './DeadlineScheduler';
import { ApiRegistry } from './ApiRegistry';
import { CallOutcome } from './ErrorClassifier';
import { ApiMethodInfo } from './ApiMethodInfo';
import { WRITE } from './HttpEndpointOptions';
import { ApiRetriesExhaustedError } from '../errors/ApiError';
import { toError } from '../lib/errorUtils';

/**
 * THE webpieces retry strategy, shared by every transport — register its {@link RetryStrategy.run}
 * with `ClientRegistry.setStrategy(...)`, or hand it to a `TransportDefault`.
 *
 * **BE VERY CAREFUL — in general, do NOT retry at lower levels.** This exists for the RARE call path
 * where no edge owns a retry. Before registering it, trace every call path UP to its edge and confirm
 * that the edge has no retry strategy. These four edges retry the whole stack, and are the right place:
 * 1. **GUI** — a human sees the error or timeout and clicks again.
 * 2. **Cloud Tasks** — the queue's retry config redelivers the task.
 * 3. **MCP** — the AI calling the tool retries from its end.
 * 4. **Cron (Cloud Scheduler)** — the job's own retry config.
 * A retry registered under any of them chains: 4 attempts at each of three hops is 64 calls into a
 * struggling dependency, with the edge's own retries on top. Need only a per-call timeout? Register a
 * timeout, or use `maxRetries` 0.
 *
 * **Per call path — only if REALLY needed.** A strategy is registered per API or per method, not per
 * calling path, so one contract called from an RPC handler (no edge retry) and from a `@PubSub`
 * handler (the queue retries) cannot get both behaviours from registration alone. A `CallStrategy`
 * is just a function and runs in the caller's request context, so let the calling path decide: it
 * sets a trusted, in-process `ContextKey` (no `httpHeader`, so it never crosses the wire), and the
 * registered strategy reads it.
 * ```ts
 * const RETRY_HERE = ContextKey.trusted<boolean>('retryHere', 'set in-process by the RPC caller');
 * const retry = new RetryStrategy(5_000, 3, 500, 2, 4_000);
 * const perPath: CallStrategy<unknown> = (call, ctx, deadlines) =>
 *     RequestContext.getTrusted(RETRY_HERE) === true
 *         ? retry.run(call, ctx, deadlines)
 *         : call(30_000); // one attempt, timeout only
 * ClientRegistry.setStrategy(perPath, CallScope.api(OrderTasksApi));
 * // in the RPC handler only, before the call:
 * RequestContext.putTrusted(RETRY_HERE, true);
 * ```
 *
 * Two questions, two owners, and it asks both:
 *
 * - **the ERROR** — `ApiRegistry.classify(error, …)`. Only `CallOutcome.TRANSIENT_FAILURE` is
 *   retried; an EXPECTED or FAILURE outcome is a definitive answer and is rethrown unchanged.
 * - **the ENDPOINT** — `CallContext.operation`. A `WRITE` is NEVER retried, even when this strategy is
 *   registered at ALL: a transient error on a non-idempotent write may already have happened.
 *
 * Each attempt gets its own `attemptTimeoutMs` deadline. Between attempts it waits
 * `initialDelayMs`, then multiplies by `delayMultiplier`, capped at `maxDelayMs`. The wait is
 * scheduled on the calling client's {@link DeadlineScheduler} — never a bare `setTimeout` — so a
 * React Native client with a native-backed scheduler does not stall between attempts while its JS
 * timers are paused (#1445). The backoff never resets or extends an attempt's own deadline: each
 * attempt is a fresh `CallDeadline.run` with exactly `attemptTimeoutMs`.
 *
 * When it RETRIED and ran out, it throws {@link ApiRetriesExhaustedError} (`cause` = the last
 * attempt's error), which is classified FAILURE so no layer above retries again. A call that made a
 * single attempt — `maxRetries` 0, a `WRITE`, a non-transient error — rethrows its own error unchanged.
 */
export class RetryStrategy {
    /** The {@link CallStrategy} to register. A bound field, so `strategy.run` can be passed around. */
    // webpieces-disable no-any-unknown -- registry strategies span heterogeneous response DTOs
    readonly run: CallStrategy<unknown>;

    constructor(
        readonly attemptTimeoutMs: number,
        readonly maxRetries: number,
        readonly initialDelayMs: number,
        readonly delayMultiplier: number,
        readonly maxDelayMs: number,
    ) {
        CallDeadline.validate(attemptTimeoutMs);
        RetryStrategy.requireWhole('maxRetries', maxRetries);
        RetryStrategy.requireWhole('initialDelayMs', initialDelayMs);
        RetryStrategy.requireWhole('maxDelayMs', maxDelayMs);
        if (!Number.isFinite(delayMultiplier) || delayMultiplier < 1) {
            throw new RangeError('delayMultiplier must be finite and at least 1');
        }
        // webpieces-disable no-any-unknown -- registry strategies span heterogeneous response DTOs
        this.run = (
            // webpieces-disable no-any-unknown -- registry strategies span heterogeneous response DTOs
            call: Attempt<unknown>,
            ctx: CallContext,
            deadlines: DeadlineScheduler,
            // webpieces-disable no-any-unknown -- registry strategies span heterogeneous response DTOs
        ): Promise<unknown> => this.execute(call, ctx, deadlines);
    }

    // webpieces-disable no-any-unknown -- registry strategies span heterogeneous response DTOs
    private async execute(
        // webpieces-disable no-any-unknown -- registry strategies span heterogeneous response DTOs
        call: Attempt<unknown>,
        ctx: CallContext,
        deadlines: DeadlineScheduler,
        // webpieces-disable no-any-unknown -- registry strategies span heterogeneous response DTOs
    ): Promise<unknown> {
        const methodInfo = new ApiMethodInfo(
            'client',
            ctx.apiName,
            ctx.methodName,
            ctx.contract,
        );
        let delayMs = this.initialDelayMs;
        for (let attempt = 1; ; attempt++) {
            // webpieces-disable no-unmanaged-exceptions -- a strategy decides per failure whether to retry
            // eslint-disable-next-line @webpieces/no-unmanaged-exceptions
            try {
                return await call(this.attemptTimeoutMs);
            } catch (err: unknown) {
                const error = toError(err);
                const retryable =
                    ctx.operation !== WRITE &&
                    ApiRegistry.classify(error, methodInfo) === CallOutcome.TRANSIENT_FAILURE;
                if (!retryable) {
                    // eslint-disable-next-line @webpieces/no-unmanaged-exceptions -- a definitive answer is rethrown unchanged
                    throw err;
                }
                if (attempt > this.maxRetries) {
                    if (attempt === 1) {
                        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions -- never retried, so nothing was exhausted
                        throw err;
                    }
                    throw new ApiRetriesExhaustedError(attempt, error);
                }
                await RetryStrategy.sleep(deadlines, delayMs);
                delayMs = Math.min(delayMs * this.delayMultiplier, this.maxDelayMs);
            }
        }
    }

    // webpieces-disable no-function-outside-class -- constructor argument guard
    private static requireWhole(name: string, value: number): void {
        if (!Number.isInteger(value) || value < 0) {
            throw new RangeError(`${name} must be a non-negative integer`);
        }
    }

    /** The backoff wait, on the client's scheduler. Its timer has fired, so there is nothing to cancel. */
    // webpieces-disable no-function-outside-class -- backoff timer
    private static sleep(deadlines: DeadlineScheduler, ms: number): Promise<void> {
        return new Promise<void>((resolve: () => void) => {
            deadlines.schedule(ms, resolve);
        });
    }
}
