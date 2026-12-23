import { ApiError, ApiErrorKind } from '../errors/ApiError';

/**
 * Every kind that HAS an HTTP status. `'connection'` is excluded on purpose: a caller-local
 * connection failure is never published as itself — `ApiErrorBoundary.encode` publishes it as
 * `bad-gateway` — so asking this table for its status is a bug the COMPILER now rejects rather
 * than a `throw` at the bottom of a switch.
 */
export type PublishedKind = Exclude<ApiErrorKind, 'connection'>;

/** An {@link ApiError} that {@link ApiErrorHttpStatus.hasCode} has proved carries an HTTP status. */
export type PublishedApiError = ApiError & { readonly kind: PublishedKind };

/** HTTP-only adapter: semantic errors themselves have no protocol status property. */
export class ApiErrorHttpStatus {
    /**
     * CLIENT direction. A client that just DECODED a payload holds an `ApiError`, and needs to know
     * whether the status it received agrees with the kind the body claims. This narrows the error to
     * the kinds {@link codeFor} accepts, so the pair reads as one guarded call with no cast.
     */
    // webpieces-disable no-function-outside-class -- stateless mapping predicate
    static hasCode(error: ApiError): error is PublishedApiError {
        return error.kind !== 'connection';
    }

    /**
     * The ONE status table, keyed by the published kind. `statusCode` is the `'coded'` kind's own
     * status — it travels on {@link ApiErrorPayload.statusCode} and on `ApiCodedError.statusCode`,
     * so both directions can supply it without this table reaching back into the error object.
     *
     * WHOSE FAULT, and why 566 (issue #1565). The status alone must say whose fault an error is, and
     * every status a proxy may rewrite must be transient — Cloudflare, for one, replaces an origin's
     * 502 and 504 body with its own HTML page, so a receiver may only ever see the bare status:
     *
     * - 500 = THIS server has a bug (`implementation`).
     * - 566 = a DOWNSTREAM server has a bug (`downstream-bug`, and the deprecated `dependency`).
     *   webpieces-owned, like 266. RFC 9110 makes a client treat an unrecognised 5xx as 500, so a
     *   foreign client reads "server error, do not retry" — the right verdict — and a bodiless 566
     *   still decodes as `ApiDownstreamBugError` through `ReceivedApiErrorRule`'s >= 500 fallback.
     * - 502 / 503 / 504 = the TRANSIENT family. Losing the body of one of these is harmless: a
     *   bodiless 502 decodes as `ApiBadGatewayError`, which is what a 502 sender means anyway.
     */
    // webpieces-disable no-function-outside-class -- stateless mapping shared by HTTP adapters
    static codeFor(kind: PublishedKind, statusCode?: number): number {
        switch (kind) {
            case 'end-user':
                return 266;
            case 'bad-request':
                return 400;
            case 'unauthorized':
                return 401;
            case 'forbidden':
                return 403;
            case 'not-found':
            case 'endpoint-not-found':
                return 404;
            case 'request-timeout':
                return 408;
            case 'conflict':
                return 409;
            case 'precondition-failed':
                return 412;
            case 'unsupported-media-type':
                return 415;
            case 'unprocessable':
                return 422;
            case 'rate-limited':
                return 429;
            case 'implementation':
                return 500;
            case 'not-implemented':
                return 501;
            case 'coded':
                // A 'coded' failure whose status did not survive the wire is an internal failure to
                // this adapter, not a status it may invent.
                return statusCode ?? 500;
            case 'dependency':
            case 'downstream-bug':
                // NOT 502: a proxy may rewrite a 502, and a downstream BUG must never arrive as the
                // transient `ApiBadGatewayError` a bodiless 502 decodes to (#1565).
                return 566;
            case 'bad-gateway':
            // 502, never 503: a 503 invites generic clients and load balancers to retry, and
            // retries-exhausted exists precisely so that retries happen at ONE layer.
            case 'retries-exhausted':
                return 502;
            case 'unavailable':
            case 'dependency-backoff':
                return 503;
            case 'dependency-timeout':
                return 504;
        }
    }
}
