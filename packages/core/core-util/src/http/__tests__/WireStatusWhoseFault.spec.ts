import { describe, it, expect } from 'vitest';
import { ClientRole } from '../../errors/ClientRole';
import {
    ApiBadGatewayError,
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
import { ApiErrorPayload } from '../../errors/ApiErrorCodec';
import { ReceivedApiErrorRule } from '../../errors/ReceivedApiErrorRule';
import { toError } from '../../lib/errorUtils';
import { ApiCallTimeoutError } from '../ApiCallTimeoutError';
import { CallContext } from '../CallStrategy';
import { WRITE } from '../HttpEndpointOptions';
import { HttpResponseDto, HttpResponseStatus } from '../HttpResponseDto';
import { WebpiecesDefaultErrorTranslator } from '../WebpiecesDefaultErrorTranslator';

/** Synthetic contract class: a call identity always names its contract CLASS (#1350). */
class SaveApi {}

/** One row of the SENDING table in issue #1565: what is thrown, what goes on the wire, what comes back. */
class SendingRow {
    constructor(
        readonly label: string,
        readonly thrown: Error,
        readonly kind: string,
        readonly status: number,
        // webpieces-disable no-any-unknown -- an error CLASS used only for an exact-constructor assertion
        readonly received: abstract new (...args: never[]) => Error,
    ) {}
}

const translator = new WebpiecesDefaultErrorTranslator();

const ROLES: ReadonlyArray<ClientRole> = [ClientRole.SERVER, ClientRole.END_USER_CLIENT];

const SENDING: ReadonlyArray<SendingRow> = [
    new SendingRow('a plain Error', new Error('pg password in here'), 'implementation', 500, ApiDownstreamBugError),
    new SendingRow(
        'ApiImplementationBugError',
        new ApiImplementationBugError('my bug'),
        'implementation',
        500,
        ApiDownstreamBugError,
    ),
    new SendingRow(
        'ApiDownstreamBugError',
        new ApiDownstreamBugError('the server behind me has a bug'),
        'downstream-bug',
        566,
        ApiDownstreamBugError,
    ),
    new SendingRow(
        'ApiDependencyError (deprecated, behaviour unchanged)',
        new ApiDependencyError('the server behind me has a bug'),
        'dependency',
        566,
        ApiDependencyError,
    ),
    new SendingRow(
        'ApiConnectionError (caller-local, at the server boundary)',
        new ApiConnectionError('ECONNREFUSED private-host:8443'),
        'bad-gateway',
        502,
        ApiBadGatewayError,
    ),
    new SendingRow(
        'ApiBadGatewayError',
        new ApiBadGatewayError('re-sent'),
        'bad-gateway',
        502,
        ApiBadGatewayError,
    ),
    new SendingRow(
        'ApiRetriesExhaustedError',
        new ApiRetriesExhaustedError(4, new ApiUnavailableError('booting')),
        'retries-exhausted',
        502,
        ApiRetriesExhaustedError,
    ),
    new SendingRow(
        'ApiDependencyTimeoutError',
        new ApiDependencyTimeoutError('slow'),
        'dependency-timeout',
        504,
        ApiDependencyTimeoutError,
    ),
    new SendingRow(
        'ApiCallTimeoutError',
        new ApiCallTimeoutError(30_000, new CallContext('SaveApi', 'save', WRITE, SaveApi)),
        'dependency-timeout',
        504,
        ApiDependencyTimeoutError,
    ),
    new SendingRow(
        'ApiUnavailableError',
        new ApiUnavailableError('booting'),
        'unavailable',
        503,
        ApiUnavailableError,
    ),
    new SendingRow(
        'ApiDependencyBackoffError',
        new ApiDependencyBackoffError('slow down', 12),
        'dependency-backoff',
        503,
        ApiDependencyBackoffError,
    ),
    new SendingRow(
        'ApiNotImplementedError',
        new ApiNotImplementedError('later'),
        'not-implemented',
        501,
        ApiDownstreamBugError,
    ),
];

class WireStatusHarness {
    caught(dto: HttpResponseDto, role: ClientRole): Error {
        // eslint-disable-next-line @webpieces/no-unmanaged-exceptions -- this helper IS the catch
        try {
            translator.fromWire(dto, role);
        } catch (err: unknown) {
            const error = toError(err);
            return error;
        }
        throw new Error(`fromWire returned for HTTP ${dto.status.code}; it was expected to throw`);
    }

    /** A proxy (Cloudflare) kept the status and replaced the body with its own HTML page. */
    bodiless(code: number): HttpResponseDto {
        return new HttpResponseDto(
            new HttpResponseStatus(code, ''),
            [{ name: 'content-type', value: 'text/html' }],
            '<html><title>example.com | 502: Bad gateway</title></html>',
        );
    }
}

const harness = new WireStatusHarness();

/**
 * Issue #1565: the wire status says WHOSE fault an error is, and every status a proxy may rewrite
 * (502, 504) is transient. 500 = this server's bug, 566 = a downstream server's bug, 502/503/504 =
 * transient.
 */
describe('the sending table round-trips through toWire -> fromWire', () => {
    for (const row of SENDING) {
        for (const role of ROLES) {
            it(`${row.label} -> ${row.kind} ${row.status} -> ${row.received.name} (${role})`, () => {
                const wire = translator.toWire(row.thrown);

                expect(wire.status.code).toBe(row.status);
                expect((wire.body as ApiErrorPayload).kind).toBe(row.kind);

                const received = harness.caught(wire, role);
                // EXACT class: an ApiBadGatewayError IS-A ApiDependencyError, so instanceof would
                // hide precisely the confusion this issue fixes.
                expect(received.constructor).toBe(row.received);
            });
        }
    }

    it('a connection failure is never published as implementation, and never names the host', () => {
        const wire = translator.toWire(new ApiConnectionError('ECONNREFUSED private-host:8443'));

        expect((wire.body as ApiErrorPayload).kind).not.toBe('implementation');
        expect(wire.status.code).not.toBe(500);
        expect(JSON.stringify(wire.body)).not.toContain('private-host');
    });

    it('566 has its own reason phrase', () => {
        expect(translator.toWire(new ApiDependencyError('x')).status.reason).toBe('Dependency Error');
        expect(translator.toWire(new ApiDownstreamBugError('x')).status.reason).toBe('Dependency Error');
    });

    it('ApiDownstreamBugError is NOT an ApiDependencyError: the two are separate classes (#1573)', () => {
        expect(new ApiDownstreamBugError('x')).not.toBeInstanceOf(ApiDependencyError);
    });
});

describe('a proxy rewrote the body: the bare status still says whose fault it is', () => {
    for (const role of ROLES) {
        it(`a bodiless 502 is the transient ApiBadGatewayError (${role})`, () => {
            expect(harness.caught(harness.bodiless(502), role).constructor).toBe(ApiBadGatewayError);
        });

        it(`a bodiless 504 is the transient ApiDependencyTimeoutError (${role})`, () => {
            expect(harness.caught(harness.bodiless(504), role).constructor).toBe(
                ApiDependencyTimeoutError,
            );
        });

        it(`a bodiless 566 is still a downstream BUG, ApiDownstreamBugError (${role})`, () => {
            const error = harness.caught(harness.bodiless(566), role);

            expect(error.constructor).toBe(ApiDownstreamBugError);
            expect(error.message).toContain('566');
        });
    }

    it('a 566 whose body claims a different kind is not believed; 566 still decides', () => {
        const mismatched = new HttpResponseDto(
            new HttpResponseStatus(566, 'Dependency Error'),
            [],
            new ApiErrorPayload('not-found', 'claims 404'),
        );

        expect(harness.caught(mismatched, ClientRole.SERVER).constructor).toBe(ApiDownstreamBugError);
    });
});

describe('an OLDER webpieces receiver, whose table still says dependency -> 502', () => {
    /**
     * An older `decodeBody` computes `codeFor('dependency') === 502`, sees 566 on the wire, and drops
     * the body for disagreeing. What it then hands the shared rule is the bare status with no decoded
     * error — exactly this call. It must land on the downstream-BUG verdict (ApiDownstreamBugError
     * since #1573), never on a 4xx or 502 path.
     */
    for (const role of ROLES) {
        it(`decodes a bare 566 as a downstream bug, ApiDownstreamBugError (${role})`, () => {
            const error = ReceivedApiErrorRule.adapt(role, 566, 'Dependency Error', undefined);

            expect(error.constructor).toBe(ApiDownstreamBugError);
        });
    }
});
