import { describe, it, expect } from 'vitest';
import {
    ApiDependencyError,
    ApiDownstreamBugError,
    ApiError,
    ApiImplementationBugError,
    ApiImplementationError,
    ApiRetriesExhaustedError,
} from './ApiError';
import { ApiErrorCodec } from './ApiErrorCodec';
import { ApiErrorHttpStatus } from '../http/ApiErrorHttpStatus';
import * as barrel from '../index';

/**
 * Issue #1573, items 2 and 3: the new `ApiDownstreamBugError` (566, `downstream-bug`), the deprecated
 * but behaviourally unchanged `ApiDependencyError`, and `ApiImplementationError` kept as a deprecated
 * alias of `ApiImplementationBugError`.
 */
describe('ApiDownstreamBugError: kind downstream-bug, HTTP 566, separate from ApiDependencyError', () => {
    it('publishes downstream-bug at 566 and decodes back to exactly itself', () => {
        const payload = ApiErrorCodec.encode(new ApiDownstreamBugError('private detail'));

        expect(payload.kind).toBe('downstream-bug');
        expect(payload.message).toBe('Downstream Bug');
        expect(ApiErrorHttpStatus.codeFor('downstream-bug')).toBe(566);
        expect(ApiErrorCodec.isPayload(payload)).toBe(true);
        expect(ApiErrorCodec.decode(payload).constructor).toBe(ApiDownstreamBugError);
    });

    it('is an ApiError but NOT an ApiDependencyError', () => {
        const error = new ApiDownstreamBugError('x');
        expect(error).toBeInstanceOf(ApiError);
        expect(error).not.toBeInstanceOf(ApiDependencyError);
    });

    it('the deprecated ApiDependencyError still publishes dependency/566 and decodes to itself', () => {
        const payload = ApiErrorCodec.encode(new ApiDependencyError('x'));
        expect(payload.kind).toBe('dependency');
        expect(ApiErrorHttpStatus.codeFor('dependency')).toBe(566);
        expect(ApiErrorCodec.decode(payload).constructor).toBe(ApiDependencyError);
    });

    it("a peer's retries-exhausted carries a plain Error placeholder, never a bug type", () => {
        const decoded = ApiErrorCodec.decode(ApiErrorCodec.encode(new ApiRetriesExhaustedError(2, new Error('x'))));
        expect(decoded).toBeInstanceOf(ApiRetriesExhaustedError);
        const lastError = (decoded as ApiRetriesExhaustedError).lastError;
        expect(lastError).not.toBeInstanceOf(ApiDependencyError);
        expect(lastError).not.toBeInstanceOf(ApiDownstreamBugError);
    });
});

describe('ApiImplementationError is a deprecated ALIAS of ApiImplementationBugError', () => {
    it('is the same class, so instanceof matches with either name in both directions', () => {
        const viaOldName = new ApiImplementationError('old spelling');
        const viaNewName = new ApiImplementationBugError('new spelling');

        expect(ApiImplementationError).toBe(ApiImplementationBugError);
        expect(viaOldName).toBeInstanceOf(ApiImplementationBugError);
        expect(viaNewName).toBeInstanceOf(ApiImplementationError);
        expect(viaOldName.name).toBe('ApiImplementationBugError');
        expect(ApiErrorCodec.encode(viaOldName).kind).toBe('implementation');
        expect(ApiErrorHttpStatus.codeFor('implementation')).toBe(500);
    });

    it('both names, and ApiDownstreamBugError, are exported from the package barrel', () => {
        expect(barrel.ApiImplementationError).toBe(ApiImplementationBugError);
        expect(barrel.ApiImplementationBugError).toBe(ApiImplementationBugError);
        expect(barrel.ApiDownstreamBugError).toBe(ApiDownstreamBugError);
    });
});
