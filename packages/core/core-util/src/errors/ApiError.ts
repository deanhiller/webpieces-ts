import { ApiCallSite } from './ApiCallSite';
import { CallMode } from './CallMode';

export type ApiErrorKind =
    | 'end-user'
    | 'bad-request'
    | 'unauthorized'
    | 'forbidden'
    | 'not-found'
    | 'endpoint-not-found'
    | 'request-timeout'
    | 'rate-limited'
    | 'conflict'
    | 'unprocessable'
    | 'precondition-failed'
    | 'unsupported-media-type'
    | 'not-implemented'
    | 'coded'
    | 'implementation'
    | 'dependency'
    | 'downstream-bug'
    | 'bad-gateway'
    | 'unavailable'
    | 'dependency-timeout'
    | 'dependency-backoff'
    | 'retries-exhausted'
    | 'connection';

/** Category for portable API failures. Concrete subclasses alone define protocol mappings. */
export abstract class ApiError extends Error {
    abstract readonly kind: ApiErrorKind;
    public subType?: string;

    /**
     * Where the app called the generated client method that rejected with this error — present only
     * on an error a generated api client (HTTP, IPC or Cloud Tasks) rejected with. Set by
     * {@link ApiCallSite.attachTo} as a NON-ENUMERABLE own property, so it never reaches JSON or a
     * structured log; `declare` emits no field, so an error that never failed a client call carries
     * no `callSite` key at all. See {@link ApiCallSite} for why it is not `cause`.
     */
    declare readonly callSite?: ApiCallSite;

    /**
     * Whether the user was waiting on the generated client call that rejected with this error
     * (#1293) — `CallMode.BACKGROUND` for a client built with a background `ClientConfig`. Set by
     * {@link CallModeMarker.attachTo} as a NON-ENUMERABLE own property, exactly like
     * {@link callSite}; an error that never failed a client call carries no `callMode` key.
     */
    declare readonly callMode?: CallMode;

    constructor(message: string, cause?: Error) {
        super(message, { cause });
        this.name = new.target.name;
    }
}

export class ApiNotFoundError extends ApiError {
    override readonly kind: ApiErrorKind = 'not-found';
}
// webpieces-disable no-deprecated-tag -- the repo owner authorized this deprecation on issue #1573 (too much consumer code uses it)
/** @deprecated Ambiguous: authors threw it for "busy", "retry later", "not configured", "unreachable"
 * AND "the server I called has a bug" alike, and since #1567 it publishes 566 — "a downstream server
 * has a BUG" — so most of those uses are wrong on the wire (issue #1573). Pick the specific type:
 *
 * - the server I called has a bug -> {@link ApiDownstreamBugError} (566). The RECEIVER makes it
 *   from a received 500/566; app code should almost never construct it by hand.
 * - the server I called is busy / down / slow / unreachable, or a gateway failed -> a transient type:
 *   {@link ApiUnavailableError}, {@link ApiDependencyBackoffError}, {@link ApiDependencyTimeoutError},
 *   {@link ApiBadGatewayError}, {@link ApiConnectionError}.
 * - "retry this task later" inside a `@PubSub` handler -> a transient type, never a bug type.
 * - THIS process has a bug -> your own custom error class, or {@link ApiImplementationBugError}.
 *
 * Kept (not deleted, not abstract) by an explicit human decision on #1573, because too much consumer
 * code uses it today. Its behaviour is UNCHANGED: it still publishes `kind: 'dependency'` / 566 and a
 * received `dependency` body still decodes back to this class, and the transient types still extend
 * it. The framework itself no longer constructs it except when decoding an incoming `dependency`.
 */
export class ApiDependencyError extends ApiError {
    override readonly kind: ApiErrorKind = 'dependency';
}

/**
 * The server THIS process called has a BUG: it answered 500 (its `ApiImplementationBugError`), 566,
 * or any 5xx other than the transient 502/503/504 family. Wire kind `downstream-bug`, HTTP **566**
 * (issue #1573).
 *
 * WHO MAKES IT: the RECEIVER — `ReceivedApiErrorRule.adapt`, over HTTP and IPC alike. Application code
 * should essentially never construct it by hand; if your own code has a bug, throw your own error
 * class (or {@link ApiImplementationBugError}). It passes through every further hop AS-IS, so a chain
 * of services keeps attributing the bug to the one that actually broke.
 *
 * WHY IT IS ASYMMETRIC: the server with the bug answers 500, which counts against ITS SLA; every
 * receiver records 566, a hit on its DOWNSTREAM's SLA, so its own failure metrics stay clean.
 *
 * It extends {@link ApiError} DIRECTLY and is NOT an {@link ApiDependencyError}: `instanceof
 * ApiDependencyError` does not match it. An older webpieces receiver that does not know the
 * `downstream-bug` kind decodes it as an internal error, but over HTTP still sees status 566 (and
 * over IPC derives 500 from that internal error), so its rule for 500 and above still produces
 * "the other side has a bug".
 *
 * Classified `CallOutcome.FAILURE` (repeating will not fix a bug) and, on a `@PubSub` route, acked
 * with 200 by the default queue-retry verdict so Cloud Tasks / Scheduler do not replay it.
 *
 * | Situation | Error |
 * |---|---|
 * | This process has a bug | your own error class (preferred), or {@link ApiImplementationBugError} -> 500 |
 * | The server I called answered 500 / 566 | `ApiDownstreamBugError` (made by the receiver) -> 566 |
 * | The server I called is busy / down / slow / unreachable, or a gateway failed | a transient type |
 * | "Retry this task later" in a `@PubSub` handler | a transient type, never a bug type |
 *
 * Do not catch a framework error just to change its type — that loses the transient-vs-bug
 * distinction. If you must wrap, chain the original as `cause`.
 */
export class ApiDownstreamBugError extends ApiError {
    override readonly kind = 'downstream-bug' as const;
}
/** A retry-eligible HTTP 502/proxy failure, distinct from a generic dependency defect. */
export class ApiBadGatewayError extends ApiDependencyError {
    override readonly kind = 'bad-gateway' as const;
}
export class ApiUnavailableError extends ApiDependencyError {
    override readonly kind = 'unavailable' as const;
}
export class ApiDependencyTimeoutError extends ApiDependencyError {
    override readonly kind = 'dependency-timeout' as const;
}

/**
 * A `RetryStrategy` retried a TRANSIENT failure and ran out of attempts. Thrown ONLY by the strategy,
 * and only when it actually retried — a single attempt rethrows its own error unchanged. `cause` is
 * the LAST attempt's error.
 *
 * **BE VERY CAREFUL — in general, do NOT retry at lower levels.** This error exists only because
 * someone registered a `RetryStrategy` (see the same warning there). Before you do, trace every call
 * path UP to its edge and confirm that the edge has no retry strategy. Each of these edges already
 * retries the whole stack, and that is the perfect place for it:
 * 1. **GUI** — a human sees the error or timeout and clicks again.
 * 2. **Cloud Tasks** — the queue's retry config redelivers the task.
 * 3. **MCP** — the AI calling the tool retries from its end.
 * 4. **Cron (Cloud Scheduler)** — the job's own retry config.
 * A retry in code under any of them chains retries on retries.
 *
 * **Per call path — only if REALLY needed.** Strategies register per API or method, so a contract
 * called from both an RPC handler and a `@PubSub` handler cannot choose by registration alone. The
 * calling path decides instead: it sets a trusted in-process key, and the registered strategy reads it
 * (full example on `RetryStrategy`):
 * ```ts
 * RequestContext.putTrusted(RETRY_HERE, true); // RPC handler only
 * const perPath: CallStrategy<unknown> = (call, ctx, deadlines) =>
 *     RequestContext.getTrusted(RETRY_HERE) === true ? retry.run(call, ctx, deadlines) : call(30_000);
 * ```
 *
 * **What it means:** a TRANSIENT failure was retried and every retry also failed transiently. Its
 * cause is a downstream outage, NOT a bug.
 *
 * Classified `CallOutcome.FAILURE` only as anti-amplification — "this layer already retried, do not
 * retry again on top" — never as a bug verdict. Retries happen at ONE layer; without it, 4 attempts
 * x 4 attempts x 4 attempts across three hops is 64 calls into a struggling dependency. For the same
 * reason it publishes HTTP 502 (Bad Gateway: "the thing behind me failed"), not 503 — generic clients
 * and load balancers retry a 503. On a `@PubSub` route it keeps that 502 (it is NOT acked with 200 like
 * a bug, #1568), so the GCP queue's or scheduler's own retry policy decides whether to try again.
 *
 * 502 puts it in the TRANSIENT family on the wire, NOT beside a downstream bug: a dependency BUG
 * publishes 566 (`ApiDownstreamBugError`), and 502 is a status a proxy may rewrite (issue #1565). What
 * failed underneath WAS transient; only the "do not retry again" instruction is carried by the body.
 * A webpieces peer decodes `kind: 'retries-exhausted'` back into this class (see
 * {@link ApiRetriesExhaustedError.received}), so the upstream classifies it FAILURE and does not
 * retry; a foreign caller — or a webpieces receiver behind a proxy that replaced the body — just
 * sees a 502, which decodes as `ApiBadGatewayError`.
 */
export class ApiRetriesExhaustedError extends ApiDependencyError {
    override readonly kind = 'retries-exhausted' as const;

    constructor(
        public readonly attempts: number,
        public readonly lastError: Error,
    ) {
        super(`gave up after ${attempts} attempts: ${lastError.message}`, lastError);
    }

    /**
     * The error as DECODED from a peer's wire payload. The peer published neither its attempt count
     * nor its last error (an operator message never crosses the wire), so `attempts` is 0 — "unknown,
     * a peer gave up" — and `lastError` carries the published message.
     */
    // webpieces-disable no-function-outside-class -- wire-decode factory owned by this error
    static received(message: string): ApiRetriesExhaustedError {
        // A plain Error, not a bug type: what the peer exhausted was a TRANSIENT failure, and the
        // peer did not say which one.
        const error = new ApiRetriesExhaustedError(0, new Error(message));
        error.message = message;
        return error;
    }
}

/**
 * THIS process has a BUG: an invariant broke, an impossible state was reached, or a non-Api error
 * escaped. Wire kind `implementation`, HTTP **500** — which counts against THIS server's SLA.
 * (Renamed from `ApiImplementationError` on issue #1573 so the name says "bug", like
 * {@link ApiDownstreamBugError}.)
 *
 * Prefer your app's OWN custom error class for a bug; any non-Api error is published exactly like
 * this one. This class is the framework's spelling of the same verdict.
 *
 * DELIBERATELY ASYMMETRIC across a hop: it goes OUT as 500 and arrives on the other end as
 * {@link ApiDownstreamBugError} (566) — the receiver did not have the bug, its downstream did. Over
 * IPC the same rule applies: a bug on the PEER arrives here as `ApiDownstreamBugError`, never as this
 * class. A receiver holds THIS class only when the bug is its own: it sent a bad request (a received
 * 4xx), a server's own credential was refused (a received 401), or it got a gRPC code it does not
 * understand.
 *
 * | Situation | Error |
 * |---|---|
 * | This process has a bug | your own error class (preferred), or `ApiImplementationBugError` -> 500 |
 * | The server I called answered 500 / 566 | {@link ApiDownstreamBugError} (made by the receiver) -> 566 |
 * | The server I called is busy / down / slow / unreachable, or a gateway failed | a transient type |
 * | "Retry this task later" in a `@PubSub` handler | a transient type, never a bug type |
 *
 * Do not catch a framework error just to rewrap it as this class — that turns a transient failure
 * into a bug and the queue stops retrying it. If you must wrap, chain the original as `cause`.
 *
 * `serverError` is true only on an error DECODED from a peer's `implementation` payload.
 */
export class ApiImplementationBugError extends ApiError {
    override readonly kind = 'implementation' as const;

    constructor(
        message: string,
        cause?: Error,
        public readonly serverError = false,
    ) {
        super(message, cause);
    }
}

// webpieces-disable no-deprecated-tag -- the repo owner authorized this deprecation on issue #1573 (too much consumer code uses it)
/** @deprecated Renamed to {@link ApiImplementationBugError} (issue #1573). This is the SAME class
 * under its old name — `instanceof` matches with either spelling — kept by an explicit human decision
 * because too much consumer code uses it. New code writes `ApiImplementationBugError`.
 */
export const ApiImplementationError = ApiImplementationBugError;
// webpieces-disable no-deprecated-tag -- the repo owner authorized this deprecation on issue #1573 (too much consumer code uses it)
/** @deprecated Renamed to {@link ApiImplementationBugError} (issue #1573). */
export type ApiImplementationError = ApiImplementationBugError;

export class ApiRateLimitedError extends ApiError {
    override readonly kind = 'rate-limited' as const;
}
export class ApiForbiddenError extends ApiError {
    override readonly kind = 'forbidden' as const;
}
export class ApiRequestTimeoutError extends ApiError {
    override readonly kind = 'request-timeout' as const;
}

/**
 * A caller-local connection failure. HTTP servers normalize this to ApiImplementationBugError.
 *
 * `message` is the developer text (it names the url and the transport's own reason); `userMessage`
 * is the stable text an app renders verbatim to an end user, matching `ApiCallTimeoutError.userMessage`
 * so the two transport failures read consistently.
 */
export class ApiConnectionError extends ApiError {
    static readonly USER_MESSAGE =
        "We couldn't reach the server. Please check your network connection and try again.";

    override readonly kind = 'connection' as const;
    /** End-user text; `message` stays the developer text. */
    readonly userMessage: string = ApiConnectionError.USER_MESSAGE;
}

/** The API operation is missing, distinct from an absent domain entity. */
export class ApiEndpointNotFoundError extends ApiNotFoundError {
    override readonly kind = 'endpoint-not-found' as const;
}

/**
 * The HTTP status an API EDGE answers for an {@link ApiEndUserError}. End-user outcomes only, so
 * nobody tunnels a 5xx/401/403/429 through the end-user channel (auth, rate limiting and dependency
 * failure keep their own types). Extend deliberately.
 */
export type EdgeHttpStatus = 400 | 404 | 409 | 422;

/**
 * Expected mistake by the ACTOR driving the call: the input was well-formed but wrong in a way the actor
 * must fix (for example "the two passwords you entered do not match"). The actor may be a human user in
 * a GUI OR an LLM calling an MCP tool; the same class serves both. Its message is deliberately
 * caller-safe and is the only ApiError message published verbatim: `ApiErrorCodec` keeps it (and
 * `errorCode`) across every remote hop, so a downstream service's text reaches the GUI or the model
 * byte-for-byte.
 *
 * `edgeHttpStatus` travels the same way. It is what a partner-facing API edge (an http-server router
 * in `'edge'` end-user-status mode) answers instead of 266, so one throw site serves both a GUI and a
 * published REST contract: `throw new ApiEndUserError('That report does not exist', 'report_not_found', 404)`.
 * GUI edges ignore it and keep answering 266.
 */
export class ApiEndUserError extends ApiError {
    override readonly kind = 'end-user' as const;

    constructor(
        message: string,
        public errorCode?: string,
        public edgeHttpStatus?: EdgeHttpStatus,
        cause?: Error,
    ) {
        super(message, cause);
        this.subType = 'USER_ERROR';
    }

    /** Narrows a dynamic value (for example one read off the wire) to a legal {@link EdgeHttpStatus}. */
    // webpieces-disable no-function-outside-class -- stateless status guard; webpieces-disable no-any-unknown -- wire values are narrowed here
    static isEdgeHttpStatus(value: unknown): value is EdgeHttpStatus {
        return value === 400 || value === 404 || value === 409 || value === 422;
    }
}

/**
 * Invalid API caller input (malformed, or failed validation). `message` is operator-only diagnostic
 * text and may name internals; it is never published. `callerMessage` (plus `field`) is what a GUI OR
 * an MCP model is shown so it can correct its input, so throw sites that want the caller to
 * self-correct MUST set it.
 */
export class ApiBadRequestError extends ApiError {
    override readonly kind = 'bad-request' as const;

    constructor(
        message: string,
        public field?: string,
        public callerMessage?: string,
        cause?: Error,
    ) {
        super(message, cause);
    }
}

export class ApiUnauthorizedError extends ApiError {
    override readonly kind = 'unauthorized' as const;

    constructor(message: string, subType?: string, cause?: Error) {
        super(message, cause);
        this.subType = subType;
    }
}

export class ApiDependencyBackoffError extends ApiDependencyError {
    override readonly kind = 'dependency-backoff' as const;

    constructor(
        message: string,
        public retryAfterSeconds = 30,
        cause?: Error,
    ) {
        super(message, cause);
    }
}

/** The request conflicts with the current state of the target resource (HTTP 409). */
export class ApiConflictError extends ApiError {
    override readonly kind = 'conflict' as const;
}

/** The request was well-formed but semantically unprocessable (HTTP 422). */
export class ApiUnprocessableError extends ApiError {
    override readonly kind = 'unprocessable' as const;
}

/** A caller-supplied precondition (for example If-Match) did not hold (HTTP 412). */
export class ApiPreconditionFailedError extends ApiError {
    override readonly kind = 'precondition-failed' as const;
}

/** The request body is in a media type this operation does not accept (HTTP 415). */
export class ApiUnsupportedMediaTypeError extends ApiError {
    override readonly kind = 'unsupported-media-type' as const;
}

/** The operation exists in the contract but this server does not implement it (HTTP 501). */
export class ApiNotImplementedError extends ApiError {
    override readonly kind = 'not-implemented' as const;
}

/** Builds the tuple [0, 1, ..., N-1]; tail-recursive so TypeScript can reach 600. */
type StatusRange<N extends number, Acc extends number[] = []> = Acc['length'] extends N
    ? Acc
    : StatusRange<N, [...Acc, Acc['length']]>;

/**
 * Every integer from 100 through 599 as a literal union. `new ApiCodedError(msg, 600)`,
 * `new ApiCodedError(msg, 99)` and `new ApiCodedError(msg, 404.5)` do not compile; a dynamic
 * `number` must be narrowed with {@link ApiCodedError.isStatusCode} first.
 */
export type ApiStatusCode = Exclude<StatusRange<600>[number], StatusRange<100>[number]>;

/**
 * Catch-all carrying an explicit protocol status for outcomes no named ApiError covers. Any code in
 * 100-599 is accepted, including one a named class already owns. `statusCode` and `errorCode` survive
 * every remote hop through `ApiErrorCodec`; `message` stays operator-only like every other non
 * end-user kind. A status below 500 is a caller outcome (except 408 and 429, which mirror
 * `ApiRequestTimeoutError` and `ApiRateLimitedError`); 500 and above is a server/dependency fault.
 */
export class ApiCodedError extends ApiError {
    override readonly kind = 'coded' as const;

    constructor(
        message: string,
        public readonly statusCode: ApiStatusCode,
        public errorCode?: string,
        cause?: Error,
    ) {
        super(message, cause);
    }

    /** Narrows a dynamic number (for example one read off the wire) to a legal status code. */
    // webpieces-disable no-function-outside-class -- stateless status guard; webpieces-disable no-any-unknown -- wire and app values are narrowed here
    static isStatusCode(value: unknown): value is ApiStatusCode {
        return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599;
    }

    /** True when the status describes the caller's mistake rather than a fault on the serving side. */
    isCallerError(): boolean {
        return this.statusCode < 500 && this.statusCode !== 408 && this.statusCode !== 429;
    }
}

/**
 * The CALLER's build is too old for this server: HTTP **426 Upgrade Required**, errorCode
 * {@link ApiClientTooOldError.CODE}. It means "upgrade", never "bug".
 *
 * WHO THROWS IT: a server gate that compares the build the caller DECLARED (a header, a version in
 * the request) against the minimum this server still supports. Every webpieces client and server
 * deployed separately hits this skew (a browser tab left open across a release, a mobile WebView
 * pinned to an old bundle), and only the SERVER can tell that its caller is too old.
 *
 * WHY 426 AND NOT 266: a 266 means "the user must fix something" and its message is shown verbatim,
 * so a bundle built before the gate existed would print the server's developer text as a user
 * instruction. A non-266 status reaches every bundle already in the field as a non-user failure.
 *
 * WHAT RECEIVERS DO: `ReceivedApiErrorRule` decodes it back into THIS type on every hop
 * (server-to-server and browser, HTTP and IPC) instead of the `ApiImplementationBugError` an ordinary
 * received 4xx becomes. A client treats it as "reload / install the new build", never as a red bug
 * dialog. It pairs with `allowUpgradeInFlight` (`HttpEndpointOptions`), which declares which calls
 * an upgrade may cut off: that flag is the client deciding WHEN it may upgrade, this error is the
 * server saying that it MUST.
 *
 * NO user-facing copy: `message` is developer text like every non-end-user kind (it is not published
 * across the wire), and the receiving client owns the wording it shows. The status and the code are
 * FIXED here, so a throw site cannot send a 426 that the receivers would not recognise.
 *
 * It is an {@link ApiCodedError} on purpose: the wire form is exactly `kind: 'coded'`,
 * `statusCode: 426`, `errorCode: 'client-too-old'`, which is what an app's own hand-rolled
 * client-too-old error already publishes, so a bundle in the field and a server on the new release
 * agree without either side changing its payload.
 */
export class ApiClientTooOldError extends ApiCodedError {
    /** The fixed `errorCode`; together with status 426 it is what a receiver matches on. */
    static readonly CODE = 'client-too-old';
    /** HTTP 426 Upgrade Required. */
    static readonly STATUS_CODE = 426;

    constructor(message: string, cause?: Error) {
        super(message, ApiClientTooOldError.STATUS_CODE, ApiClientTooOldError.CODE, cause);
    }

    /** True when a coded failure's status and code are this error's wire identity. */
    // webpieces-disable no-function-outside-class -- stateless wire-identity predicate
    static matches(statusCode: number, errorCode: string | undefined): boolean {
        return (
            statusCode === ApiClientTooOldError.STATUS_CODE &&
            errorCode === ApiClientTooOldError.CODE
        );
    }
}
