# @webpieces/mcp-server

Publishes explicitly annotated Webpieces RPC endpoints as MCP tools. The bridge is HANDED the input
and output JSON Schema — the build extracts them from the contract source and writes one
`mcp-<ContractClass>-tools.json` per contract — invokes the normal Webpieces filter/controller path, and turns exceptions into safe model-visible
MCP results.

`@WpMcpTool` opts an endpoint into the protocol. Every endpoint declares canonical
`@WpAuth` credentials and common `@WpAuthorization` policy. The same policy governs tool visibility,
schema lookup, dispatch and receiving endpoint execution. The MCP adapter never accepts trusted
context from tool arguments or unverified headers.

## MCP Apps

Attach deployment-specific UI wiring before serving requests. Reusable endpoint declarations and
generated input/output catalogs keep their existing schema; UI availability belongs to a deployed
toolset, which may serve the same contract without an HTML app elsewhere.

```ts
toolset.setApps(new McpApps(
    [new McpAppTool('orders_find', 'ui://orders/view.html', ['model', 'app'])],
    [new McpAppResource(
        'ui://orders/view.html',
        'Orders',
        htmlProvider, // McpAppResourceProvider.read(): Promise<string>
        new McpAppCsp([], ['https://media.example.com']),
        'https://widgets.example.com', // optional host sandbox domain
        ['https://visit.example.com'], // optional ChatGPT openExternal allowlist
    )],
));
```

The provider runs in the verified request's existing `RequestContext`. Return self-contained HTML;
never embed credentials, tokens or account secrets. The host fetches `text/html;profile=mcp-app` with
`resources/read` and renders it in its sandbox. `tools/list` publishes standard `_meta.ui.resourceUri`
and `_meta.ui.visibility`; resource contents carry `_meta.ui.csp` and optional `domain`. HTML/bridge
code and host compatibility are the consuming app's responsibility; this package adds no frontend SDK
or alternate HTTP transport. Hosts without MCP Apps can still call the tools and read their text.

Every resource requires an associated registered tool. Listing and reading are filtered by the current
caller's existing tool authorization and selected profiles. An inaccessible URI and an absent URI have
the same error. `['app']` hides a tool from model presentation in compliant hosts; it never authorizes a
call or proves a caller is an iframe. Keep each tool's endpoint policy intact. Different per-account
resource policy should be expressed by its associated tool's authorization.

Both supported wire eras and `WpMcpInMemory` advertise and serve the resources using the same error
boundary. With no `setApps`, tool metadata and registry revision remain unchanged and no resource
capability is advertised. App descriptors are copied/frozen, duplicate or dangling names fail at setup,
and resource/tool UI metadata participates in the registry revision. Attach once before starting; do
not mutate a live toolset. Use the MCP Apps client bridge to call app tools through the host's existing
authenticated connection instead of exposing OAuth bearers to the iframe.

For ChatGPT external links, the optional resource `openExternalDomains` list publishes
`_meta['openai/widgetCSP'].redirect_domains`. This host extension is separate from standard CSP:
`ui.csp` has no redirect field. Omit the option when unnecessary; no wildcard is added for you. See
[OpenAI's resource metadata reference](https://developers.openai.com/plugins/reference).

```ts
interface FindOrderRequest {
    /** Order identifier */
    orderId: string;
}

interface FindOrderResponse {
    /** Current order state */
    state: string;
}

@ApiPath('/orders')
@ApiType(SVC_TO_SVC, MCP)
abstract class OrdersApi {
    /**
     * Find one order owned by the signed-in user.
     *
     * @summary Find orders
     * @returns The order, with its current state.
     */
    @WpAuth([jwt()])
    @WpAuthorization({ authType: AuthorizationType.ALL_USERS })
    @Endpoint(POST, '/find', READ, RPC)
    @WpMcpTool('orders_find')
    find(request: FindOrderRequest): Promise<FindOrderResponse> {
        throw new Error('contract only');
    }
}
```

## Everything but the tool NAME comes from the source

`@WpMcpTool(name)` takes ONE argument (plus the optional profiles object), because the stable protocol
name is the only fact the source cannot state. It must be 1-64 characters of `[A-Za-z0-9_-]` — the
Claude Connectors Directory refuses a server with a longer name — and `McpToolName` enforces that rule
at decoration time, in `wp-openapi` (every offender named in one run), in `api-rules-for-mcp`, and when a
catalog is loaded.

The TITLE is the method's `@summary` JSDoc tag (#1296): one line, at most 100 characters, REQUIRED on
every published operation. It is the same line the OpenAPI documents publish as the operation's
`summary`, so a partner's docs page and an agent's tool list name the endpoint identically, and
`tools/list` publishes it as BOTH the top-level `Tool.title` and `annotations.title` (#1180). The title
argument the decorator used to take is gone — passing one is a compile error — and a catalog entry
with no title is refused when it is loaded, so a stale catalog fails the boot instead of publishing
untitled tools. Write the title a person would read ("Find orders"); never derive it from the name.
Everything else is read off the contract by `@webpieces/api-doc-model` at BUILD time:

| fact | source |
|---|---|
| `title` / `annotations.title` | the method's `@summary` JSDoc tag — the OpenAPI operation's `summary` |
| `description` | the method's JSDoc body, or its `@mcp` tag — the same words the partner reads in OpenAPI |
| `inputSchema` / `outputSchema` | the declared request and response types, with each field's JSDoc as its description; `inputSchema.description` is the request DTO's JSDoc and `outputSchema.description` is the method's `@returns` — the sentence OpenAPI publishes as the success response's description (#1292) |
| `readOnlyHint` / `idempotentHint` | `@Endpoint`'s `operation` — `READ`, `WRITE_IDEMPOTENT` or `WRITE` |
| `destructiveHint` | `false` on a `READ`; on a write, `true` (MCP's safe default) unless `@Endpoint` declares `{ additive: true }` — it only ever adds — which makes it `false` (#1422). `additive` on a `READ` does not compile |
| `openWorldHint` | `@Endpoint`'s `openWorld` option |
| `x-mcp-header` | the field's `@mcpHeader <token>` JSDoc tag |

No `@privateRemarks` text reaches any of it: the generator drops the tag at extraction, and it refuses
a tool whose method has no `@returns` or that reaches a schema with no JSDoc description, exactly as it
refuses them for OpenAPI (#1292). The server serves the catalog's descriptions verbatim —
`McpServedDescriptions.integration.spec.ts` boots it on the partner-api golden catalog and reads them
back through `tools/list`.

### `inputSchema` is closed, `outputSchema` is open (#1441)

Strict in, tolerant out. Every object in an `inputSchema` carries `additionalProperties: false`, so a
caller's misspelled argument is refused instead of silently ignored. No object in a PUBLISHED
`outputSchema` does, at any depth — not the response, not a nested DTO, not a union branch, not a
typed map's value object (a `Record<string, V>` keeps `additionalProperties: <V's schema>`). The
generator writes the catalog's `outputSchema` that way (`ApiJsonSchema.openForClients`), and
`tools/list` and `projectCallToolResult` publish `RegisteredMcpTool.publishedOutputSchema`, opened the
same way, whatever catalog the toolset was handed.

Why: MCP clients — Claude Code, claude.ai, ChatGPT and other connectors — cache a tool's
`outputSchema` when they connect and validate every `structuredContent` against that cached copy, and
provider-hosted connectors do not reliably refresh it. A closed output schema made adding any response
field a break for every session already connected. So the compatibility rule for a tool's response is:

- **Adding a response field is additive and safe.** A client holding the old schema accepts it.
- **Removing, renaming or narrowing one is breaking** (dropping a field, making a required field
  optional or nullable, removing an enum value, changing a type). Treat it like any other breaking
  contract change.

The server itself stays strict: before sending a result it validates it against the catalog schema
with `ApiJsonSchemaValidator`, which refuses a key the contract never declared whether or not the
published schema is open — so a controller leaking an internal field still fails as an
implementation error. `McpOpenOutputSchema.feature.spec.ts` proves both halves with the official SDK
`Client`.

### A remote binding's result is read tolerantly (#1525)

A `McpApiBinding.remote(...)` result is another service's HTTP response, and that service deploys on
its own schedule — during a bottom-up release it runs a contract one release newer than this MCP
server for hours, and after a per-service rollback for days. So, for a REMOTE binding only, the
server projects the result onto the compiled `outputSchema` before validating it
(`ApiJsonSchema.dropUndeclaredKeys`): every undeclared key is dropped at every depth, objects inside
arrays included, and each dropped path is logged once per process per `Api.method`
(`MCP tool <name> (<Api>.<method>) dropped undeclared key $.orders[].shard ...`). Typed maps and
explicitly open objects (`JsonValueDto`) keep every key. Then the same strict validation runs, so a
missing required field, a wrong type, a null in a non-nullable field and an unknown enum value still
fail the call. Adding an ENUM value to a response an MCP server binds remotely therefore requires that
MCP server to deploy first. A LOCAL binding is not projected: an undeclared key from this process's own
controller is still an implementation error. `McpRemoteTolerantReader.feature.spec.ts` proves it.

### An optional field returned as `null` is sent absent (#1496)

An optional DTO field (`organizationId?: string`) publishes as absent-or-a-value, never `null`. A row
mapper that copies a SQL `NULL` into it still compiles, and every `createApiClient` caller accepts the
reply, so before sending a result the toolset drops every OPTIONAL property holding `null`, at every
depth the schema describes (`ApiJsonSchema.omitOptionalNulls`). The agent then reads the same document
whether the source held NULL or omitted the field, and the published schema stays "absent, not null".
A `null` in a REQUIRED field, or in any non-nullable value, still fails the call as an implementation
error, and its logged cause names the fix (`… is required in the DTO but holds null — supply a value,
or declare the field optional (or `| null`) in the DTO`). `McpOptionalNull.feature.spec.ts` drives all
three cases through the SDK `Client`.

Every `@Endpoint` declares one enum-backed operation, independent of its required HTTP verb
argument: a GET may deliberately write and a POST may be a read.

A method that binds any argument to the URL (`@PathParam` / `@QueryParam`) is not an MCP tool: a
tool receives exactly one input object, so `McpToolRegistry` refuses `@WpMcpTool` on such a method
at boot. A tool therefore cannot claim to be
read-only while its endpoint declares `WRITE` — the contradiction is unrepresentable.

## One toolset, two transports

The TOOLS and their POLICY are the same for every caller; only the way in differs. So the package is
split in two layers:

- **`McpToolset`** — the shared core: WHICH tools are served (bindings, catalogs, profiles), the
  per-caller `AuthorizedMcpTools` projection, input/output schema validation, dispatch through
  `binding.invoke`, and error translation. Its ONLY input about the caller is the CURRENT
  `RequestContext` — the trusted USER_ID / USER_ROLES / ORG_ID and a `VerifiedMachineCaller`, exactly what
  `AuthorizationService.authorize` reads. `@WpAuthorization` on the contract is the single policy everywhere.
  An AI agent with no user is a caller with roles and no user id (#1420): an `mcpOAuth` authority returns
  `new AuthenticatedCaller(undefined, ['order-bot'], [], {}, new AuthenticatedMachineIdentity(...))`, a
  `ROLES ['admin', 'order-bot']` tool is listed and callable for it, and `McpInvocationContext.roles`
  reports its roles. `ALL_USERS` still requires a user.
- **a transport** — whose only job is to establish that context.

```ts
const toolset = new McpToolset(
    [McpApiBinding.local(StoresApi, router)],               // McpApiBinding.local / .remote, unchanged
    McpToolCatalog.fromPackages(['@myorg/my-apis'], __dirname),
    router.authorizationService(),
    ['user'],                                               // #1187 profiles: WHICH tools this toolset serves
);
```

| transport | the caller is | use |
|---|---|---|
| `WpMcpInMemory.connect(toolset)` | whoever is trusted in the `RequestContext` of the code calling the client | an in-process agent that runs its own model loop (ai-chat) |
| `new WpMcpServer(config, toolset).bind(app, options)` | whoever ONE of `config.setAuth([...])`'s modes verified | a service-to-service hop, a customer's AI, an off-the-shelf connector |

### In-memory

```ts
const client: Client = await WpMcpInMemory.connect(toolset);   // MCP SDK Client, InMemoryTransport pair
// inside a request whose caller the endpoint's AuthFilter already verified:
const { tools } = await client.listTools();
await client.callTool({ name: 'stores_pause', arguments: { storeId } });
```

There is no credential. The caller is READ PER REQUEST from the `RequestContext` of the code calling
`listTools()` / `callTool()`, and NEVER captured at connect: apps cache one client per process, so a
connect-time capture would run user B's call as user A. The SDK delivers each in-memory message
synchronously inside the caller's own `send` (as a JSON copy, exactly what the wire would carry), so the
toolset's handlers run in the caller's async context. A call made outside any `RequestContext` is refused,
never run as nobody. The tool runs in the caller's own scope, so a local binding's
`InvocationAuthentication` finds the verified ingress the endpoint's `AuthFilter` completed there. No
tools/list cache hint is sent, so the shared client never serves one caller's list to another.

### HTTP

One server = one path = one toolset (one profile set). `/mcp/user` and `/mcp/admin` are two servers over
two toolsets — paths split by WHICH TOOLS, never by HOW THE CALLER AUTHENTICATES.

### Several clients: `McpClientSet`

An agent may hold several clients — its in-memory toolset plus another service's remote endpoint. Tool
names are flat across servers, so `McpClientSet.merge([...])` refuses a name two clients publish
(`McpDuplicateToolError`, at connect time and again on every `listTools()`, because each server projects
per caller) and routes `callTool` by name.

## HTTP authentication: an OR-set of the existing `@WpAuth` modes, plus `mcpOAuth(...)`

There is no second auth vocabulary. The server takes the same builders endpoints use, verified by the
same hooks the endpoint `AuthFilter` uses (`router.credentialVerifiers()`):

```ts
new WpMcpServerConfig()
    .setName(...).setTitle(...).setDescription(...).setWebsiteUrl(...).setVersion(...)
    .setResource('https://api.example.com/mcp/user')
    .setAuth([oidcSameProject()])                                         // now: internal only
    .setCredentialVerifiers(router.credentialVerifiers());
//  .setAuth([oidcSameProject(), jwt(), apiKey('partner', creds),         // later: customers' AI
//            mcpOAuth(authority, ['https://login.example.com'], ['tools'],
//                     McpAccessTokenFormat.opaquePrefix('wpmcp_'))])
```

| mode | claims a request carrying | use |
|---|---|---|
| `oidcSameProject()` / `oidcSvcs([...])` | `Bearer` with a Google `iss` (or an off-GCP `dev-oidc.` token) | internal svc-to-svc MCP; the only modes (with `sharedSecret`) whose forwarded trusted context is believed |
| `jwt()` | every other `Bearer` no other configured mode claims | the app's `JwtHook` — our own user token, or a customer agent holding it |
| `apiKey(regime, creds)` | its own declared header(s) | a customer's custom agent |
| `sharedSecret(key)` | `Authorization: Webpieces <secret>` | internal deployments that chose it |
| `mcpOAuth(...)` **(new)** | `Bearer` of the shape its `McpAccessTokenFormat` declares | off-the-shelf connectors (Claude / ChatGPT): RFC 9728 metadata, 401 `WWW-Authenticate` discovery, audience = canonical resource |
| `vendorAuth(...)` / public | — | refused: public does not compile in `setAuth([...])`, `vendorAuth(...)` is refused at startup — neither identifies a caller to authorize tools against |

`mcpOAuth(authority, authorizationServers, requiredScopes, tokenFormat, maxAccountValidationAgeSeconds?)`
holds everything OAuth-only — the former `setAccessTokenAuthority`, `setAuthorizationServers`,
`setRequiredScopes` and `setMaxAccountValidationAgeSeconds` setters, which are DELETED. They are
required only when the mode is in the set. `tokenFormat` says how the authority's tokens look:
`McpAccessTokenFormat.opaquePrefix('wpmcp_')`, `.jwtIssuer()` (a JWT whose `iss` is one of
`authorizationServers`), or `.everyBearer()` (legal only when no other bearer mode is in the set).
`WpMcpServer.protectedResourceMetadata()` exists only on a server with `mcpOAuth(...)`.

### Classify, then verify with exactly ONE verifier

Credentials are self-describing, so one path serves every mode. The request is classified from
UNVERIFIED surface facts — which header; a JWT's unverified `iss` — and handed to exactly ONE verifier.
Classifying on unverified data is safe because the chosen verifier fully verifies: a token that merely
claims `iss: accounts.google.com` fails Google's verification and the request is a 401. It never falls
through to another mode.

- No claimant: an `mcpOAuth(...)` server answers with the discovery challenge; any other server a plain 401.
- Two claimants (an api-key header AND a bearer): ambiguous, refused — never "pick the one that works".
- One claimant: its rejection IS the answer. An authenticated caller lacking a role gets the normal
  authorization refusal (a hidden tool), never a retry as another mode.
- Only `mcpOAuth(...)` emits `WWW-Authenticate` discovery; every other rejection is a plain 401 with no
  hint of which mode came closest.
- `claims()` sets are disjoint BY CONSTRUCTION, and `bind(...)` refuses a set that could overlap
  (`mcpOAuth(..., everyBearer())` or a bearer `apiKey(...)` beside another bearer mode, an
  `mcpOAuth(..., jwtIssuer())` trusting a Google issuer beside an OIDC mode), a mode whose verifier is
  not bound (naming the binding line), and `vendorAuth` / public.
- Trusted context and surface (`llm`) come from the mode that authenticated. Inbound trusted headers are
  reconciled exactly as on ordinary routes: believed only from a verified OIDC / shared-secret hop, and on
  every other mode admitted only when the credential itself vouched for the same value.

### `WpMcpRemote`: the client for the internal door

```ts
const client = await WpMcpRemote.connect(
    'https://svc-b.example.com/mcp/user',
    oidcSameProject(),
    gcpOidc,
    new WpMcpRemoteOptions(hostApprovalHook), // REQUIRED; McpApprovalHooks.ALLOW_ALL runs every tool
);
```

A `WpMcpClient` — the MCP SDK `Client`, with every method unchanged except `callTool` — whose
transport, PER POST, mints an OIDC ID token for the callee origin (as `http-client-node` does — `gcpOidc`
is `GcpOidc` from `@webpieces/gcp-identity`) and forwards the current `RequestContext`'s transferable
keys, trusted ones included, so the callee's `@WpAuthorization` judges the user on whose behalf THIS call
is made. Per POST for the same cached-client reason as in-memory; it caches no response either.

#### The approval hook: the HOST decides which calls a person must approve (#1422)

`WpMcpRemoteOptions.approvalHook` is required, so every host makes a conscious choice. On EVERY
`callTool`, the client builds an `McpRemoteToolCall` — the tool's name, its `operation` (`READ`, `WRITE`,
`WRITE_IDEMPOTENT` from `@webpieces/core-util`, or `UNKNOWN_OPERATION`), its annotations as the server
sent them, title, description, `inputSchema`, the exact `args` that would be sent, and the `remoteUrl` —
and awaits `hook.check(call)` inside the caller's `RequestContext`:

| decision | what the client does |
|---|---|
| `McpApprovalDecision.allow()` | sends the call, exactly as the SDK client does |
| `McpApprovalDecision.requireApproval(summary?)` | sends NOTHING; returns a RESULT (not an error) — text `Waiting for approval: <summary or tool>`, `structuredContent: { status: 'approval_required', tool, args, summary }`, `_meta: { 'webpieces/approvalRequired': true }` — so a model reads "waiting", not "failed". `McpApprovalRequired.from(result)` recognises it (and returns `undefined` for any other result) |
| `McpApprovalDecision.deny(reason, summary?)` | sends NOTHING; returns `isError: true` with `reason` as the text and `structuredContent: { status: 'denied', tool, reason, summary }` |
| the hook throws | sends NOTHING; the error propagates (fail closed) |

`operation` is reversed from the tool's `readOnlyHint` / `idempotentHint` by `operationForMcpHints`,
beside `mcpHintsForOperation` in `@webpieces/core-util` (`destructiveHint` is not read, so an `additive`
write is still a `WRITE`). The client keeps a per-client map of tool metadata, filled by every
`listTools`; a name it has not seen triggers ONE `listTools` (all pages), and a name the server still does
not list reaches the hook as `UNKNOWN_OPERATION` with empty annotations — the hook decides, and the
server refuses an unknown tool anyway if the hook allows it. `McpApprovalHooks.ALLOW_ALL` looks up nothing,
so a host that chose it sends exactly the bytes it sent before the hook existed.

**The hook runs on every call.** It must be cheap, and it must not depend on approval state webpieces
keeps — webpieces keeps NONE. What counts as approved, expiry, audit, single use and the card are the
app's; the app hands state to its hook through its own `RequestContext` keys.

**A worked host pattern** (an example, not a webpieces feature):

1. When the model calls a WRITE tool, the hook returns `requireApproval(...)`.
2. The host's client wrapper sees `McpApprovalRequired.from(result)`. It stores `{tool, args}` under an id
   and shows a card. The model is told "waiting".
3. When the person approves, the HOST's own code — not the model — loads the stored request, sets a
   host-defined, NON-transferable context key (`ContextKey.untrusted<string>('approvedTool')`, no HTTP
   header), calls `callTool`, and removes the key in `finally`.
4. The hook allows the call when that key is present and names the same tool.
5. Only then is the model run, with the result, so it never runs while the key is set.

```ts
class HostApprovalHook implements McpApprovalHook {
    check(call: McpRemoteToolCall): McpApprovalDecision {
        if (call.tool.operation === READ) return McpApprovalDecision.allow();
        if (RequestContext.getUntrusted(APPROVED_TOOL) === call.tool.name) return McpApprovalDecision.allow();
        return McpApprovalDecision.requireApproval(`Run ${call.tool.title ?? call.tool.name}`);
    }
}
```

**Residual risk:** the gate lives in the host. A host built with `McpApprovalHooks.ALLOW_ALL`, or rolled
back to before its hook existed, runs every tool it is given. That is inherent to host-side approval, and
it is the same for Claude Code. There is deliberately no check in the MCP server or `McpApiDispatcher`:
one server is called by coding agents that run their own approval UI and by an app's chat service that
shows its own cards, and a server-side gate would break the hosts that approve their own way.

## Endpoints need NO new auth for MCP

The MCP credential never becomes a downstream credential: a local binding passes a token-free
`InvocationAuthentication` through the ordinary filter chain, and a remote binding uses the contract's
own `oidcSameProject()` / `oidcSvcs(...)` / `sharedSecret(...)`. So ONE method serves an in-process agent
(in-memory) and a customer's LLM (HTTP `jwt()` / OAuth) unchanged — add `jwt()` to `@WpAuth` only if a
GUI also calls the endpoint directly:

```ts
@WpAuth([oidcSameProject()])
@WpAuthorization({ authType: AuthorizationType.ROLES, roles: ['OPERATOR', 'MEALCO_OPS'] })
@Endpoint(POST, '/pause-store', WRITE, RPC)
@WpMcpTool('stores_pause', { profiles: ['user'] })
```

### `SERVICE_ONLY` can never be an MCP tool

`AuthorizationType.SERVICE_ONLY` admits a bare service hop — current-hop machine evidence and nothing
about a user. An MCP call is always made on behalf of a MODEL, so such a policy is wrong in both
directions: behind an HTTP door with a user-token mode every model call is denied, and behind an OIDC door
or an in-memory client running in an OIDC-ingressed request the service hop itself would satisfy it —
admitting every model behind that service. So `McpToolset` REFUSES to build when a `@WpMcpTool` declares
`SERVICE_ONLY`, naming the method. Use `USERS_OR_SERVICES`, `ALL_USERS` or `ROLES` on anything you mark
`@WpMcpTool`.

## Booting: the toolset is constructed with the generated catalogs

The api library's build (its `openapi-generate` target — tag the library `generate:openapi`) writes one
`mcp-<ContractClass>-tools.json` per MCP contract into its build output, beside the OpenAPI documents.
Hand them to `McpToolset` with ONE call that works in every environment:

```ts
const catalogs = McpToolCatalog.fromPackages(['@myorg/my-apis'], __dirname);
const toolset = new McpToolset(bindings, catalogs, router.authorizationService(), [Mcp.DEFAULT]);
```

`fromPackages` resolves each package from `__dirname` the way node does. A BUILT or published package
(a Docker image relinking `node_modules/@myorg/*` onto `dist/`) holds the files beside its
`package.json`; a workspace SOURCE directory (pnpm linking onto `libraries/...` for local dev and
vitest) holds a `project.json`, and the files are read from the outputPath of the target its
`openapi-generate` dependsOn (its `build`) — which is why nx.json's targetDefaults for a server's `test`
(and `build`) must dependsOn `^openapi-generate`; `validate-nx-wiring` prints the exact line.

`McpToolRegistry` (built by the `McpToolset` constructor) FAILS FAST at boot, naming every directory the catalogs were read from, when a bound
contract has no catalog, a catalog's contract is not bound, or a tool name is declared twice — and when
a registered `@WpMcpTool` is absent from its contract's catalog: a tool the build never saw is a tool
whose schema nobody checked. Tool arguments and structured output are
validated against those same schemas by `ApiJsonSchemaValidator`, so the shape an agent is shown and
the shape the server accepts are the same bytes rather than two derivations of one contract.

Before #984 the schemas were instead built at boot from `@WpDtoField` reflect-metadata. That spelling,
`@WpDto`, `WpDtoFieldOptions`, `WpDtoMapFieldOptions`, `WpMcpHeader`, `@WpResponseDto` and
`DtoSchemaBuilder` are all DELETED — see the migration note in `responsibilities.md`.

### Typed maps

A `Record<string, V>` is read straight off the declared type and emits
`{ type: 'object', additionalProperties: <value schema> }`. Validation checks every value
(`$.translations.es must be a string`). A map is still a CLOSED schema: no key can carry an unspecified
value, and `ApiJsonSchema.isClosed(schema)` answers that for both forms — use it rather than
`schema.additionalProperties === false`, which wrongly rejects typed maps.

### Nullable

`externalId: string | null` publishes as `type: ["string", "null"]`, which is a different wire document
from omitting the key. OPTIONAL (`externalId?: string`) is the absence of the field from `required`.
The two are kept apart.

## Configuration

`WpMcpServerConfig` is built with fluent setters — every name sits next to its own value, so no two
settings can be swapped, and a future setting is an additive setter rather than a breaking signature
change. WHICH tools are served is the `McpToolset`, not the config:

```ts
const config = new WpMcpServerConfig()
    .setName('my-server')
    .setTitle('My Product')
    .setDescription('Search and manage My Product accounts from any MCP client.')
    .setWebsiteUrl('https://www.example.com/my-product')
    .setVersion('1.0.0')
    .setResource('https://api.example.com/mcp')
    .setAuth([
        mcpOAuth(authority, ['https://login.example.com'], ['tools'],
                 McpAccessTokenFormat.opaquePrefix('wpmcp_'), 15 * 60),
    ]);

// The tools/call error translator is a PROCESS-GLOBAL, not a member of this config:
McpRegistry.setErrorTranslator(new MyMcpErrorTranslator());
```

Each setter validates its own value immediately and names itself in the failure: `setResource(...)`
and every `mcpOAuth(...)` authorization server must be an absolute URL, because they are compared
against a token's audience and issuer. `mcpOAuth(...)`'s `maxAccountValidationAgeSeconds` defaults to one
hour and is capped there. `setCredentialVerifiers(router.credentialVerifiers())` is required once
`setAuth([...])` holds any `@WpAuth` mode.

`setTitle`, `setDescription` and `setWebsiteUrl` are REQUIRED and are sent on `initialize`'s
`serverInfo` (and on every modern-era result's `io.modelcontextprotocol/serverInfo` meta) as
`title`, `description` and `websiteUrl`:

| setter | `serverInfo` field | validation |
|---|---|---|
| `setTitle(title)` | `title` (MCP 2025-06-18) | one line, at most 100 characters |
| `setDescription(description)` | `description` (MCP 2025-11-25) | non-empty, at most 2000 characters |
| `setWebsiteUrl(url)` | `websiteUrl` (MCP 2025-11-25) | absolute `https://` URL |

The limits are the Claude Connectors Directory's listing Name and Description limits. The app sets all
three because the server cannot derive them: it does not read the OpenAPI manifest at runtime, and one
server may bind contracts from several api libraries. `websiteUrl` is a page a human reads (the product
homepage or docs site), so it is never derived from `setResource` — that is the MCP endpoint, not a
website. There are no defaults; a missing one fails `bind(...)` naming the setter, like `setName`.

`setIcons(...)` is the only optional setting (the error
translator is process-global, on `McpRegistry`); everything else is required and
`WpMcpServer.bind(...)` fails at startup listing **every** missing setter
(`WpMcpServerConfig is missing setResource(...)`). That is deliberate: with `mcpOAuth(...)`, a
misconfigured audience or issuer otherwise surfaces as a first-request `401 + WWW-Authenticate`, which is
the OAuth discovery signal, so a client answers it by re-authenticating and failing again — forever.

Applications supply the toolset, the endpoint path, and deployment topology. There is no
framework-owned `/mcp` path:

```ts
const toolset = new McpToolset(
    [
        McpApiBinding.local(OrdersApi, apiFactory),
        McpApiBinding.remote(RemoteOrdersApi, () => remoteOrdersClient),
    ],
    catalogs,
    apiFactory.authorizationService(),
    [Mcp.DEFAULT],
);
const mcp = new WpMcpServer(config, toolset);
mcp.bind(
    expressApp,
    new McpBindOptions(
        connectorConfig.endpointPath,
        McpDeployment.singleProcess(),
        new McpListChangeNotificationsOff(), // a static catalogue; see "List-change notifications"
    ),
);
```

`bind(...)` registers POST at that path plus a 405 (`Allow: POST`) for every other method there —
neither served era has a session GET here (2026-07-28 has none at all, and the 2025 leg is the SDK's
STATELESS fallback, which answers the 2025 session GET/DELETE with the same 405), so a probe gets a
method error rather than a 404. It may be called only
once: one server serves exactly one canonical resource URI. `WpMcpServerConfig.resource` is that URI,
fixed for the process lifetime and never derived from the request `Host` (a host-derived audience would
make the boundary's own audience check circular — a confused deputy), and its path must equal
`endpointPath`, which `bind(...)` verifies. A second hostname is a second deployment, not a second
audience.

### List-change notifications: ON or OFF, never defaulted (#1472)

The third `McpBindOptions` argument is REQUIRED and is one of two classes:

| | `new McpListChangeNotificationsOff()` | `new McpListChangeNotificationsOn(maxSubscriptions = 1024)` |
|---|---|---|
| `server/discover` and legacy `initialize` | `tools: { listChanged: false }` (and `resources: { listChanged: false }` with MCP Apps); never `resources.subscribe` | `tools: { listChanged: true }` |
| `subscriptions/listen` | answered at once: `notifications/subscriptions/acknowledged` with an EMPTY filter `{}`, then the spec's graceful-completion result `{"resultType":"complete","_meta":{"io.modelcontextprotocol/subscriptionId":<id>,…}}`, then the stream closes. No subscription is held | a long-lived SSE stream with the honored filter, kept alive by `keepAliveMs` pings |
| publishing a change | impossible — the class has no `toolsChanged()` | `notifications.toolsChanged()` on the instance you bound with |
| `tools/list`, `tools/call`, MCP App resources, auth, lifecycle logs | unchanged | unchanged |

**Choose OFF unless the application calls `toolsChanged()`.** A static catalogue that advertises
`listChanged: true` invites every client to park a `subscriptions/listen` stream for the deployment's
whole request lifetime, waiting for a notification that never comes — production saw ~30-minute
listen streams by the hundred. The SDK client's automatic list-change watcher opens a stream only for
the intersection of what it wants and what the server advertises, so OFF ends them at the source.

OFF is the protocol's own shape, not a reverse-proxy trick: the acknowledgment's filter is "the subset
the server agreed to honor" with unsupported types omitted, and the completion result is exactly the
frame the SDK itself writes when it ends a subscription on shutdown. Everything else about the listen
request — the protocol revision check, the `Mcp-Method` header check, `-32602` for a missing or invalid
filter, and the bearer credential (an anonymous listen is still a `401`) — is still the SDK's or the
`bind(...)` boundary's, unchanged.

ON is for a catalogue that really changes at runtime. Keep the instance and publish through it:

```ts
const notifications = new McpListChangeNotificationsOn();
mcp.bind(expressApp, new McpBindOptions(path, McpDeployment.distributed(sharedBus), notifications));
// later, after the catalogue changed:
notifications.toolsChanged(); // notifications/tools/list_changed on every stream that opted in
```

`toolsChanged()` publishes on the bus of every server bound with that instance (a no-op before `bind`
and when no stream is open). There is no `WpMcpServer.toolsChanged()` any more, and there is nothing
to call on an OFF server: a change on a server that told clients it never changes does not compile.

**Rollout notes.**

- Discovery is cached by clients for up to the deployment's `ttlMs` (the `server/discover` and
  `tools/list` cache hint), so the new advertisement takes effect as clients refresh discovery or
  reconnect — not instantly. Nothing here can promise that a third-party client discards a cached
  `listChanged: true`, or that it will not retry a listen; it can only promise that every retry is
  answered and closed at once instead of being held.
- Streams already open when a new release rolls out end the normal way: `WpMcpServer.close()` during
  shutdown sends each the graceful-completion result before closing it. Reconnecting clients then meet
  the new advertisement.
- To verify a rollout, read `server/discover` (expect `listChanged: false`) and compare
  `subscriptions/listen` lifetimes in the [HTTP lifecycle diagnostics](#mcp-http-lifecycle-diagnostics)
  before and after: with OFF they should be milliseconds, not the request timeout.
- OFF needs no shared bus. ON on more than one instance needs `McpDeployment.distributed(sharedBus)`,
  or a change published on one instance never reaches streams held by the others.

**Migration (breaking).** `new McpBindOptions(path, deployment, allowedOrigins?, maxSubscriptions?,
keepAliveMs?)` is now `new McpBindOptions(path, deployment, notifications, allowedOrigins?,
keepAliveMs?)`. Every call site must state a mode: a server that never called `toolsChanged()` passes
`new McpListChangeNotificationsOff()`; one that did passes `new McpListChangeNotificationsOn(maxSubscriptions)`
(the old fifth argument) and replaces `mcp.toolsChanged()` with that instance's `toolsChanged()`.
`McpBindOptions.maxSubscriptions` moved to `McpListChangeNotificationsOn.maxSubscriptions`.

## Protocol revisions: negotiated, never pinned

One endpoint serves BOTH MCP wire eras from one tool registry — modern (2026-07-28, per-request
`_meta` envelope) and legacy (the 2025-11-25 family, negotiated by `initialize`). The official SDK
classifies each request and answers it on the matching leg, calling the SAME server factory for both,
so the two eras can never drift apart. There is no configuration for this and no way to turn it off:
a revision an app can pin is a revision an app can pin itself out of reach with, which is exactly what
happened when this bridge was modern-only and every shipping client (all still on the 2025
generation) got `-32022 Unsupported protocol version` at `initialize`. Only a revision NO era knows is
refused, which is what the MCP lifecycle spec asks of a server.

The caller's credential is verified identically on both legs, at the `bind(...)` HTTP boundary, before
the SDK is involved — the era is the SDK's decision, the authentication is not.

The official MCP v2 server and Node adapter own JSON-RPC validation for both eras, JSON versus
request-scoped SSE responses, backpressure, cancellation, keepalives, and subscriptions. Webpieces
owns the Express path, root `RequestContext`, authentication boundary, schema-derived tool registry,
and dispatch through the normal API proxy.

Import `MCP_INVOCATION_CONTEXT`, `McpInvocationContext` and the `McpProgressReporter` type from
`@webpieces/core-util`; these lightweight contracts are no longer exported by `@webpieces/mcp-server`.
They use the existing `RequestContext`, with no additional context scope or MCP SDK dependency.

During a tool invocation, `RequestContext.getTrusted(MCP_INVOCATION_CONTEXT)` exposes the verified
JSON-RPC ID, tool/user/role facts, the official SDK cancellation `AbortSignal`, and (when the client
supplied `_meta.progressToken`) a `reportProgress(...)` callback. Progress remains related to that
one request and causes the official handler to select request-scoped SSE; closing that response
aborts the same signal. The context key has no HTTP header and is never propagated as caller input.

Local bindings require explicit tool exposure and valid common authorization. They pass a token-free
`InvocationAuthentication` through `ApiFactory.createInvocationApiClient`, preserving the ordinary
logging, authentication and authorization filters. The proof identifies the actual endpoint and
original verified ingress scope. No endpoint JWT is minted or parsed and no GUI `JWT_HOOK` is required.
Remote bindings declare `oidcSameProject()`, `oidcSvcs(...)` or `sharedSecret(...)` network credentials. The generated Node
client chooses its service mechanism before forwarding verified delegated facts; the MCP bearer never
becomes a downstream credential.

`McpDeployment.singleProcess()` uses an in-memory invalidation bus and makes that limit explicit.
Distributed deployments must use `McpDeployment.distributed(sharedBus)`. List responses have a bounded
TTL, registry metadata contains a surface-derived revision, `McpListChangeNotificationsOn.toolsChanged()`
publishes a level-triggered invalidation, and `close()` drains active response streams. A reconnecting client must
re-listen and refresh its authoritative lists; notifications are not a durable or replayable event log.

With `mcpOAuth(...)`, the authority verifies issuer, signature/token state, expiry, scopes, the exact
resource URI, and current account state. Neither served era keeps a session here, so the credential is
verified once per POST at the `bind(...)` HTTP boundary, before the SDK is involved; tool handlers never
re-verify it. A rejected token must be thrown as `ApiUnauthorizedError` (answered 401 +
`WWW-Authenticate`); any other throw from the authority is an implementation failure (500). MCP access
tokens are capped at 30 days.

## Principal, policy and request context

`VerifiedMcpCredential.caller` is the application's `AuthenticatedCaller` resolved from current account
facts. `principalRoles` is derived from that caller, a public hard cut from the old listing-role field.
The framework publishes its canonical USER_ID and JSON-array USER_ROLES; custom trusted facts come from the verified caller entries. Security metadata
(issuer, exact resource, scopes, issuance/expiry and account validation time) remains on the credential.

The framework publishes the caller's trusted entries and `llm` surface immediately after verification,
then reconciles inbound trusted headers using the same operation as ordinary HTTP. Contradictory or
unvouched identity/surface headers are rejected. The common `AuthorizationService` governs the request's authorized
tool view before SDK processing; only explicit `ApiForbiddenError` denials hide tools. Policy/datastore
failures propagate to the safe ingress boundary. Documentation, synchronous SDK schema lookup and call
name resolution all use that view. The dispatcher independently checks the same policy before input
validation and invocation. A hidden tool is indistinguishable from an unknown name and triggers no
schema validation or binding invocation.

Each HTTP POST has one transport-owned `RequestContext.run`, including malformed-body failures. Local
invocation opens no detached/nested scope and retains the original transport request, request/action IDs,
custom context and downstream response-header accumulation. Its immutable `InvocationAuthentication`
is carried on that invocation's proxy/MethodMeta, never on a mutable ambient credential slot. Normal
receiving endpoint authorization runs against the same canonical trusted facts. A captured/restored
snapshot cannot reuse the local proof. GUI HTTP requests verify their own bearer normally. Remote
bindings authenticate their own hop before accepting delegated facts; another HTTP process has its
own scope. `SERVICE_ONLY` requires actual current-hop machine evidence, even when the surface is `llm`.

See [the authorization migration and release order](../../../docs/authorization-migration.md).


## Error boundary

`WpMcpErrorTranslator` is the one place a failure becomes an MCP reply, mirroring
`WebpiecesDefaultErrorTranslator`: an error in, the exact wire shape out. Each entry point has exactly one catch
that delegates to it. HTTP ingress uses one translating wrapper and all SDK callbacks use one shared catch implementation with explicit protocol/tool stage; the dispatcher and invokers have none. Classification is
the shared `ApiErrorBoundary.encode` rule (a non-`ApiError`, or a caller-local `ApiConnectionError`,
publishes as kind `implementation`). The boundary never substitutes an object for the thrown error,
so an app's `McpErrorTranslator` can `instanceof` its own error classes.

There is ONE method per BOUNDARY, named for the boundary it guards. They cannot be one shape — the
MCP spec fixes each. The shared SDK catch selects protocol versus tool rendering by operation/stage:

| Boundary | Method | Reply |
|---|---|---|
| before the SDK: bearer, `Origin`, malformed body | `toBearerBoundaryResponse(error): HttpResponseDto<McpHttpErrorBody> \| HttpResponseDto<OAuthErrorBody>` | HTTP 401 + `WWW-Authenticate` / 403 / 400, anything else 500; an `OAuthProtocolError` gets the RFC 6749/6750 body at its own status |
| `tools/list` | `toListError(error): never` | throws JSON-RPC `-32602` (bad request) or `-32603` `Internal Error` |
| `tools/call`, tool found: bad arguments, endpoint policy denial, JWT/OIDC mint failure, any local or remote failure, output-schema or serialization failure | `toToolCallResult(error): CallToolResult` (delegates to `McpRegistry.getErrorTranslator().toWire`) | `isError: true` result |
| `tools/call`, unknown or hidden tool name (including a dispatcher policy recheck denial) | `unknownTool(name)` | JSON-RPC `-32602` `Unknown tool: <name>` |

The pre-SDK boundary produces a VALUE like every other API in the framework and `WpMcpServer` writes
it through the same `ExpressResponseWriter` the ordinary HTTP path uses — it does not hand-roll
`res.status(...).json(...)`. The body stays JSON-RPC shaped because an MCP client expects that — except for an `OAuthProtocolError`
(an authorization service refusing the bearer with `invalid_token` / `insufficient_scope`), which is
answered in the RFC shape by `OAuthErrorResponse`, keeping this server's challenge on a 401;
`HttpResponseDto` is generic and its header LIST carries `WWW-Authenticate`.

`toListError` is typed `never` — it THROWS rather than returning a value the caller must remember to
throw — and it is LOAD-BEARING for disclosure, not defence in depth: the official SDK wraps a foreign
throw in `-32603` but copies its `message` onto the wire verbatim (measured and pinned by
`McpSdkForeignThrow.spec.ts`).

**Operator logging is NOT in the translator.** The edges with no filter chain above them — bearer
verification, `Origin`, a malformed body, `tools/list` — are wrapped in `LogApiCall`, which is this
repo's one line on logging; `tools/call` dispatches through the ordinary filter chain, so
`LogApiFilter` owns its line. Exactly one `[API-server-resp-FAIL]` / `-OTHER` line per failure, with
the request, the identity and the timing on it, and none of the barer second line
`ApiErrorBoundary.logOperatorDetail` used to add.

The one addition is for failures that are THIS server's bug. Before `tools/list` or `tools/call`
hands an `implementation`-kind failure to the translator, `WpMcpServer` writes one `log.error` with
the error's stack and `requestId=<id>` — the same id the caller is told to give support (#1055). An
MCP output-schema violation needs it most: it is raised after the controller returned, so the only
`LogApiCall` line for that call reads `resp-SUCCESS`. Caller-kind failures (bad-request, end-user,
dependency, ...) get no such line.

`subscriptions/listen` is served by the SDK's listen router, so Webpieces has no handler there; with
`McpListChangeNotificationsOff` Webpieces only reshapes the SDK's empty-acknowledgment stream into an
immediate graceful completion.

`requestId` comes from `RequestContext` and the JSON-RPC id and tool name from the request scope,
so none of the three methods takes a correlation parameter — the deleted `McpFailureScope` was a copy
of context the renderers can already read.

The default `content[0].text` is JSON with an explicit `{ "error": { ... } }` envelope, because some
clients display only content and hide the top-level MCP `isError`. The nested error carries the
precise `kind`, a small ownership `category`, explicit `retry` guidance, a safe message, and the
`requestId`. It may also carry safe fields such as `field`, `callerMessage`, `errorCode`,
`retryAfterSeconds`, and `statusCode`. It never repeats `isError` inside the content.

MCP keeps no retry table of its own: the advice is a function of the ONE outcome
`ApiRegistry.classify` gives every reader (`RetryStrategy`, `LogApiCall`), the endpoint's
operation, and `retryAfterSeconds`. Implementation failures are `category: "bug", retry: "never"` and
tell the caller to give the request ID to support; operator details remain redacted. Generic
dependency failures are also non-retryable, and so is `retries-exhausted` (`category: "dependency",
retry: "never"`): this service already retried that dependency, so the model must not retry it again.
A `CallOutcome.TRANSIENT_FAILURE` — gateway, timeout, unavailable, throttling, backoff, or anything an
app's classifier marks transient — is temporary, but a retry is described as safe only for a `read`
or `write-idempotent` endpoint. A `write` reports `retry: "unsafe-outcome-unknown"`, because a lost
response does not prove the write failed to commit.

Every reply carries the requestId so a user can quote it: `_meta["webpieces/requestId"]` on every
`tools/call` result (success or `isError`), `requestId` in the `isError` payload, and
`error.data.requestId` on JSON-RPC and HTTP-boundary errors.

### The application's own `tools/call` translation

An app owns its error taxonomy and owns how those errors should be explained to a model, so a
registered translator REPLACES the webpieces default for every `tools/call` failure — the same
convention `ExpressWrapper.handleError` applies on the HTTP path. Register one with
`McpRegistry.setErrorTranslator(...)`: ONE process-global per protocol, mirroring `ApiRegistry`
for HTTP and `IpcRegistry` for IPC, so every call site is one unconditional line. (Two MCP servers in
one process therefore share one translator, and registration order matters rather than being fixed at
construction — the trade taken deliberately in issue #968 to make all three protocols read alike.)

```ts
class LangMcpErrorTranslator implements McpErrorTranslator {
    private readonly fallback = new McpDefaultToolCallRenderer();

    toWire(error: Error): CallToolResult {
        if (!(error instanceof LangPassageLockedError)) {
            return this.fallback.toWire(error); // not mine -> webpieces default
        }
        return {
            content: [{ type: 'text', text: `Passage ${error.passageId} is locked.` }],
            structuredContent: { passageId: error.passageId, action: 'ask_the_user_to_unlock' },
            isError: true,
        };
    }
}
```

- `error` is the thrown value itself — webpieces never substitutes another object for it, so
  `instanceof` on the app's own classes works.
- There is no "not mine" return. Decline by DELEGATING to `McpDefaultToolCallRenderer`, the public
  class that IS the webpieces default, so declining is byte-identical to registering nothing.
- A claimed error owns the ENTIRE `CallToolResult` — content, `structuredContent`, `isError`.
- webpieces default-fills `_meta["webpieces/requestId"]` only when the returned result has no
  `_meta`; an app that sets `_meta` keeps it untouched.
- The failure has already been logged by the filter chain when the translator is called, so claiming
  an error can never silently kill observability. A translator that THROWS is reported on its own
  line and the original error still renders the reply.
- The scope is `tools/call` ONLY. `tools/list` and the pre-SDK HTTP boundary stay framework-owned:
  that boundary emits the `401 + WWW-Authenticate: Bearer resource_metadata=...` MCP clients depend
  on for OAuth discovery, and an app rewriting it breaks connector onboarding in a way that is
  extremely hard to debug.

A remote binding's generated client preserves typed dependency gateway, unavailable, timeout, and
backoff failures. Foreign/bodyless responses are classified by status: 408/504 timeout, 429 backoff,
502 bad gateway, and 503 unavailable (or backoff when `Retry-After` is present). Other 4xx remains
the caller service's `ApiImplementationBugError`; other 5xx (500, 501, 566 ...) is `ApiDownstreamBugError`.

### Why there is no `fromWire` on `McpErrorTranslator`

The HTTP and IPC translators have two halves because webpieces sits on both ends of those wires.
An MCP tool result is read by a MODEL, never decoded back into an exception — even through
`WpMcpInMemory` / `WpMcpRemote`, which are the SDK's own `Client` handing the agent the `CallToolResult`
as-is — so there is no return path for webpieces to translate. The pair is one-directional by nature,
not by omission.

The verifier's `accountValidatedAtEpochSeconds` must represent an authoritative enabled/revoked and
role/scope read. The bridge enforces a maximum one-hour decision age; per-request reads are preferred so
offboarding and role changes take effect on the next call. JWT access-token implementations must enforce
an explicit algorithm allowlist plus issuer, exact audience/resource, expiry, type/version, and key
rotation metadata. Opaque tokens remain valid implementations of the same authority contract.

`protectedResourceMetadata()` returns the resource metadata an HTTP adapter can publish at the
well-known OAuth protected-resource endpoint. OAuth token issuance remains pluggable.

### Refusing in the RFC shape from your own OAuth routes

Token issuance, client registration and the authorization endpoint are the app's own express routes.
Refuse there with `OAuthProtocolError` (from `@webpieces/core-util`) and mount
`OAuthExpressErrorHandler` (from `@webpieces/http-server`) as the error handler, so the OAuth client
gets `{ "error": "invalid_grant", "error_description": "..." }` at the RFC status with the right
`WWW-Authenticate`, and the refusal is logged at INFO rather than as a server ERROR:

```typescript
const oauthErrors = new OAuthExpressErrorHandler();
app.post('/oauth/token', urlencoded({ extended: false }), async (req, res) => {
    if (req.body.grant_type !== 'authorization_code') {
        throw new OAuthProtocolError(OAuthErrorCode.UNSUPPORTED_GRANT_TYPE, 'only authorization_code');
    }
    // ...
}, oauthErrors.middleware);

// authorization endpoint: errors go back as a redirect, never a status (RFC 6749 §4.1.2.1)
res.redirect(302, new OAuthAuthorizationErrorRedirect(
    validatedRedirectUri, OAuthErrorCode.ACCESS_DENIED,
    typeof req.query.state === 'string' ? req.query.state : undefined, 'The user declined').toUrl());
```

An authorization service that throws an `OAuthProtocolError` (`invalid_token`, `insufficient_scope`)
while this server verifies a bearer is rendered the same way at the MCP boundary, and a 401 without
its own challenge keeps this server's `resource_metadata` challenge. The status is derived from the
code; only `invalid_client` may choose 400 or 401, and the constructor's overloads make any other
status a compile error. See `docs/portable-ipc-and-errors.md` for the full vocabulary.

That endpoint's URL is `WpMcpServerConfig.resourceMetadataUrl` — RFC 9728 §3.1 path insertion, so
`https://host/mcp` publishes at `https://host/.well-known/oauth-protected-resource/mcp` — and it is the
value of `resource_metadata` in the 401 `WWW-Authenticate` challenge. RFC 9728 §5.1 defines that
parameter as the URL of the metadata DOCUMENT, never the resource identifier itself. The framework
mounts no `.well-known` route; the app publishes the document there.

## Tool profiles and independent endpoints

Profile membership partitions tool exposure; account roles still belong exclusively to
`@WpAuthorization`. Selecting an admin profile never grants admin authority. Import `Mcp` and
`WpMcpTool` from the browser-safe `@webpieces/core-util` package:

```ts
@WpMcpTool('learner_get_passages') // only Mcp.DEFAULT
@WpMcpTool('admin_list_users', { profiles: ['admin'] }) // only admin
@WpMcpTool('shared_tool', { profiles: [Mcp.DEFAULT, 'admin'] })
```

Each declaration also needs the usual endpoint, DTO, authentication, and authorization declarations,
and a `@summary` line in the method's JSDoc for its title.
One argument, an omitted `profiles` property, and explicit `[Mcp.DEFAULT]` all select only the base
group. An explicit list replaces that membership; it never implicitly adds the base group.
Identifiers match `[a-z][a-z0-9-]{0,63}` (1–64 lowercase ASCII letters, digits or hyphens, starting
with a letter). `Mcp.DEFAULT` reserves `default` for the base group. Empty lists, duplicates, unknown
option keys, whitespace, paths, and invalid identifiers are rejected. Lists are snapshotted and sorted.

### Different names for the same method (#1466)

Repeat `@WpMcpTool` on the existing endpoint to give each connection its own product name:

```ts
/**
 * List the caller's issues.
 * @summary List issues
 */
@WpAuth([jwt()])
@WpAuthorization({ authType: AuthorizationType.ALL_USERS })
@Endpoint(POST, '/issues/list', READ, RPC)
@WpMcpTool('bugfixer_list_issues', { profiles: [Mcp.DEFAULT] })
@WpMcpTool('aideveloper_list_issues', { profiles: ['aideveloper'] })
listIssues(request: ListIssuesRequest): Promise<ListIssuesResponse> {
    throw new Error('contract only');
}
```

The `[Mcp.DEFAULT]` toolset lists and accepts only `bugfixer_list_issues`; the
`['aideveloper']` toolset lists and accepts only `aideveloper_list_issues`. Selecting
`[Mcp.DEFAULT, 'aideveloper']` explicitly serves both names, sorted by name, invoking the same method.
Distinct names may also share a profile when the application explicitly wants both identities there.
Decorator order changes neither the identities nor their per-method name ordering. Existing single
`@WpMcpTool` declarations retain their existing names and default membership.

Each name may be declared **once**, even when two declarations use disjoint profiles. To put one
name in several profiles, give its single declaration the combined profiles array. Duplicate names
across methods or contracts are refused before projection, including when the names would be in
different profile selections. Invalid names and profiles are refused as before. Every identity gets
its title, description, DTO schemas, hints, endpoint operation and authorization from the original
method. No identity grants a role. JSDoc links to a method name all its tool identities in sorted order.
`McpInvocationContext.toolName` records the identity actually invoked, so existing endpoint diagnostics
can measure legacy usage. Cached calls using the legacy name still work on the legacy connection.

HTTP and `WpMcpInMemory.connect(...)` use the same mechanism; each request's schema lookup,
list and call use its own profile-and-authorization projection. Regenerate the API library's catalogs
with `pnpm nx run <api-lib>:openapi-generate` after adding or changing identities. Every identity must
appear in its generated `mcp-<Contract>-tools.json`; an excluded identity with a stale or missing entry
still prevents startup. Do not hand-edit catalogs.

Consumers need a published release containing #1466 for `@webpieces/core-util`,
`@webpieces/api-doc-model`, `@webpieces/openapi-generator` and `@webpieces/mcp-server`, with their
Webpieces tooling upgraded to the same release before regenerating and publishing the API library.
Upgrading only the server cannot recover identities an older generator discarded. For tooling that
reads the document model directly, `DocumentedEndpoint.mcpTools` is now the full identity array, and
`McpSchemaRenderer.tool(endpoint, identity)` takes the selected identity. The MCP OpenAPI document
publishes `x-mcp-tools: [{ name, profiles }, ...]` for every operation; the singular `x-mcp-tool`
extension is replaced. The MCP wire tool shape and catalog entry shape are unchanged.
The delivery report on #1466 records the actual published version consumers can install.

The application still owns allowlisted fixed resources and hosts, organization routing and
permissions, OAuth discovery and grants, and connection migration. Configure the legacy and new
surfaces explicitly in the same deployment; never construct an OAuth audience from an unchecked
Host header. Framework support does not retire legacy connections or change DNS, cloud IDs or data.

Configure one independent `WpMcpServer` per mount, each over its own `McpToolset` with the same
bindings, complete catalogs, and receiving router's `AuthorizationService` — the profiles are the
toolset's REQUIRED fourth argument:

```ts
const toolsetFor = (profiles: McpToolProfiles): McpToolset =>
    new McpToolset(bindings, catalogs, router.authorizationService(), profiles);
new WpMcpServer(baseConfig.setResource('https://api.example.com/mcp'), toolsetFor([Mcp.DEFAULT]));
new WpMcpServer(adminConfig.setResource('https://api.example.com/mcp/admin'), toolsetFor(['admin']));
new WpMcpServer(bothConfig.setResource('https://api.example.com/mcp/both'), toolsetFor([Mcp.DEFAULT, 'admin']));
```

Bind each instance with `McpBindOptions.endpointPath` equal to its resource path: `/mcp`,
`/mcp/admin`, or `/mcp/both`.
A combined selection is the union, with shared tools listed once in stable name order. Further groups
such as `course-authoring` work identically. No caller-controlled profile route or hint exists.
The toolset snapshots its groups at construction; they are fixed for its lifetime.

With `mcpOAuth(...)`, publish each instance's `protectedResourceMetadata()` at its configuration's `resourceMetadataUrl`,
e.g. `/.well-known/oauth-protected-resource/mcp/admin`. Token authorities must verify the fixed exact
resource, trusted issuer, expiry, scopes, and fresh account state. A `/mcp` token is rejected on
`/mcp/admin`. Never derive audiences from Host headers. OAuth consent, grants, and connector setup
remain application-owned; framework tests do not establish Claude.ai's simultaneous credential behavior.

All supplied contracts/catalogs are validated before profile projection, including excluded entries.
Discovery, schema lookup, and execution share the same profile-and-authorization view. Membership
is catalog metadata, never a nonstandard MCP Tool field. Catalog entries now require `profiles`;
artifacts from before this change are rejected with a cure to rebuild the contract library's
`openapi-generate` target. Regenerate catalogs when upgrading; there is no schema reflection fallback.
# Product icons

Configure optional standard MCP implementation icons through the fluent config:

```ts
import { McpIcon, WpMcpServerConfig } from '@webpieces/mcp-server';

const config = new WpMcpServerConfig()
    .setName('my-product')
    .setTitle('My Product')
    .setDescription('Search and manage My Product accounts from any MCP client.')
    .setWebsiteUrl('https://www.example.com/my-product')
    .setVersion('1.0.0')
    .setResource('https://api.example.com/mcp')
    .setIcons([
        new McpIcon(
            'https://api.example.com/branding/product-v1-128.png',
            'image/png',
            ['128x128'],
            'light',
        ),
    ]);
// Supply the required setAuth([...]) as usual.
```

`setIcons` accepts standard SDK `Icon` descriptors (`src`, optional `mimeType`, `sizes`,
and `theme`) as well as `McpIcon` instances. Multiple descriptors support resolutions and
light/dark backgrounds. Sizes use positive `widthxheight` values or `any`. The configuration
copies and freezes descriptors, including size arrays; binding captures that snapshot, so later
caller mutation or configuration setters cannot change a running bridge's icons. Omitting icons
leaves the metadata absent; an explicitly empty array advertises no icons.

Host the example PNG at a publicly readable HTTPS URL on the MCP resource's own origin.
It must require no cookie, bearer header or other credentials, and must not redirect to another
origin or scheme. Hosting and image contents are application-owned: this package adds no static
asset route and never fetches icons on startup or during requests. HTTPS URLs containing user
credentials, other URI schemes and malformed descriptors are rejected. Resource-origin validation
runs at bind time, so setter order does not matter. Clients must still enforce safe redirects,
image parsing and resource limits when fetching/rendering untrusted image bytes.

Alternatively embed a non-empty base64 image data URI, for example
`new McpIcon('data:image/png;base64,...', 'image/png')` with actual base64 image bytes in place
of `...`. PNG is the broadly compatible choice. SVG support is optional for clients and requires
additional sanitization; valid metadata does not guarantee safe image contents.

The SDK renders icons in legacy `initialize.result.serverInfo.icons` and current
`result._meta['io.modelcontextprotocol/serverInfo'].icons` (2026-07-28). Advertising icons
does not guarantee every MCP client renders them or invalidate a provider's branding cache.
See the [MCP icon specification and security guidance](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2026-07-28/basic/index.mdx#icons).


## MCP HTTP lifecycle diagnostics

`WpMcpServer.bind` emits two `info` records from logger `McpHttpLifecycle`:
`MCP HTTP begin` at ingress and exactly one `MCP HTTP end` when the response finishes or its
connection/request closes. A begin record is observable while a subscription remains open.
This observes the official SDK response; it neither reads/wraps its body nor changes when it closes.
Ingress here is after Express JSON parsing, or when its body-error path reports failure. The
measured duration includes authentication, SDK handling and stream waiting from that point; it
excludes earlier upload/body parsing, platform scheduling and network time. An aborted upload can
therefore be recorded retrospectively as the body parser reports the failure.

With the default platform keys (`HeaderRegistry.configure(companyKeys, true)`), both structured
logging backends emit the browser-safe `McpHttpLogInfo` value under `jsonPayload.mcp`:

- `phase`, configured `endpoint`, `httpMethod`, observed `rpcMethod`, bounded `rpcId`, and a registered
  `toolName` only for `tools/call`;
- `requestedProtocol` when a header, legacy initialize parameter or modern envelope contains a date
  revision. This is a caller observation, not proof of the SDK's negotiated/accepted revision;
- `untrustedUserAgentFamily`: `claude-user`, `openai-mcp`, `openai-mcp-codex`, `codex-mcp-client`,
  `node`, `browser`, `other` or `missing`. These are header classifications, NOT authenticated provider
  identities. In particular `openai-mcp` does not establish ChatGPT as the product;
- end only: `status` when HTTP headers were sent, monotonic `durationMs`, `outcome`, and
  `boundaryRejected` (an ingress/body/auth error was handed to the existing translator before headers).

`outcome` is `response_finished`, `request_aborted`, `connection_closed`, or `server_shutdown`.
The last means server shutdown was requested before the observed finish/close; it does not assert
that a remote peer received the final frame. A process killed without a JavaScript close event can
leave only a begin record. Query the platform request log to establish its final lifetime.
These info records report no error message/stack: the existing `LogApiCall`/tool boundary remains
its sole error owner. No new periodic timer or heartbeat record is created.

Only known protocol method identifiers are copied; unknown methods become `unclassified`, and
arrays become `batch` without logging elements. String JSON-RPC IDs must be 1–64 ASCII letters,
digits, `_` or `-`; unsafe/oversized IDs are omitted. Arbitrary user-agent strings, full URLs,
query parameters, headers, credentials, resource URIs, tool arguments and result bodies are never
copied. The request path on these MCP request scopes is the configured endpoint without a query.
The private rendering `McpCorrelation` object remains unlogged.

Cloud Logging examples (add the appropriate project/service/time window):

```text
jsonPayload.mcp.phase="begin"
jsonPayload.mcp.rpcMethod="subscriptions/listen"
```

```text
jsonPayload.mcp.phase="end"
jsonPayload.mcp.durationMs>=1500000
```

```text
jsonPayload.mcp.untrustedUserAgentFamily="claude-user"
jsonPayload.mcp.rpcMethod="tools/call"
```

Join begin/end records using the existing `jsonPayload.requestId`; use that same ID for ordinary
API execution records under `jsonPayload.api`. `mcp.durationMs` measures HTTP lifetime, NOT model
latency, tool execution duration or time to first result. A persistent `subscriptions/listen` is a
notification channel; a `tools/call` can also stream progress but should finish with its terminal
result. Compare user-agent families using ALL requests and their method/protocol distribution,
including failures, rather than treating a newest-first slow-request sample as an incidence rate.
No provider behavior or subscription policy is changed by enabling these diagnostics.
