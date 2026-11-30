# Responsibilities — core-util

Lowest-level, zero-dependency utilities shared across webpieces (browser and Node). Provides `toError()` for standardized catch handling, plus the `Header` interface and `ContextKey` class that higher packages build request-context and HTTP-header abstractions on.

## In Scope

- `Filter` / `Service` / `FilterChain` — the filter-chain abstraction BOTH chains are built from: the server's inbound `Filter<MethodMeta, WpResponse<unknown>>` (`http-routing`) and the client's outbound `Filter<ClientRequest, Response>` (`http-client-core`). Declared once, here, in the package both depend on, so they cannot drift into two spellings of one concept. Dependency-free and browser-safe, like everything else in this package. Priority lives on the registering DEFINITION, never on the filter
- `WebpiecesCoreHeaders.OVERRIDE_BASE_URL` — the context key carrying ONE outbound call's destination when that destination is data rather than deployment. Untrusted (it comes from a partner-editable row) and deliberately NOT transferred over the wire: it names where THIS hop goes, and a callee inheriting it would re-point its own outbound calls at the same host
- `WebpiecesCoreHeaders.OVERRIDE_FULL_URL` — the sibling key carrying ONE outbound call's COMPLETE destination (host + path + query), sent verbatim with no contract path appended. Same trust, logging and no-transfer rules as `OVERRIDE_BASE_URL`; read only by a client carrying `ContextFullUrlFilter`
- `RouteMetadataFactory.assertNoDuplicateRoutes` — refusing a contract in which two endpoints resolve to the same HTTP method + path. Empty paths are legal (`@ApiPath('')` + `@Endpoint(POST, '', READ, RPC)` joins to `''`, so a base URL is used byte for byte); ambiguity is what is rejected

- `toError(unknown)` — normalizes any thrown value into a real `Error` (enforced by the catch-error-pattern ESLint rule).
- The `Header` interface (`getHeaderName()`) — the minimal header/context-key abstraction placed here to avoid circular deps.
- `ContextKey` — typed key for non-HTTP context values stored in RequestContext.
- Canonical authentication and authorization declarations on an api contract — `@WpAuth` with nonempty credential alternatives or `@WpAuthPublic(reason)`, mandatory `@WpAuthorization` with typed policy branches, and independent `@WpLocalOnly` availability. Shared `AuthMeta` and `AuthorizationRequirement` metadata drive every transport.
- Typed HTTP contract metadata shared by every transport: `@Endpoint`'s GET/POST/PUT/PATCH/DELETE verbs (with the one `verbCarriesBody` rule) and full-response options, explicit `@PathParam` / `@QueryParam` wire names, `RouteMetadataFactory`, and the symmetric `HttpContractMapper`. The mapper URL-encodes values, omits nullish query values, repeats array keys, and converts incoming scalar values without trusting compiled JavaScript parameter names.
- The API JSON Schema VOCABULARY every transport publishes and validates against: `ApiJsonSchema` (whose `type` carries `[T, "null"]` for a nullable field), `ApiJsonSchema.isClosed` — the one closure gate, accepting both `additionalProperties: false` and a typed-map value schema — `ApiJsonSchema.openForClients`, the one transform that publishes an MCP tool's `outputSchema` OPEN at every depth (#1441), `ObjectSchemaBuilder` for the boundaries that construct one by hand, and `ApiJsonSchemaValidator`, the single runtime narrowing boundary. A schema is BUILT at build time from the contract source by `@webpieces/api-doc-model` and READ here; #984 deleted the second, reflect-metadata spelling of it (`@WpDto`, `@WpDtoField`, `WpDtoFieldOptions`, `WpDtoMapFieldOptions`, `WpMcpHeader`, `@WpResponseDto`, `DtoSchemaBuilder`) because #983 measured the compiler reproducing every one of its arguments.
- `McpToolDefinition` / `McpToolCatalogFile` — one generated MCP tool with its REQUIRED `title` and profile membership (stale artifacts missing either are refused with a regeneration cure), and the browser-safe codec of ONE contract's `mcp-<ContractClass>-tools.json` a server boots from (reading them off disk is `McpToolCatalog.fromPackages` in `@webpieces/mcp-server`). They live here, not in the extractor package, because both ends need them and only one end may depend on the TypeScript compiler API.
- `mcpHintsForOperation(operation, openWorld, additive)` and its reverse `operationForMcpHints(hints)` — the ONE mapping between `@Endpoint`'s operation (plus its `openWorld` / `additive` options) and MCP's advisory annotations, in both directions, side by side so they are tested against each other (#1422). `additive: true` on a write lowers `destructiveHint`; on a READ it does not compile.
- `GeneratedApiDocsLayout` — the ONE lookup of where an api library's generated documents live: the `outputPath` of the target its `openapi-generate` dependsOn. The nx executor writes with it and `McpToolCatalog.fromPackages` reads a workspace source directory with it, so the two cannot disagree. Pure; the caller owns the filesystem.
- `HttpResponseDto` — the transport-neutral full status/header/body result for endpoints that explicitly own protocol responses, with headers kept as a list so repetitions are not lost.
- DECLARING where a partner credential rides, on the contract: `apiKey(...)`'s ordered, non-empty `ApiKeyCredential[]` (`{in: 'header', key}` naming the `ContextKey` whose `httpHeader` it rides under — never a header-name string — or `{in: 'bearer'}`, each with an optional `description`). It is description, not handling — the framework extracts no header; `ApiKeyHook` still owns the pair-check. It exists so a spec generator can DERIVE `components.securitySchemes` plus one ANDed security requirement instead of a human hand-writing them into a manifest that then drifts from the hook's header constants with no build signal.
- `RuntimeLocality` — the startup-declared `'local' | 'deployed'` token that `@WpLocalOnly` enforcement reads. A SEAM, not a detector: the framework never reads `process.env` and never names a cloud provider's variable; undeclared reads as `'deployed'` so the answer fails safe.
- `CallMode` / `CallModeMarker` (#1293) — whether the user waits on ONE api client call (FOREGROUND / BACKGROUND), parked on the call's failure as a non-enumerable `err.callMode` (typed on `ApiError`) without changing the error's class, and `RouteMetadata.withCallMode`, which gives a BACKGROUND call `hideProgress`. Per call, not per endpoint: the same method is foreground behind a button and background behind a poll timer.
- `RetryStrategy` — THE stock retry for every client (browser, node, React Native, Cloud Tasks enqueue): transient failures only (`ApiConnectionError`, `ApiCallTimeoutError`, …), never a `WRITE`. There is deliberately no second "retry-safe operations" strategy (#1293).
- `MCP_INVOCATION_CONTEXT`, `McpInvocationContext` and `McpProgressReporter` — trusted context-only invocation metadata. The MCP dispatcher stamps the existing RequestContext; lower shared readers need no MCP server or SDK dependency. No HTTP header, serialization or second storage scope.
- Small, dependency-free helpers usable in both browser and Node.
- `McpHttpLogInfo` and the context-only `WebpiecesCoreHeaders.MCP_HTTP_INFO` declaration: sanitized
  structured MCP HTTP lifecycle data, registered with the default platform log keys. No SDK, Node,
  server, timers or transport behavior in the declaration; the MCP server owns observation.

## Out of Scope

- The `RequestContext`/AsyncLocalStorage storage itself — lives in `core-context`.
- `PlatformHeader` and HTTP header implementations — live in `http-api`.
- Mock/test tooling — lives in `core-mock`.
- Anything requiring a runtime dependency — this package must stay zero-dependency.

## Notes (optional)

This is the base of the dependency hierarchy (core-util → core-context → http-api); keeping `Header` here lets RequestContext work with headers without depending on higher-level packages.
