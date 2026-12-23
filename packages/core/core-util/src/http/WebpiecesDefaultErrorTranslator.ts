import { ApiErrorBoundary } from '../errors/ApiErrorBoundary';
import { ApiErrorCodec } from '../errors/ApiErrorCodec';
import { ApiCodedError, ApiError } from '../errors/ApiError';
import { ClientRole } from '../errors/ClientRole';
import { ReceivedApiErrorRule } from '../errors/ReceivedApiErrorRule';
import { OAuthErrorResponse } from '../oauth/OAuthErrorResponse';
import { OAuthProtocolError } from '../oauth/OAuthProtocolError';
import { ApiCallTimeoutError } from './ApiCallTimeoutError';
import { ApiErrorHttpStatus, PublishedKind } from './ApiErrorHttpStatus';
import { ErrorTranslator } from './ErrorTranslator';
import { HttpHeader, HttpResponseDto, HttpResponseStatus } from './HttpResponseDto';

/**
 * THE webpieces default {@link ErrorTranslator} — ONE class, BOTH halves, used by the node server, by
 * every node client and by the browser bundle alike.
 *
 * It is what {@link ApiRegistry.getErrorTranslator} answers for a call no `CallScope` rung
 * (method, API, ALL) has a translator for, and it is
 * what an app's own translator calls to DECLINE an error:
 *
 * ```ts
 * private readonly fallback = new WebpiecesDefaultErrorTranslator();
 * ```
 *
 * so "no translator registered" and "a translator that does not claim this error" produce
 * byte-identical output. It lives in core-util, beside {@link ApiRegistry}, because core-util is
 * the package every API contract already depends on and the only one both a server and a browser
 * bundle can reach. Both halves needed nothing else: the outbound half wants
 * {@link ApiErrorBoundary} + {@link ApiErrorHttpStatus}, the inbound half wants
 * {@link ApiErrorCodec} + {@link ReceivedApiErrorRule}, and all four were already here.
 *
 * It holds no ROLE: who is receiving ({@link ClientRole}) is an argument of `fromWire`, supplied by
 * the client that read the response from its own setup, so one stateless instance serves a server's
 * clients and a browser's alike.
 *
 * Stateless, so {@link WEBPIECES_DEFAULT_ERROR_TRANSLATOR} is a shared instance — but constructing
 * your own costs nothing and reads better at a delegation site.
 */
export class WebpiecesDefaultErrorTranslator implements ErrorTranslator {
    /** Reason phrase for a client deadline; see {@link ApiCallTimeoutError}. Never 'Gateway Timeout'. */
    static readonly CALL_TIMEOUT_REASON = 'Network Timeout';

    private readonly boundary = new ApiErrorBoundary();

    private readonly genericMessages: Map<number, string> = new Map<number, string>([
        [266, 'End User Error'],
        [400, 'Bad Request'],
        [401, 'Unauthorized'],
        [403, 'Forbidden'],
        [404, 'Not Found'],
        [408, 'Request Timeout'],
        [409, 'Conflict'],
        [412, 'Precondition Failed'],
        [415, 'Unsupported Media Type'],
        [422, 'Unprocessable Content'],
        [426, 'Upgrade Required'],
        [429, 'Too Many Requests'],
        [500, 'Internal Server Error'],
        [501, 'Not Implemented'],
        [502, 'Bad Gateway'],
        [503, 'Service Unavailable'],
        [504, 'Gateway Timeout'],
        [566, 'Dependency Error'],
    ]);

    /**
     * SERVER: an exception in, the exact HTTP response out.
     *
     * The payload IS the answer. {@link ApiErrorBoundary.encode} has already applied both shared
     * rules — every non-`ApiError` publishes as `implementation`, a caller-local
     * `ApiConnectionError` publishes as `bad-gateway`, and only an `ApiEndUserError`'s own message
     * is disclosed — and the payload carries everything HTTP needs after that: `kind`, `statusCode`,
     * `edgeHttpStatus` and `retryAfterSeconds`. So there is no `instanceof` here and nothing
     * re-derived from the raw error; unknown throws come out as a 500 implementation failure and
     * caller-local connection failures as a transient 502, because that is what the payload says.
     *
     * The one exception is an {@link OAuthProtocolError}: its caller is an OAuth client, so it is
     * answered in the RFC shape by `OAuthErrorResponse`, not as a payload.
     *
     * An `ApiEndUserError` publishes 266 here, ALWAYS. Whether a particular REQUEST republishes that
     * as a real 4xx is a property of the CALLER, not of the error, so it is decided once per request
     * from `WebpiecesCoreHeaders.SURFACE` by the server boundary (`ExpressWrapper.handleError`) —
     * see {@link SurfaceEndUserStatus}. That is why this class takes no constructor argument any
     * more: the old `new ApiErrorHttpMapper('gui' | 'edge')` made every delegating app translator
     * responsible for repeating its router's mode, and repeating it wrongly was silent.
     */
    toWire(error: Error): HttpResponseDto {
        // An OAuth refusal is answered to an OAuth CLIENT, which parses the RFC 6749/6750 body and
        // never the ApiError envelope (#1176). Same renderer as every other OAuth boundary.
        if (error instanceof OAuthProtocolError) {
            return OAuthErrorResponse.toResponse(error, undefined);
        }
        const payload = this.boundary.encode(error);
        // The boundary never publishes kind 'connection' — that is the whole first rule above — so
        // this is the published subset ApiErrorHttpStatus.codeFor accepts.
        const kind = payload.kind as PublishedKind;
        const status = ApiErrorHttpStatus.codeFor(kind, payload.statusCode);
        const headers =
            payload.retryAfterSeconds !== undefined
                ? [new HttpHeader('retry-after', String(payload.retryAfterSeconds))]
                : [];
        return new HttpResponseDto(
            new HttpResponseStatus(status, this.reasonPhrase(error, status)),
            headers,
            payload,
        );
    }

    /**
     * The reason phrase for `error`. An {@link ApiCallTimeoutError} is THIS process's own client
     * deadline firing on an outbound call: no gateway was involved, so it is never titled
     * 'Gateway Timeout' (issue #1170). It keeps its 504 status and `dependency-timeout` payload —
     * retry semantics are unchanged — and only the human framing differs.
     */
    private reasonPhrase(error: Error, status: number): string {
        if (error instanceof ApiCallTimeoutError) {
            return WebpiecesDefaultErrorTranslator.CALL_TIMEOUT_REASON;
        }
        return this.genericMessage(status);
    }

    /**
     * CLIENT: the response in, a THROW out — or a silent return for an ordinary success.
     *
     * Called for EVERY response, 2xx included (see {@link ErrorTranslator.fromWire}). A 2xx that is
     * not 266 is exactly the case where webpieces has nothing to say, so it returns and the caller
     * gets its DTO. Everything else throws, which is what lets `ProxyClient` call this and then simply
     * stop — a failure response can never fall through to a typed caller.
     *
     * The rule applied is {@link ReceivedApiErrorRule}, shared verbatim with IPC: ordinary 4xx is MY
     * bug, ordinary 5xx is THEIRS, retry-relevant statuses retain their specific timeout/gateway/
     * backoff/unavailable meaning, 266 is the end user's own answer, a 426 `client-too-old` stays
     * {@link ApiClientTooOldError}, and a 401 depends on `role` (see {@link ClientRole}).
     *
     * @param role - who is receiving, declared at the client's setup. No default.
     */
    fromWire(response: HttpResponseDto, role: ClientRole): void {
        const code = response.status.code;
        if (code >= 200 && code < 300 && code !== 266) {
            return;
        }
        const decoded = this.decodeBody(response);
        const message =
            decoded?.message ?? this.fallbackMessage(response.body, response.status.reason);
        throw ReceivedApiErrorRule.adapt(
            role,
            code,
            message,
            decoded,
            this.retryAfterSeconds(response.headers),
        );
    }

    /** The reason phrase webpieces writes beside a status it chose itself. */
    genericMessage(code: number): string {
        return this.genericMessages.get(code) ?? 'Request Failed';
    }

    /**
     * A webpieces peer sends an {@link ApiErrorPayload}; a foreign responder sends anything at all.
     * The status is only believed when it AGREES with the kind the body claims — a body saying
     * `not-found` beside a 500 is a mismatched response, not a 404, and falls back to the status.
     */
    private decodeBody(response: HttpResponseDto): ApiError | undefined {
        if (!ApiErrorCodec.isPayload(response.body)) {
            return undefined;
        }
        const decoded = ApiErrorCodec.decode(response.body);
        if (!ApiErrorHttpStatus.hasCode(decoded)) {
            return undefined;
        }
        // `statusCode` is the 'coded' kind's own status, the one thing the shared table cannot know.
        const statusCode = decoded instanceof ApiCodedError ? decoded.statusCode : undefined;
        const declared = ApiErrorHttpStatus.codeFor(decoded.kind, statusCode);
        return declared === response.status.code ? decoded : undefined;
    }

    // webpieces-disable no-any-unknown -- HTTP response bodies are app-owned until this boundary safely inspects them
    private fallbackMessage(body: unknown, reason: string): string {
        if (typeof body === 'object' && body !== null) {
            const message = Object.getOwnPropertyDescriptor(body, 'message')?.value;
            if (typeof message === 'string' && message.length > 0) return message.slice(0, 4096);
        }
        return reason || 'Request Failed';
    }

    /** Parse either legal Retry-After form and bound untrusted guidance to one day. */
    private retryAfterSeconds(headers: readonly HttpHeader[]): number | undefined {
        const raw = headers.find(
            (header: HttpHeader) => header.name.toLowerCase() === 'retry-after',
        )?.value;
        if (raw === undefined) return undefined;
        const seconds = Number(raw.trim());
        if (Number.isFinite(seconds) && seconds >= 0) return Math.min(Math.ceil(seconds), 86_400);
        const at = Date.parse(raw);
        if (!Number.isFinite(at)) return undefined;
        return Math.min(Math.max(Math.ceil((at - Date.now()) / 1_000), 0), 86_400);
    }
}

/** Process-wide built-in instance — stateless, so one shared instance is enough. */
export const WEBPIECES_DEFAULT_ERROR_TRANSLATOR = new WebpiecesDefaultErrorTranslator();
