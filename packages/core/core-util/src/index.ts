/**
 * @webpieces/core-util
 *
 * Utility functions for WebPieces applications.
 * This package works in both browser and Node.js environments.
 *
 * @packageDocumentation
 */

export { toError } from './lib/errorUtils';
export { ContextKey } from './ContextKey';
export type {
    AnyContextKey,
    AnyTrustedContextKey,
    AnyUntrustedContextKey,
    Trust,
} from './ContextKey';
export { ContextTuple } from './ContextTuple';

// @DocumentDesign — DI-design-root marker. Applies to ANY project kind (server
// controllers AND library impl classes), so it lives here (browser + Node) rather
// than in a server-only routing package.
export { DocumentDesign, isDocumentDesign, DESIGN_METADATA_KEYS } from './DocumentDesign';

// Logging (merged from former @webpieces/wp-logging).
// Pluggable logging interface + a browser-safe console default; apps plug in
// bunyan/winston/pino/etc. via LogManager.setFactory(...). Browser + Node.
export type { Logger, LogLevel } from './logging/Logger';
export type { LoggerFactory } from './logging/LoggerFactory';
export { ConsoleLogger } from './logging/ConsoleLogger';
export { ConsoleLoggerFactory } from './logging/ConsoleLoggerFactory';
export { LogManager } from './logging/LogManager';
export { McpHttpLogInfo } from './http/McpHttpLogInfo';
export {
    LogChunker,
    LogChunkerImpl,
    LogChunkInfo,
    MAX_GCP_LOG_BYTES,
    GCP_LOG_BUDGET_BYTES,
} from './logging/LogChunker';

// HTTP API contract (merged from former @webpieces/http-api).
// Shared HTTP API definition consumed by both client and server: REST
// decorators, the API error taxonomy, datetime DTOs, platform-header
// registry/readers, ValidateImplementation, and the test-case recorder
// contract. Pure definitions — express-free, browser + Node safe.

// API definition decorators
export {
    ApiPath,
    Endpoint,
    // Auth mode decorators (clean service-to-service + user JWT model)
    WpAuthPublic,
    WpAuth,
    MISSING_AUTH_DECORATOR_FIX,
    WpLocalOnly,
    isLocalOnly,
    MaskLog,
    getApiPath,
    getEndpoints,
    getEndpointHttpMethod,
    getEndpointOptions,
    getEndpointOperation,
    getEndpointKind,
    getEndpointKinds,
    getMaskSpec,
    isFormPost,
    isRawBody,
    isApiPath,
    getAuthMeta,
    assertEveryEndpointHasAuthMode,
    assertExternalEndpointKinds,
    isExternalOutboundApi,
    assertEveryVendorAuthEndpointRetainsRawBody,
    validateNoConflictingDecorators,
    METADATA_KEYS,
} from './http/decorators';
export {
    PathParam,
    QueryParam,
    QueryString,
    getHttpParameterDeclarations,
} from './http/http-parameter-decorators';
export { QueryParams } from './http/QueryParams';
export type { QueryParamValue } from './http/QueryParams';
export { WpInt, WpMin, WpMax, NUMERIC_METADATA_KEYS } from './http/numeric-field-decorators';
export type { Integer } from './http/numeric-field-decorators';
export type { JsonValueDto } from './http/JsonValueDto';
export {
    ApiType,
    SVC_TO_SVC,
    EXTERNAL_CUSTOMER,
    MCP,
    API_TYPE_METADATA_KEY,
    DEFAULT_API_TYPES,
    getApiTypes,
    getApiTypeEndpointNames,
    assertApiTypeMatchesMcpTools,
} from './http/api-type';
export type { ApiTypeKind } from './http/api-type';
export {
    WpInternal,
    WpIpcEndpoint,
    isInternalApi,
    getIpcApiId,
    getIpcEndpoints,
    getIpcEndpointKind,
    getIpcMaskSpec,
    assertInternalApi,
    assertNotInternalApi,
    IPC_METADATA_KEYS,
} from './ipc/IpcDecorators';
export type { IpcApiType, IpcEndpointKind, IpcEndpointOptions } from './ipc/IpcDecorators';
// The runtime representation of ONE route (split out of decorators.ts for file size only).
export { RouteMetadata } from './http/RouteMetadata';
export { RouteMetadataFactory } from './http/RouteMetadataFactory';
export {
    AuthorizationType,
    AuthorizationDeclaration,
    WpAuthorization,
    getAuthorization,
} from './http/authorization';
export type { AuthorizationRequirement } from './http/authorization';
export { StreamingSchemaCatalog, registerStreamingCatalog } from './http/StreamingSchemaCatalog';
export {
    StreamErrorControl,
    StreamProtocolError,
    StreamDisconnectedError,
} from './http/StreamErrorControl';
export {
    BoundHttpRequest,
    HttpContractMapper,
    HttpParameterBinding,
    HttpParameterDeclaration,
} from './http/HttpContract';
export {
    StreamCorrelation,
    StreamEnvelope,
    StreamingEndpointMetadata,
    StreamEventValidator,
    StreamTransportError,
    StreamWriter,
    StreamDirection,
    WpStream,
    getStreamingEndpoint,
    registerStreamingSchemas,
} from './http/StreamingContract';
export type { RequestStream, ResponseStream, StreamEnvelopeKind } from './http/StreamingContract';
export type {
    EndpointResponseType,
    HttpMethod,
    HttpParameterSource,
    HttpParameterValueType,
    HttpQueryItemType,
} from './http/HttpContract';
export {
    GET,
    POST,
    PUT,
    PATCH,
    DELETE,
    HTTP_METHODS,
    verbCarriesBody,
    isHttpMethod,
} from './http/HttpContract';
export type {
    EndpointKind,
    EndpointOperation,
    EndpointOptions,
    ExternalEndpointOptions,
    NoResponseBodyOptionEndpointOptions,
    OperationEffectOptions,
} from './http/decorators';
export {
    RPC,
    CLOUDTASKS,
    CRON,
    EXTERNAL_INBOUND,
    EXTERNAL_OUTBOUND,
    READ,
    WRITE_IDEMPOTENT,
    WRITE,
    NONE,
} from './http/decorators';
export {
    ExternalContextKeys,
    getExternalContextKeys,
    declaresExternalContextKeys,
} from './http/ExternalContextKeys';
export type { ResponseBodyKind } from './http/decorators';
export {
    InvalidEndpointForMcp,
    InvalidEndpointForMcpMetadata,
    WpMcpTool,
    WpMcpToolHints,
    WpMcpToolMetadata,
    getInvalidEndpointsForMcp,
    getWpMcpTools,
    mcpHintsForOperation,
    operationForMcpHints,
    UNKNOWN_OPERATION,
} from './mcp/McpMetadata';
export type { McpOperationHints, McpToolOperation, WpMcpMethodDecorator } from './mcp/McpMetadata';
export { McpToolName } from './mcp/McpToolName';
export {
    ApiJsonSchema,
    ApiJsonSchemaDiscriminator,
    ApiJsonSchemaValidator,
    DtoValidationFailure,
    ObjectSchemaBuilder,
    UndeclaredKeyProjection,
} from './mcp/DtoSchema';
export type { ApiJsonSchemaType, DtoValue } from './mcp/DtoSchema';
export {
    McpToolCatalogFile,
    McpToolCatalogError,
    McpToolDefinition,
} from './mcp/McpToolCatalogFile';
export {
    GeneratedApiDocsLayout,
    GenerateLayoutProblem,
    GenerateOutputLookup,
    GenerateOutputTarget,
} from './mcp/GeneratedApiDocsLayout';
export type {
    LayoutDependsOn,
    LayoutDependsOnObject,
    LayoutTarget,
    LayoutTargets,
} from './mcp/GeneratedApiDocsLayout';
// The TYPE layer of the auth surface — likewise split out of decorators.ts for file size only.
export {
    AuthMeta,
    AuthDeclaration,
    jwt,
    oidcSameProject,
    oidcSvcs,
    sharedSecret,
    vendorAuth,
    apiKey,
} from './http/auth-mode';
export type {
    AuthMode,
    ApiKeyCredential,
    ApiKeyCredentials,
    AuthMethod,
    AuthMethods,
    OidcAuthMethod,
    OidcAuthMethods,
    OidcCallers,
} from './http/auth-mode';
// API kind (RPC vs PubSub/Cloud Tasks) + queue naming. Split out of decorators.ts for file size only;
// one-way dependency api-kind -> decorators, and the barrel keeps the surface identical.
export {
    Rpc,
    PubSub,
    Queue,
    ENDPOINT_KINDS_BY_API_KIND,
    getApiKind,
    assertApiKind,
    assertPubSubConventions,
    getQueueName,
} from './http/api-kind';
export type { ApiKind } from './http/api-kind';
// WHO calls an EXTERNAL_INBOUND endpoint — the caller declaration
// @Endpoint(POST, ..., WRITE, EXTERNAL_INBOUND, { calledBy })
// requires, and the reader for it.
export {
    EXTERNAL_SYSTEM_KINDS,
    DEFAULT_CALLER_KIND,
    ExternalCaller,
    isExternalSystemKind,
    getEndpointCaller,
} from './http/external-caller';
export type { ExternalSystemKind } from './http/external-caller';
// Client-side shared-secret store (the value THIS service sends per sharedSecret(...) key).
export { Secrets, SECRETS } from './http/Secrets';

// Type validators
export { ValidateImplementation } from './http/validators';

// Authentication subtype constants.
export {
    ENTITY_NOT_FOUND,
    WRONG_LOGIN_TYPE,
    WRONG_LOGIN,
    NOT_APPROVED,
    EMAIL_NOT_CONFIRMED,
    WRONG_DOMAIN,
    WRONG_COMPANY,
    NO_REG_CODE,
} from './errors';

export { NetworkRejectClassifier } from './http/networkReject';

// Date/Time DTOs and Utilities (inspired by Java Time / JSR-310)
export {
    InstantDto,
    DateDto,
    TimeDto,
    DateTimeDto,
    InstantUtil,
    DateUtil,
    TimeUtil,
    DateTimeUtil,
} from './http/datetime';

// Context keys + registry (the global magic-context header system)
export { HeaderRegistry } from './http/HeaderRegistry';
export { ClientRegistry } from './http/ClientRegistry';
// What BOTH sides of a call read (error translator + classifier), scoped by CallScope.
export { ApiRegistry } from './http/ApiRegistry';
export { CallScope, CallScopeLadder } from './http/CallScope';
export { TransportDefault } from './http/TransportDefault';
export { RetryStrategy } from './http/RetryStrategy';
export { CallDeadline } from './http/CallDeadline';
// #1445: the injectable clock behind every call deadline and retry backoff.
export { TimerDeadlineScheduler } from './http/DeadlineScheduler';
export type { DeadlineScheduler, DeadlineTimer } from './http/DeadlineScheduler';
export { CallContext } from './http/CallStrategy';
export type { Attempt, CallStrategy } from './http/CallStrategy';
export { ApiCallTimeoutError } from './http/ApiCallTimeoutError';
export type { ServiceUrlDeriver } from './http/ClientRegistry';

// "What service am I" — set once at startup, read by the logging backends and by
// RequestContextHeaders (to stamp requestIdSource on ids this service mints).
export { ServiceInfo } from './http/ServiceInfo';
// "Where am I running" — declared once at startup (setupRuntime, from RuntimeSetupOptions.locality).
// The ONE input to @WpLocalOnly enforcement. Undeclared reads as DEPLOYED (fail safe).
export { RuntimeLocality } from './http/RuntimeLocality';
export type { Locality } from './http/RuntimeLocality';
// The ENTIRE HTTP response as pure data — the ONE form both transports (express, fetch) are
// normalised into, so an ErrorTranslator implementation is written once and serves both.
export { HttpHeader, HttpResponseStatus, HttpResponseDto } from './http/HttpResponseDto';
// Pluggable, bidirectional error translation (app exception <-> the WHOLE response). Set on
// ApiRegistry at startup; consulted before the built-in webpieces mapping on BOTH sides.
export type { ErrorTranslator } from './http/ErrorTranslator';
// THE webpieces default translator — always installed, and what an app's own translator delegates to
// in order to decline an error. ONE class, both halves, node and browser alike.
export {
    WebpiecesDefaultErrorTranslator,
    WEBPIECES_DEFAULT_ERROR_TRANSLATOR,
} from './http/WebpiecesDefaultErrorTranslator';
// WHICH KIND OF CALLER drove this request (gui / llm / public-api), and the per-request end-user
// status derived from it — the replacement for the deleted per-router EndUserStatus.
export { SurfaceEndUserStatus } from './http/Surface';
export type { Surface } from './http/Surface';
// The ONE rule for an error RECEIVED from another process, shared verbatim by HTTP and IPC.
export { ReceivedApiErrorRule } from './errors/ReceivedApiErrorRule';
// Pluggable per-client error classification: one CallOutcome (EXPECTED / TRANSIENT_FAILURE /
// FAILURE) per thrown API-call error. Registered on ApiRegistry at startup; read by RetryStrategy,
// ClientRegistry's per-attempt log line, LogApiCall and the MCP renderer's retry advice.
export type { ErrorClassifier } from './http/ErrorClassifier';
export { CallOutcome } from './http/ErrorClassifier';
export {
    WebpiecesDefaultErrorClassifier,
    WEBPIECES_DEFAULT_ERROR_CLASSIFIER,
} from './http/WebpiecesDefaultErrorClassifier';
// Whether a @PubSub endpoint's QUEUE should deliver a failed request again (#1573) — its own
// CallScope ladder on ApiRegistry, read ONLY by the @PubSub edge through QueueCallerAnswer.
export type { QueueRetryClassifier } from './http/QueueRetryClassifier';
export {
    WebpiecesDefaultQueueRetryClassifier,
    WEBPIECES_DEFAULT_QUEUE_RETRY_CLASSIFIER,
} from './http/WebpiecesDefaultQueueRetryClassifier';
export { QueueCallerAnswer } from './http/QueueCallerAnswer';
export { templateDeriver } from './http/templateDeriver';
export { WebpiecesCoreHeaders } from './http/WebpiecesCoreHeaders';
export { ContextReader } from './http/ContextReader';
export { ContextWriter, ContextStore } from './http/ContextWriter';

// The OUTBOUND half of the trust model: whether a TRUSTED context key may ride to the endpoint being
// called. Built ONLY from the destination endpoint's AuthMode — see the class doc.
export { DestinationTrust } from './http/DestinationTrust';

// BROWSER-ONLY outbound-header propagation (app-held store + registry -> outbound HTTP headers).
// Only @webpieces/http-client-browser may name it; the server reads RequestContext directly via
// RequestContextHeaders in the Node-only @webpieces/core-context.
export { ContextMgr } from './http/ContextMgr';

// API-call logging helper (uses LogManager above). NOT a singleton: construct one per environment
// with that environment's ApiCallContext — `new LogApiCallImpl(new RequestContextApiCallContext())`
// on node, `new LogApiCallImpl(new BrowserApiCallContext())` in a browser.
export { LogApiCallImpl } from './http/LogApiCall';
// The logged-body cap (#1300): a per-runtime default (browser 2,000 / node 50,000 chars), overridable
// once at startup with `LogApiCall.configure(new LogApiCallConfig(n))`.
export { LogApiCall, LogApiCallConfig } from './http/LogApiCall';

// Opt-in field masking for the LogApiCall log path — declare per-api sensitive fields so secrets
// (OAuth refresh tokens, id-token JWTs) are masked in the logs while the real value stays on the wire.
export { MaskSpec } from './http/LogFieldMask';
export type { MaskMode } from './http/LogFieldMask';

// The structured `api` tag + the context-writer seam LogApiCall stamps through. The Node
// RequestContext-backed impl lives in @webpieces/core-context, the browser one in
// @webpieces/http-client-browser; each is CONSTRUCTED by its package, never installed globally.
export { ApiCallInfo, HttpCallFacts, HttpCallFactsHolder } from './http/ApiCallInfo';
export type { ApiCallDirection, ApiResult } from './http/ApiCallInfo';
// Console-render bridge: turns LogApiCall's [LogApiCall] bracket into [API.{side}.{phase}] locally.
export {
    ApiCallLogName,
    ApiCallLogNameImpl,
    LOG_API_CALL_LOGGER_NAME,
} from './http/ApiCallLogName';
export { ApiMethodInfo } from './http/ApiMethodInfo';
export type { ApiSide } from './http/ApiMethodInfo';
export type { ApiCallContext } from './http/ApiCallContext';

// Test-case recording contract (impl lives in http-server; hooks in http-client)
export { TestCaseRecorder, RecorderKeys } from './http/recorder/TestCaseRecorder';
export {
    RecordedEndpoint,
    RecordedError,
    RecordedTestCase,
} from './http/recorder/RecordedEndpoint';
export { DoNotRecord, getDoNotRecordFields } from './http/recorder/DoNotRecord';
export { RecordSerializer, SerializedMap, SerializedError } from './http/recorder/RecordSerializer';

// ---------------------------------------------------------------------------------------------
// Filter-chain primitives, shared by BOTH chains: the inbound server chain
// (`Filter<MethodMeta, WpResponse<unknown>>`, @webpieces/http-routing) and the outbound client
// chain (`Filter<ClientRequest, Response>`, @webpieces/http-client-core). Declared once, here, in
// the package both depend on — see the class doc for why a second pair would be a shim.
export { Filter } from './filters/Filter';
export type { Service } from './filters/Filter';
export { FilterChain } from './filters/FilterChain';

export {
    ApiError,
    ApiNotFoundError,
    ApiDependencyError,
    ApiDownstreamBugError,
    ApiBadGatewayError,
    ApiUnavailableError,
    ApiDependencyTimeoutError,
    ApiImplementationBugError,
    ApiImplementationError,
    ApiRateLimitedError,
    ApiForbiddenError,
    ApiRequestTimeoutError,
    ApiEndUserError,
    ApiBadRequestError,
    ApiUnauthorizedError,
    ApiDependencyBackoffError,
    ApiRetriesExhaustedError,
    ApiConnectionError,
    ApiEndpointNotFoundError,
    ApiConflictError,
    ApiUnprocessableError,
    ApiPreconditionFailedError,
    ApiUnsupportedMediaTypeError,
    ApiNotImplementedError,
    ApiCodedError,
    ApiClientTooOldError,
    ApiEndUserNotFoundError,
    ApiEndUserForbiddenError,
    ApiEndUserBadRequestError,
    EndUserErrorCode,
    EndUserErrorRegistry,
    ClientRole,
    ApiErrorCodec,
    ApiErrorPayload,
    ApiErrorBoundary,
    ApiCallSite,
    CallMode,
    CallModeMarker,
    ReportableApiFailure,
    RpcCallFailed,
} from './errors';
export type {
    ApiErrorKind,
    ApiStatusCode,
    EdgeHttpStatus,
    EndUserErrorFactory,
    CallSiteBoundary,
} from './errors';
export { ApiErrorHttpStatus } from './http/ApiErrorHttpStatus';

// RFC 6749 / 6750 / 7591 OAuth refusals for app-hosted OAuth endpoints (#1176): the typed error,
// its one renderer, the Bearer challenge builder and the authorization-endpoint error redirect.
export { OAuthErrorCode, OAuthErrorStatus, OAuthText } from './oauth/OAuthErrorCode';
export type {
    OAuthHttpStatus,
    InvalidClientStatus,
    OAuthFixedStatusErrorCode,
    BearerErrorCode,
    AuthorizationEndpointErrorCode,
} from './oauth/OAuthErrorCode';
export { OAuthProtocolError, OAuthErrorExtras } from './oauth/OAuthProtocolError';
export { OAuthBearerChallenge } from './oauth/OAuthBearerChallenge';
export { OAuthErrorBody, OAuthErrorResponse } from './oauth/OAuthErrorResponse';
export { OAuthAuthorizationErrorRedirect } from './oauth/OAuthAuthorizationErrorRedirect';
export type { PublishedKind, PublishedApiError } from './http/ApiErrorHttpStatus';

export { Mcp, McpToolProfilesOptions } from './mcp/Mcp';
export type { McpToolProfiles } from './mcp/Mcp';

export { MCP_INVOCATION_CONTEXT, McpInvocationContext } from './mcp/McpInvocationContext';
export type { McpProgressReporter } from './mcp/McpInvocationContext';
