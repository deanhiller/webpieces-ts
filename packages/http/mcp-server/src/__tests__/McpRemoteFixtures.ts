import { Mcp } from '@webpieces/core-util';
import { AuthenticatedMachineIdentity } from '@webpieces/http-routing';
import { ClientRole, WpAuthorization, AuthorizationType, WpAuth, oidcSvcs, OidcAuthMethod, OidcAuthMethods, jwt as jwtAuth } from '@webpieces/core-util';
import 'reflect-metadata';
import { injectable } from 'inversify';
import { ApiBadRequestError, ApiCodedError, ApiConflictError, ApiConnectionError, ApiDependencyBackoffError, ApiDependencyTimeoutError, ApiDownstreamBugError, ApiEndpointNotFoundError, ApiEndUserError, ApiErrorCodec, ApiErrorHttpStatus, ApiForbiddenError, ApiImplementationBugError, ApiNotFoundError, ApiNotImplementedError, ApiPath, ApiType, ApiPreconditionFailedError, ApiRateLimitedError, ApiRequestTimeoutError, ApiRetriesExhaustedError, ApiUnauthorizedError, ApiUnavailableError, ApiUnprocessableError, ApiUnsupportedMediaTypeError, ContextKey, Endpoint, ErrorTranslator, Filter, WebpiecesDefaultErrorTranslator, HttpResponseDto, LogLevel, Service, WebpiecesCoreHeaders, ApiJsonSchema, McpToolCatalogFile, McpToolDefinition, ObjectSchemaBuilder, WpMcpTool, WpMcpToolHints, MCP, POST, READ, RPC, SVC_TO_SVC } from '@webpieces/core-util';
import { RequestContext } from '@webpieces/core-context';
import { MethodMeta, OidcHook, WpResponse } from '@webpieces/http-routing';
import { McpToolCatalog } from '../McpToolCatalog';

/** Contracts, controllers and test doubles for McpRemoteBinding.integration.spec.ts. */

export const REMOTE_USER = ContextKey.trusted<string>(
    'mcpRemoteUser',
    'verified by the MCP access-token authority before delegation',
    'x-mcp-remote-user',
);
export const REMOTE_ROLES = ContextKey.trusted<string>(
    'mcpRemoteRoles',
    'verified by the MCP access-token authority before delegation',
    'x-mcp-remote-roles',
);
export const REMOTE_SERVICE = 'mcp-remote-integration';
export const REFUSED_SERVICE = 'mcp-remote-refused';
export const GARBAGE_SERVICE = 'mcp-remote-garbage';
export const OIDC_TOKEN = 'oidc-for-mcp-remote-integration';
export const EXTERNAL_MCP_BEARER = 'external-mcp-access-token';
export const LOCAL_ENDPOINT_JWT = 'local-endpoint-jwt-that-must-not-cross-the-remote-hop';
export const GATEWAY_PATH = '/gateway/mcp';

export class RemoteRequest {
    /** Search text */
    query!: string;

    constructor(query?: string) {
        if (query !== undefined) this.query = query;
    }
}

export class RemoteResponse {
    /** Delegated user */
    user!: string;

    /** Delegated roles */
    roles!: string;

    /** Result */
    result!: string;

    constructor(user?: string, roles?: string, result?: string) {
        if (user !== undefined) this.user = user;
        if (roles !== undefined) this.roles = roles;
        if (result !== undefined) this.result = result;
    }
}

/**
 * The generated tool catalogs these contracts would produce — what `wp-openapi` writes, one
 * `mcp-<ContractClass>-tools.json` per contract. Hand-built here because `@webpieces/mcp-server` does not depend on the
 * TypeScript compiler API; the runtime's job is to BE HANDED a catalog.
 */
function describedString(description: string): ApiJsonSchema {
    const schema = new ApiJsonSchema('string');
    schema.description = description;
    return schema;
}

function searchTool(
    name: string,
    title: string,
    methodName: string,
    description: string,
): McpToolDefinition {
    return new McpToolDefinition(
        name,
        title,
        methodName,
        description,
        new WpMcpToolHints(true, false, true, false),
        new ObjectSchemaBuilder().required('query', describedString('Search text')).build(),
        new ObjectSchemaBuilder()
            .required('user', describedString('Delegated user'))
            .required('roles', describedString('Delegated roles'))
            .required('result', describedString('Result'))
            .build(), [Mcp.DEFAULT],
    );
}

/** One contract's hand-built catalog, labelled as built in memory. */
function contractCatalog(contractName: string, tool: McpToolDefinition): McpToolCatalog {
    return new McpToolCatalog(new McpToolCatalogFile(contractName, [tool]), '(built in memory by the spec)');
}

export const REMOTE_MCP_CATALOG = contractCatalog(
    'RemoteMcpApi',
    searchTool('remote_integration_search', 'Remote integration search', 'search', 'Calls a remote Webpieces API.'),
);

/** The catalogs of every contract the gateway binds — one per contract, exactly as a build writes them. */
export const GATEWAY_CATALOGS: readonly McpToolCatalog[] = [
    contractCatalog(
        'MissingRemoteMcpApi',
        searchTool('missing_remote_integration_search', 'Missing remote integration search', 'search', 'Intentionally absent route.'),
    ),
    contractCatalog('RefusedRemoteApi', searchTool('refused_remote', 'Refused remote call', 'search', 'Nothing listens on this port.')),
    contractCatalog('GarbageRemoteApi', searchTool('garbage_remote', 'Garbage remote response', 'search', 'Answers an undecodable body.')),
    contractCatalog(
        'OidcFailRemoteApi',
        searchTool('oidc_fail_remote', 'OIDC failure on remote', 'search', 'Its OIDC token cannot be minted.'),
    ),
    contractCatalog('LocalThrowApi', searchTool('local_throw', 'Local throw', 'fail', 'Throws the requested failure in-process.')),
    contractCatalog('RemoteThrowApi', searchTool('remote_throw', 'Remote throw', 'fail', 'Throws the requested failure remotely.')),
];

@ApiPath('/remote-mcp')
@ApiType(SVC_TO_SVC, MCP)
export abstract class RemoteMcpApi {
    /**
     * Calls a remote Webpieces API.
     *
     * @summary Remote integration search
     */

    @WpAuth([oidcSvcs(['mcp-gateway'])])
    @WpAuthorization({ authType: AuthorizationType.USERS_OR_SERVICES })
    @Endpoint(POST, '/search', READ, RPC)
    @WpMcpTool('remote_integration_search')
    search(_request: RemoteRequest): Promise<RemoteResponse> {
        throw new Error('contract only');
    }
}

@ApiPath('/missing-remote-mcp')
@ApiType(SVC_TO_SVC, MCP)
export abstract class MissingRemoteMcpApi {
    /**
     * Intentionally absent route.
     *
     * @summary Missing remote integration search
     */

    @WpAuth([oidcSvcs(['mcp-gateway'])])
    @WpAuthorization({ authType: AuthorizationType.USERS_OR_SERVICES })
    @Endpoint(POST, '/search', READ, RPC)
    @WpMcpTool('missing_remote_integration_search')
    search(_request: RemoteRequest): Promise<RemoteResponse> {
        throw new Error('contract only');
    }
}

@ApiPath('/refused-remote-mcp')
@ApiType(SVC_TO_SVC, MCP)
export abstract class RefusedRemoteApi {
    /**
     * Nothing listens on this port.
     *
     * @summary Refused remote call
     */

    @WpAuth([oidcSvcs(['mcp-gateway'])])
    @WpAuthorization({ authType: AuthorizationType.USERS_OR_SERVICES })
    @Endpoint(POST, '/search', READ, RPC)
    @WpMcpTool('refused_remote')
    search(_request: RemoteRequest): Promise<RemoteResponse> {
        throw new Error('contract only');
    }
}

@ApiPath('/garbage-remote-mcp')
@ApiType(SVC_TO_SVC, MCP)
export abstract class GarbageRemoteApi {
    /**
     * Answers an undecodable body.
     *
     * @summary Garbage remote response
     */

    @WpAuth([oidcSvcs(['mcp-gateway'])])
    @WpAuthorization({ authType: AuthorizationType.USERS_OR_SERVICES })
    @Endpoint(POST, '/search', READ, RPC)
    @WpMcpTool('garbage_remote')
    search(_request: RemoteRequest): Promise<RemoteResponse> {
        throw new Error('contract only');
    }
}

@ApiPath('/oidc-fail-remote-mcp')
@ApiType(SVC_TO_SVC, MCP)
export abstract class OidcFailRemoteApi {
    /**
     * Its OIDC token cannot be minted.
     *
     * @summary OIDC failure on remote
     */

    @WpAuth([oidcSvcs(['mcp-gateway'])])
    @WpAuthorization({ authType: AuthorizationType.USERS_OR_SERVICES })
    @Endpoint(POST, '/search', READ, RPC)
    @WpMcpTool('oidc_fail_remote')
    search(_request: RemoteRequest): Promise<RemoteResponse> {
        throw new Error('contract only');
    }
}

@ApiPath('/local-throw')
@ApiType(SVC_TO_SVC, MCP)
export abstract class LocalThrowApi {
    /**
     * Throws the requested failure in-process.
     *
     * @summary Local throw
     */

    @WpAuth([jwtAuth()])
    @WpAuthorization({ authType: AuthorizationType.ALL_USERS })
    @Endpoint(POST, '/throw', READ, RPC)
    @WpMcpTool('local_throw')
    fail(_request: RemoteRequest): Promise<RemoteResponse> {
        throw new Error('contract only');
    }
}

@ApiPath('/remote-throw')
@ApiType(SVC_TO_SVC, MCP)
export abstract class RemoteThrowApi {
    /**
     * Throws the requested failure remotely.
     *
     * @summary Remote throw
     */

    @WpAuth([oidcSvcs(['mcp-gateway'])])
    @WpAuthorization({ authType: AuthorizationType.USERS_OR_SERVICES })
    @Endpoint(POST, '/throw', READ, RPC)
    @WpMcpTool('remote_throw')
    fail(_request: RemoteRequest): Promise<RemoteResponse> {
        throw new Error('contract only');
    }
}

/**
 * One named throw, run identically behind the local and the remote binding.
 *
 * `expectedServerLevel` is the level of the ONE operator line the failure now produces on the server
 * that raised it — `LogApiCall`'s, at `warn` for `[API-server-resp-OTHER]` (a healthy rejection of
 * the caller's mistake) and `error` for `[API-server-resp-FAIL]`. `ApiErrorBoundary` no longer
 * writes a second line of its own (#961).
 */
export class ThrowCase {
    constructor(
        public readonly name: string,
        public readonly expectedKind: string,
        public readonly expectedServerLevel: LogLevel,
        public readonly raise: () => never,
    ) {}
}

export const THROW_CASES: readonly ThrowCase[] = [
    new ThrowCase('end-user', 'end-user', 'warn', () => {
        throw new ApiEndUserError('The two passwords you entered do not match.', 'PW_MISMATCH');
    }),
    new ThrowCase('bad-request', 'bad-request', 'warn', () => {
        throw new ApiBadRequestError('internal column name', '$.query', 'query must be a word');
    }),
    new ThrowCase('unauthorized', 'unauthorized', 'warn', () => {
        throw new ApiUnauthorizedError('session internals');
    }),
    new ThrowCase('forbidden', 'forbidden', 'warn', () => {
        throw new ApiForbiddenError('acl internals');
    }),
    new ThrowCase('not-found', 'not-found', 'warn', () => {
        throw new ApiNotFoundError('row 7 missing');
    }),
    new ThrowCase('endpoint-not-found', 'endpoint-not-found', 'warn', () => {
        throw new ApiEndpointNotFoundError('route internals');
    }),
    new ThrowCase('request-timeout', 'request-timeout', 'error', () => {
        throw new ApiRequestTimeoutError('slow internals');
    }),
    new ThrowCase('rate-limited', 'rate-limited', 'error', () => {
        throw new ApiRateLimitedError('quota internals');
    }),
    new ThrowCase('conflict', 'conflict', 'warn', () => {
        throw new ApiConflictError('version internals');
    }),
    new ThrowCase('unprocessable', 'unprocessable', 'warn', () => {
        throw new ApiUnprocessableError('rule internals');
    }),
    new ThrowCase('precondition-failed', 'precondition-failed', 'warn', () => {
        throw new ApiPreconditionFailedError('etag internals');
    }),
    new ThrowCase('unsupported-media-type', 'unsupported-media-type', 'warn', () => {
        throw new ApiUnsupportedMediaTypeError('parser internals');
    }),
    new ThrowCase('not-implemented', 'not-implemented', 'error', () => {
        throw new ApiNotImplementedError('feature internals');
    }),
    new ThrowCase('coded-4xx', 'coded', 'warn', () => {
        throw new ApiCodedError('quota internals', 460, 'QUOTA');
    }),
    new ThrowCase('coded-5xx', 'coded', 'error', () => {
        throw new ApiCodedError('disk internals', 507);
    }),
    new ThrowCase('implementation', 'implementation', 'error', () => {
        throw new ApiImplementationBugError('bug internals');
    }),
    new ThrowCase('downstream-bug', 'downstream-bug', 'error', () => {
        throw new ApiDownstreamBugError('upstream internals');
    }),
    new ThrowCase('unavailable', 'unavailable', 'error', () => {
        throw new ApiUnavailableError('maintenance internals');
    }),
    new ThrowCase('dependency-timeout', 'dependency-timeout', 'error', () => {
        throw new ApiDependencyTimeoutError('upstream slow internals');
    }),
    new ThrowCase('dependency-backoff', 'dependency-backoff', 'error', () => {
        throw new ApiDependencyBackoffError('backoff internals', 42);
    }),
    // A lower layer already retried and gave up: 502, decoded as itself on the remote hop, retry never.
    new ThrowCase('retries-exhausted', 'retries-exhausted', 'error', () => {
        throw new ApiRetriesExhaustedError(4, new ApiUnavailableError('createTask reset internals'));
    }),
    // Our outbound call could not connect: transient bad-gateway (502), never this server's bug (#1565).
    new ThrowCase('connection', 'bad-gateway', 'error', () => {
        throw new ApiConnectionError('ECONNRESET internals');
    }),
    new ThrowCase('raw-error', 'implementation', 'error', () => {
        throw new Error('SECRET-raw-internals');
    }),
    new ThrowCase('thrown-string', 'implementation', 'error', () => {
        throw 'SECRET-string-internals';
    }),
];

export function raiseFor(query: string): never {
    const found = THROW_CASES.find((candidate: ThrowCase) => candidate.name === query);
    if (!found) throw new Error(`unknown throw case ${query}`);
    return found.raise();
}

@injectable()
export class RemoteMcpController extends RemoteMcpApi {
    calls = 0;
    authorization?: string;

    override search(request: RemoteRequest): Promise<RemoteResponse> {
        this.calls += 1;
        this.authorization = RequestContext.getRequest()?.getHeader('authorization');
        return Promise.resolve(
            new RemoteResponse(
                RequestContext.getTrusted(REMOTE_USER) ?? 'missing-user',
                RequestContext.getTrusted(REMOTE_ROLES) ?? 'missing-roles',
                `remote:${request.query}`,
            ),
        );
    }
}

@injectable()
export class LocalThrowController extends LocalThrowApi {
    override async fail(request: RemoteRequest): Promise<RemoteResponse> {
        return raiseFor(request.query);
    }
}

@injectable()
export class RemoteThrowController extends RemoteThrowApi {
    override async fail(request: RemoteRequest): Promise<RemoteResponse> {
        return raiseFor(request.query);
    }
}

export class RecordingOidcMinter {
    readonly audiences: string[] = [];

    constructor(
        private readonly failure?: Error,
        private readonly token = OIDC_TOKEN,
    ) {}

    mintIdToken(audience: string): Promise<string> {
        this.audiences.push(audience);
        if (this.failure) return Promise.reject(this.failure);
        return Promise.resolve(this.token);
    }
}

export class RecordingOidcVerifier extends OidcHook {
    readonly tokens: string[] = [];
    readonly methods: OidcAuthMethod[] = [];

    override verifyOidc(token: string, methods: OidcAuthMethods): Promise<AuthenticatedMachineIdentity> {
        this.tokens.push(token);
        this.methods.push(...methods);
        if (token !== OIDC_TOKEN) throw new Error(`unexpected OIDC token '${token}'`);
        return Promise.resolve(new AuthenticatedMachineIdentity('oidc','test-service@example.test'));
    }

    override async originatingServiceRoles(_identity: AuthenticatedMachineIdentity): Promise<readonly string[]> {
        return [];
    }
}

@injectable()
export class BoundaryProbeFilter extends Filter<MethodMeta, WpResponse<unknown>> {
    calls = 0;
    sawLogIdentity = false;
    sawTrustedUser?: string;

    override filter(
        meta: MethodMeta,
        next: Service<MethodMeta, WpResponse<unknown>>,
    ): Promise<WpResponse<unknown>> {
        this.calls += 1;
        this.sawLogIdentity =
            RequestContext.getUntrusted(WebpiecesCoreHeaders.CONTROLLER) ===
                'RemoteMcpController' &&
            RequestContext.getUntrusted(WebpiecesCoreHeaders.METHOD) === 'search';
        this.sawTrustedUser = RequestContext.getTrusted(REMOTE_USER);
        return next.invoke(meta);
    }
}

/**
 * The documented gateway opt-out from http-client-node's "a dependency's 4xx is OUR 500" invariant:
 * an MCP gateway relays a Webpieces peer's typed failure so the model sees the same kind it would see
 * for a local binding. `relay = false` answers "not mine", which is the framework default.
 */
export class RelayWebpiecesPeerErrors implements ErrorTranslator {
    relay = true;

    private readonly fallback = new WebpiecesDefaultErrorTranslator();

    toWire(error: Error): HttpResponseDto {
        return this.fallback.toWire(error);
    }

    fromWire(response: HttpResponseDto, role: ClientRole): void {
        if (this.relay && ApiErrorCodec.isPayload(response.body)) {
            const decoded = ApiErrorCodec.decode(response.body);
            const statusCode = decoded instanceof ApiCodedError ? decoded.statusCode : undefined;
            if (
                ApiErrorHttpStatus.hasCode(decoded) &&
                ApiErrorHttpStatus.codeFor(decoded.kind, statusCode) === response.status.code
            ) {
                throw decoded;
            }
        }
        this.fallback.fromWire(response, role);
    }
}
