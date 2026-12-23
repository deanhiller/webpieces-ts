import { ApiErrorCodec, ApiErrorPayload } from './ApiErrorCodec';
import { ApiConnectionError, ApiError } from './ApiError';

/**
 * The ONE rule every outbound protocol boundary (HTTP server, MCP, IPC, streams) applies to a
 * thrown error before rendering it: an error in, the exact wire payload out.
 *
 * ONE method, because there is exactly one question — "what does THIS service publish for this
 * error?" — and it used to be asked three times per failure (`statusFor`, `logOperatorDetail`,
 * `encode`), each re-classifying the same throw. Everything an adapter needs afterwards is ON the
 * returned {@link ApiErrorPayload}: `kind`, `message`, `statusCode`, `edgeHttpStatus` and
 * `retryAfterSeconds`. No adapter re-derives anything from the raw error.
 *
 * Two rules, and they are the whole class:
 *
 * 1. CLASSIFICATION. A connection failure is OUR outbound call getting no response at all — the
 *    server behind us could not be reached. That is TRANSIENT, not a bug in this service, so an
 *    {@link ApiConnectionError} publishes as `bad-gateway` (HTTP 502, "could not reach the thing
 *    behind me"), never as `connection` (a caller-local kind with no wire meaning) and never as
 *    `implementation` (500 would page THIS team for a network blip and tell every receiver "do not
 *    retry"). 502 is also a status a proxy may rewrite, and a rewritten bodiless 502 still decodes
 *    as `ApiBadGatewayError` — the same verdict (issue #1565). That rule is deliberately NOT in
 *    {@link ApiErrorCodec}, which encodes a value faithfully; it belongs to the boundary that owns
 *    the failure.
 * 2. DISCLOSURE. Only an `ApiEndUserError`'s own message is ever published; everything else gets
 *    allowlisted generic text by kind (see {@link ApiErrorCodec}).
 *
 * Nothing here SUBSTITUTES an object for the value that was thrown: the thrown error survives to
 * every consumer, so an app can still `instanceof` its own error class. Classification is a VALUE
 * computed from the thrown error, never a wrapper around it.
 *
 * OPERATOR LOGGING IS NOT HERE, on purpose. `LogApiCall` (via `LogApiFilter` on the server and
 * `ProxyClient` on a client) already writes one `[API-{side}-resp-FAIL]` / `-OTHER` line per failed
 * call, WITH the request, the identity and the timing. A second bare line at the protocol edge was
 * the exact defect `ErrorLogFilter` was deleted for, one layer down. An edge with no filter above it
 * (MCP bearer verification, Origin, a malformed body, `tools/list`) wraps its own work in
 * `LogApiCall` instead.
 */
export class ApiErrorBoundary {
    /**
     * The wire payload THIS service publishes for `error`.
     *
     * A non-`ApiError` — an app's own `MyLibError extends Error`, a library's error, anything at all
     * — publishes as a bare `implementation` failure; a caller-local {@link ApiConnectionError}
     * publishes as a bare `bad-gateway`. Neither the error's own text nor a downstream host name can
     * reach the wire.
     */
    encode(error: Error): ApiErrorPayload {
        if (error instanceof ApiConnectionError) {
            return new ApiErrorPayload('bad-gateway', 'Bad Gateway');
        }
        if (error instanceof ApiError) {
            return ApiErrorCodec.encode(error);
        }
        return new ApiErrorPayload('implementation', 'Internal Error');
    }
}
