# Portable API errors and IPC

Use the same semantic exception constructors in browser, Node and React Native code:

```typescript
import { ApiEndUserError, ApiNotFoundError } from '@webpieces/core-util/errors';
throw new ApiEndUserError('Passwords do not match', 'password-mismatch');
```

An error is a business/API outcome; a transport adapter decides how to represent it. HTTP keeps status **266** for `ApiEndUserError`: the HTTP request and health monitoring succeed, but the generated client decodes and throws `ApiEndUserError` so a GUI can catch it and show its safe message. The shared browser/Node response path now explicitly translates 266 before ordinary Fetch `ok` handling. Generated-client regression tests cover that path and custom translator precedence. IPC carries the semantic kind in a JSON reply and throws the same canonical constructor on the client. Neither transport returns an error payload as successful API data.

## Taxonomy and HTTP adapter defaults

`ApiError` is an abstract category and has no status mapping. An API boundary normalizes every
unclassified throw to the concrete `ApiImplementationBugError`; that type maps to 500. The remaining
defaults are `ApiEndUserError` 266, `ApiBadRequestError` 400, `ApiUnauthorizedError` 401,
`ApiForbiddenError` 403, `ApiNotFoundError`/`ApiEndpointNotFoundError` 404,
`ApiRequestTimeoutError` 408, `ApiConflictError` 409, `ApiPreconditionFailedError` 412,
`ApiUnsupportedMediaTypeError` 415, `ApiUnprocessableError` 422, `ApiRateLimitedError` 429,
`ApiNotImplementedError` 501, `ApiBadGatewayError`/`ApiRetriesExhaustedError` 502,
`ApiUnavailableError`/`ApiDependencyBackoffError` 503, `ApiDependencyTimeoutError` 504, and
`ApiDownstreamBugError` **566** (and the deprecated `ApiDependencyError`, also 566). The backoff form
also emits `Retry-After`. A caller-local
`ApiConnectionError` publishes at the server boundary as `bad-gateway` (502).

**The status says whose fault it is** (issue #1565): 500 = this server has a bug; 566 = a
downstream server has a bug (webpieces-owned like 266; RFC 9110 has a foreign client treat an
unrecognised 5xx as 500, "do not retry"); 502/503/504 = transient. Proxies such as Cloudflare
replace a 502 or 504 body with their own HTML, so every status a proxy may rewrite is in the
transient family: a bodiless 502 decodes as `ApiBadGatewayError` and a bodiless 504 as
`ApiDependencyTimeoutError`, while a bodiless 566 still decodes as `ApiDownstreamBugError`. Until
issue #1565 a dependency bug published 502 and arrived behind Cloudflare as a transient
`ApiBadGatewayError`, never reported.

### Which error, when (issue #1573) — HTTP and IPC alike

| Situation | Error |
|---|---|
| This process has a bug: an invariant broke, an impossible state, any non-Api error | your app's own custom error class (preferred), or `ApiImplementationBugError` → **500** |
| The server I called answered 500 / 566 (any 5xx but 502/503/504) | `ApiDownstreamBugError` — made by the RECEIVER, never hand-thrown → **566** |
| The server I called is busy / down / slow / unreachable, or a gateway failed | a transient type: `ApiUnavailableError`, `ApiDependencyBackoffError`, `ApiDependencyTimeoutError`, `ApiBadGatewayError`, `ApiConnectionError` |
| "Retry this task later" inside a `@PubSub` handler | a transient type, never a bug type |

It is deliberately **asymmetric**: our `ApiImplementationBugError` goes out as 500 (it counts
against OUR SLA) and arrives on the other end as `ApiDownstreamBugError` (the receiver records a
DOWNSTREAM SLA hit). The `ApiXxxError` types are the wire vocabulary. **Do not catch a framework
error and rewrap it to change its type** — that loses the transient-vs-bug distinction, and a
`@PubSub` queue then acks (drops) what it should have retried. If you must wrap, chain the original
as `cause`.

- `ApiImplementationError` is a **deprecated alias** of `ApiImplementationBugError` — the same class,
  so `instanceof` matches either name. Write the new name.
- `ApiDependencyError` is **deprecated** but its behaviour is unchanged: it still publishes
  `dependency`/566, a received `dependency` body still decodes back to it, and the transient types
  still extend it. `ApiDownstreamBugError` is NOT a subclass of it. Throw the specific type instead.
- An unrecognised gRPC code in `GrpcErrorMapper` is `ApiImplementationBugError`: the bug is that
  THIS server does not understand the code.
- An older webpieces receiver does not know the `downstream-bug` kind and decodes it as an internal
  error; over HTTP it still sees 566 (and over IPC derives 500), so its "500 and above" rule still
  says "the other side has a bug".

**Over IPC** (`IpcConnection`, `WebpiecesDefaultIpcErrorTranslator`, the phone shell ↔ WebView link),
each side runs the same `ReceivedApiErrorRule` on what it receives, deriving the status from the
payload's `kind` through the same table:

| What happened | The throwing side publishes | The other side receives |
|---|---|---|
| a bug on the OTHER side | `implementation` (500) | `ApiDownstreamBugError` — never "this side has a bug" |
| a bug on THIS side: we sent a bad request (the peer answered a 4xx kind) | the peer's 4xx kind | `ApiImplementationBugError` (our bug) |
| a downstream bug the peer itself received | `downstream-bug` (566) | `ApiDownstreamBugError`, passed through unchanged |
| the link itself failed (send failed, transport closed) | nothing | the local `IpcTransportError` (neither bug type) |
| the peer could not reach ITS dependency | `bad-gateway` (502) | `ApiBadGatewayError` (transient) |

`ApiEndUserError(message, errorCode?, edgeHttpStatus?, cause?)` also carries an optional
`edgeHttpStatus` (`EdgeHttpStatus`: 400, 404, 409 or 422). `ApiErrorCodec` keeps it across every
remote hop like `errorCode`; a peer that does not send it decodes as `undefined`. Whether it is USED is a
property of the CALLER, not of the router: `AuthFilter` stamps `WebpiecesCoreHeaders.SURFACE` from
the auth mode that matched, and a `public-api` caller (`apiKey(...)`) is answered
`edgeHttpStatus`, or 400 when it is absent. `gui`, `llm` and a caller whose auth established no
surface are all answered 266, because each is a webpieces client that decodes the body itself. `edgeHttpStatus` was inserted before `cause` (issue #948), so a call that passed `cause`
third must now pass it fourth.

Any other status uses the catch-all `ApiCodedError(message, statusCode, errorCode?, cause?)`. Its
`statusCode` is typed `ApiStatusCode` (every integer 100-599), so an out-of-range or fractional code
does not compile; narrow a dynamic number with `ApiCodedError.isStatusCode`. A code a named class
already owns is accepted. `ApiErrorCodec` carries `statusCode` and `errorCode` across every remote
hop (the message stays generic), and the HTTP client rebuilds an `ApiCodedError` for any 100-599
status it has no named class for. Below 500 it is classified as a caller error (except 408 and 429,
which mirror `ApiRequestTimeoutError` and `ApiRateLimitedError`); 500 and above is a server fault.

There are no HTTP-prefixed aliases. Applications that need a custom exception TYPE for a status
register an `ErrorTranslator` on `ApiRegistry` and THROW it from `fromWire`.

The translator sits on the same `CallScope` ladder as `ClientRegistry`'s strategy and timeout,
resolved method -> API -> ALL -> `WebpiecesDefaultErrorTranslator`, and the scope is required:
`ApiRegistry.setErrorTranslator(t, CallScope.all())` for the app, `setErrorTranslator(t, CallScope.api(VendorApi))` for a
contract whose errors travel in a vendor's OWN format, `setErrorTranslator(t, CallScope.method(VendorApi, 'method'))`
for one method. The client resolves it for the called route's contract class and method, the server's
`ExpressWrapper` for the matched route (a failure with no route reaches ALL alone), and streaming
error controls for the streaming route. A translator still declines by delegating to
`WebpiecesDefaultErrorTranslator`, not to the next rung. HTTP only: `IpcRegistry` keeps its single
`IpcErrorTranslator`.

The webpieces default preserves retry-relevant dependency semantics: received 408/504 becomes
`ApiDependencyTimeoutError`, 429 becomes `ApiDependencyBackoffError`, 502 becomes
`ApiBadGatewayError`, and 503 becomes `ApiUnavailableError` (or backoff when `Retry-After` is
present). Typed Webpieces dependency errors and `ApiDownstreamBugError` pass through unchanged.
Other received 4xx is `ApiImplementationBugError` (my bug), other 5xx (500, 501, 566 ...) is
`ApiDownstreamBugError` (their bug), and 266
keeps its `ApiEndUserError` verbatim. The rule is shared by node, browser, and IPC.

### One verdict per error: `ErrorClassifier` and `CallOutcome`

`ApiRegistry.classify(error, methodInfo)` answers ONE question for every reader — `RetryStrategy`
(retry only transient), `ClientRegistry`'s per-attempt log line, `LogApiCall` (OTHER vs FAIL) and the
MCP renderer's model-visible `retry` advice — with a `CallOutcome`:

| outcome | means | examples (webpieces default) |
|---|---|---|
| `EXPECTED` | it threw, but things are WORKING | a 266; a 4xx the SERVER raised; an external client's "404 = miss" (registered) |
| `TRANSIENT_FAILURE` | broken now, may work if repeated | unavailable, connection, timeouts, 429 / backoff, bad-gateway |
| `FAILURE` | broken, repeating will not help | a 4xx a CLIENT received (our bug), implementation, 501, a downstream bug, retries exhausted |

Classifiers sit on the same `CallScope` ladder, keyed by the contract CLASS (never its name), and
the scope is required: `ApiRegistry.setErrorClassifier(c, CallScope.method(VendorApi, 'method'))` for one method,
`setErrorClassifier(c, CallScope.api(VendorApi))` for one contract (an SDK-wrapping api-client keys by its abstract
`XxxApi`), `setErrorClassifier(c, CallScope.all())` once per app (reads `side`), then
`WebpiecesDefaultErrorClassifier`. A classifier returns `undefined` to defer to the next rung. The
class reaches the classifier as `ApiMethodInfo.contract` (and `CallContext.contract` inside a
strategy). That class is REQUIRED and never `undefined` (#1350): an IPC call — and its timeout —
carries its `@WpInternal` contract class, and an MCP protocol step with no user contract carries the
framework-owned `McpProtocol` class, so each reaches its own per-contract classifier, or ALL when
nothing is registered for that class. The classifier judges the ERROR; whether repeating is safe for the ENDPOINT is
`CallContext.operation`'s question (`READ` / `WRITE_IDEMPOTENT` / `WRITE`) — a transient error on a
`WRITE` may already have happened, so `RetryStrategy` never retries one.

`ApiRetriesExhaustedError` (kind `retries-exhausted`, still a subclass of the deprecated `ApiDependencyError`) is what a
`RetryStrategy` throws when it actually retried and ran out; `cause` is the last attempt's error. It is
classified `FAILURE` — never transient — and published as **502** (Bad Gateway: "the thing behind me
failed"), not 503, which generic clients and load balancers retry. A webpieces peer decodes it back as
itself, so an upstream does not retry what a lower layer already retried: retries happen at ONE layer
(otherwise 4 × 4 × 4 attempts across three hops is 64 calls into a struggling dependency). A Cloud
Tasks handler returning it is still re-delivered by the queue, which is the outermost retry layer.

### Queue retry on `@PubSub` routes: `QueueRetryClassifier` (issue #1573)

A `@PubSub` endpoint's caller (Cloud Tasks, Cloud Scheduler, a push subscription) retries ANY
non-2xx. Whether a failure is retried is the CLIENT's policy, on a ladder of its own —
`ApiRegistry.setQueueRetryClassifier(c, CallScope.all() | api(XxxApi) | method(XxxApi, 'm'))`,
resolved method → API → ALL → `WebpiecesDefaultQueueRetryClassifier` by
`ApiRegistry.shouldQueueRetry(error, methodInfo)`. `true` keeps the real status (the queue's own
retry config applies); `false` answers 200 (ack), the failure still logged and reported as before.

It is separate from `ErrorClassifier` on purpose: `classify` also drives `RetryStrategy` and the
logging, so reading it at the queue edge meant a client could not change queue retry without also
changing RPC retry. ONLY the `@PubSub` edge reads `shouldQueueRetry`; `@Rpc`, `RetryStrategy`,
`ClientRegistry` and `LogApiCall` keep using `classify`.

The default retries what the webpieces built-in table calls transient (502, 503, 504, 429, 408,
connection), keeps `ApiRetriesExhaustedError`'s 502, treats a plain error carrying gRPC code 14
(UNAVAILABLE) or 4 (DEADLINE_EXCEEDED) as transient (Google SDK rejections; queue-only — the RPC
classifier is unchanged), and acks everything else (500, 566, 501, 4xx). It reads the TOP-LEVEL error
only and does not walk `cause`.

Specs cannot see the edge through an in-process `createApiClient`, so assert it with
`QueueCallerAnswer.wouldRetry(error, XxxApi, 'method')` — the same translator and the same
`QueueCallerAnswer.answer` that `ExpressWrapper` runs.

### Who is receiving: `ClientRole` (the 401 exception)

Every client declares WHO receives its responses, at setup, with no default (issue #1173):
`new ClientConfig(svcName, ClientRole.SERVER)` (node), `new ClientConfig(svcName,
ClientRole.END_USER_CLIENT)` (browser), `new IpcClientFactory(connection, logging, role)`. The role
reaches every translator as the second argument of `fromWire(response, role)`, so an app translator
passes it through when it declines. The node `Binder.createRpcClientAndBind` of a webpieces server
declares `SERVER`; the browser `Binder` takes the role from the app's DI-provided `ClientConfig`.

It decides exactly one thing, a received **401**, because a 401 means "the credential I presented was
rejected", and whose credential that was depends on the receiver:

| who received the 401 | decodes to | why |
|---|---|---|
| a server calling another server (`SERVER`) | `ApiImplementationBugError`, a 500 to its own caller | its own credential or configuration bug; relaying 401 would log the user out for a backend misconfiguration and stop paging the owning team |
| an end-user client (`END_USER_CLIENT`): browser bundle, Expo shell, remote MCP client | `ApiUnauthorizedError` (only when the body is the webpieces `unauthorized` payload) | the credential it sent IS the user's session, so this means "log in again", not a bug |

A server that rejects the INCOMING user's token throws `ApiUnauthorizedError` itself: that is a 401
it originates, which the end-user client then decodes typed. Every other status reads the same in
both roles.

### Client too old: `ApiClientTooOldError` (HTTP 426)

`new ApiClientTooOldError(message, cause?)` is HTTP **426 Upgrade Required** with the fixed
`errorCode` `'client-too-old'` (issue #1172). It is thrown by a server gate that compares the build
the caller declared against the minimum it still supports. It carries no user-facing copy: the
receiving client owns its wording. Every receiver, on every hop (server-to-server and browser, HTTP
and IPC), decodes it back into `ApiClientTooOldError` instead of `ApiImplementationBugError`, and should
treat it as an upgrade (reload, install the new build), never as a bug. It is the server's half of
the upgrade story; `allowUpgradeInFlight` on an endpoint is the client's half (which calls an upgrade
may cut off). Why 426 and not 266: a 266 message is shown verbatim as a user instruction, which a
bundle built before the gate existed would do with the server's developer text. On the wire it is an
`ApiCodedError` (`kind: 'coded'`, `statusCode: 426`, `errorCode: 'client-too-old'`).

### End-user error subclasses: `EndUserErrorRegistry`

`errorCode` follows the grammar `<code>[:<detail>]` (`EndUserErrorCode.format/codeOf/detailOf`):
`<code>` names WHICH mistake it was, `<detail>` is data the client acts on, never prose. An app
subclasses `ApiEndUserError` so the receiving side can `instanceof` the mistake, and follows one
pattern: the constructor FIXES `CODE`, so a throw site cannot send a missing or misspelled code, and
the subclass is REGISTERED ONCE at startup in every process that may receive it (browser bundle, Expo
shell and every server, since a server relays a decoded error to its own caller):

```typescript
export class TermsNotAcceptedError extends ApiEndUserError {
    static readonly CODE = 'terms-not-accepted';
    constructor(message: string, detail?: string, cause?: Error) {
        super(message, EndUserErrorCode.format(TermsNotAcceptedError.CODE, detail), undefined, cause);
    }
}

EndUserErrorRegistry.register(TermsNotAcceptedError.CODE,
    (message: string, detail: string | undefined) => new TermsNotAcceptedError(message, detail));
```

`ApiErrorCodec` consults the registry for every decoded `end-user` payload, so one registration
covers HTTP, IPC and JSONL streams, and `fromWire(toWire(new X(...)))` is an `X` on both ends of every
hop. Matching is on `<code>`. An unknown code decodes to the base `ApiEndUserError` with `errorCode`
intact, so an old client receiving a new code still shows the message. Registering a code twice, or a
code containing `:`, throws.

webpieces ships, and PRE-REGISTERS, three generic subclasses: `ApiEndUserNotFoundError`
(`user-not-found`, edge 404), `ApiEndUserForbiddenError` (`user-forbidden`) and
`ApiEndUserBadRequestError` (`user-bad-request`, edge 400). They decode typed with no setup.
App-specific subclasses (terms, domain refusals) stay in the app.

`ApiEndpointNotFoundError` remains distinct from domain `ApiNotFoundError`.
`ApiCallTimeoutError(timeoutMs, CallContext)` is a subtype of `ApiDependencyTimeoutError` while
retaining its local deadline and call context. Its `userMessage` is end-user text chosen by
`context.operation` (IPC reports the conservative `WRITE`, since IPC contracts declare no operation);
`message` stays the developer text. `ApiConnectionError` remains available for actual
offline classification; IPC disconnection uses the local `IpcTransportError`.

`ApiErrorCodec` uses a fixed allowlist of semantic kinds, not a remote JavaScript class name. End-user messages and explicitly safe `callerMessage` validation text are bounded; implementation messages become generic. Semantic causes cross the boundary up to three levels deep using the same safe field policy; cycles are bounded. Stack traces and arbitrary error object properties never cross the boundary. A locally constructed `ApiImplementationBugError` has `serverError === false`; a remote decoder sets it to `true`. Browser and native global reporters can therefore distinguish server failures from local website/mobile code failures without trusting a wire flag.

```typescript
if (error instanceof ApiImplementationBugError) {
    const category = error.serverError
        ? 'Server Error'
        : runtime === 'native' ? 'Mobile App Code Error' : 'Website Code Error';
    report(category, error);
}
```

### Where the app made the failing call: `err.callSite` (#1175)

An api failure is constructed when the response arrives, after the caller's stack has unwound, so its
own `stack` is framework frames only (zone.js, `ProxyClient`, the error translator) — no app line,
and an error reporter groups every rpc failure in the app into one issue. So every generated client
method — HTTP (browser and node, the shared `buildClientProxy`), IPC (`IpcClientFactory`) and Cloud
Tasks (`ClientCloudTasksFactory`) — captures an `ApiCallSite` synchronously on the caller's stack
before it sends anything (one `new Error()`, trimmed with `Error.captureStackTrace` to the caller
where the engine has it), and on failure parks it on the rejected error:

- it is the SAME instance, rethrown, so every `instanceof` keeps working;
- the field is `callSite: ApiCallSite` (an `Error`, with `apiName` / `methodName` / `label`), typed on
  `ApiError` and NON-ENUMERABLE, so JSON and structured logs never see it. `ApiCallSite.of(err)` reads
  it off any thrown value, including an app translator's own error type;
- an existing call site is never replaced (the innermost call wins), and a frozen error or a non-Error
  rejection is left untouched;
- it is deliberately NOT `cause`: reporters read `cause` as "caused by", which would claim the 500 was
  caused by the click handler.

For reporting, `ReportableApiFailure.toReportableError(err)` returns a never-thrown `RpcCallFailed`
(message `Api.method failed: <original>`, the call site's stack, `cause: err`) and a suggested
fingerprint `[err.name, 'Api.method']`, or `undefined` when no generated client touched the error.
webpieces has no reporter dependency; with Sentry, for example:

```typescript
const report = ReportableApiFailure.toReportableError(err);
if (report) Sentry.captureException(report.error, { fingerprint: [...report.fingerprint] });
else Sentry.captureException(err);
```

### OAuth refusals: `OAuthProtocolError` (#1176)

An app that hosts its own OAuth endpoints (an MCP server's `/oauth/token`, `/oauth/register`, a
bearer-protected resource) answers an OAuth CLIENT, which parses the RFC shape — never the ApiError
envelope. `new OAuthProtocolError(OAuthErrorCode.INVALID_GRANT, 'code expired')`:

- `error` is an `OAuthErrorCode` member — the RFC 6749 §5.2, RFC 6750 §3.1, RFC 6749 §4.1.2.1 and
  RFC 7591 §3.2.2 vocabulary — so a throw site cannot invent a code;
- the status is DERIVED from the code (400 for the request/grant/client-metadata codes, 401
  `invalid_token`, 403 `insufficient_scope` / `access_denied`, 500 `server_error`, 503
  `temporarily_unavailable`). Only `invalid_client` takes a status, 400 or 401 (default 401), and that
  is enforced by the constructor overloads, not a runtime check;
- `description` is the RFC `error_description` (sent; developer-facing), and `OAuthErrorExtras` carries
  `errorUri`, `wwwAuthenticate` (build the Bearer form with `OAuthBearerChallenge`) and a log-only
  `cause`.

`OAuthErrorResponse` is its one renderer: `{ error, error_description?, error_uri? }` at the derived
status, `Cache-Control: no-store`, and `WWW-Authenticate` when the error has one (or the minimal
`Bearer error="..."` for `invalid_token` / `insufficient_scope`). Every boundary uses it:
`WebpiecesDefaultErrorTranslator.toWire` (a webpieces `@Endpoint` that throws one), the MCP bearer
boundary, and `OAuthExpressErrorHandler` in `@webpieces/http-server` for an app's raw express OAuth
routes, which also logs it at INFO as an expected refusal. A server-side refusal below 500 is a
`CallOutcome.EXPECTED` for `WebpiecesDefaultErrorClassifier`, so `LogApiCall` records it as `resp-OTHER`, not
`resp-FAIL`.

The authorization endpoint answers with a REDIRECT, not a status (RFC 6749 §4.1.2.1):
`new OAuthAuthorizationErrorRedirect(redirectUri, OAuthErrorCode.ACCESS_DENIED, state, description).toUrl()`
— only ever to a `redirect_uri` validated against the client's registration.

## Factories and connection ownership

See the package READMEs for typed contract, client, receiver, logging and lifecycle examples:

- `packages/core/ipc-bridge/README.md`

The build-time guards for an application's bridge — `ipc-boundary`, `ipc-contract-shape`, `ipc-pairing` and `ipc-protocol-fingerprint` (#1389) — are documented in that README's "Build-time guard rules" section.

One `@webpieces/ipc-bridge` package exports both `IpcClientFactory` and `IpcServerFactory`, using one shared JSON connection. Install it on both sides; each side can call and receive APIs. The application supplies its WebView/bus adapter, scheduler, unique ID generator, and reporting owner. There is one incoming dispatcher per connection, hosting multiple registered APIs. No vendor Node types, DI framework or platform runtime is part of the public factories. The shared API class declares its stable wire identity with class-level `@WpInternal('api-id')`, and every method declares its stable wire identity with `@WpIpcEndpoint('method-id')`. Pass that annotated API class directly to `createClient(Api)` and `create(Api, Controller)`; consumers do not construct a separate contract or request/response schemas.

Every call is acknowledged, including void and notification methods. Client logging surrounds reply decoding; server logging surrounds dispatch and invocation before failure encoding. IPC payloads remain parsed JSON with compile-time DTO typing rather than runtime schema validation or DTO reconstruction. `ApiEndUserError` is rethrown while retaining success/OTHER monitoring semantics. Nested calls use explicit scoped context; concurrent calls do not share mutable async state. The application must observe OS-callback promises and handle failures at its chosen reporting boundary. No timeout triggers automatic retries or proves that the remote side effect did not happen.

## React Native support and verification

The supported core entrypoints are **`@webpieces/core-util/errors` and `@webpieces/core-util/ipc`**. The broad legacy root barrel is not certified as an RN entrypoint. The `@webpieces/ipc-bridge` root entrypoint supports both factories. Their project tags are backed by mandatory `react-native-compat` targets, with transitive inputs, required builds, public declaration checks without Node/DOM ambient types, runtime dependency scanning, Metro Android/iOS bundles, and Hermes bytecode compilation. Compiler-only Hermes tooling cannot execute the bundle; compilation is not a Hermes runtime or physical-device test.

The authoritative PR build checks every RN-tagged project's required target before affected CI, so adding the tag without a target fails. Consumer declaration fixtures also reject incomplete API metadata. Negative scanner fixtures cover Node built-ins, DOM globals, dynamic loading and a transitive package whose harmless declarations hide Node runtime code.

Release is the framework's existing main-branch npm pipeline. New package names require their first authenticated publication and trusted-publisher setup; subsequent releases use the existing GitHub Actions OIDC workflow. Consume matching versions of the core-util and ipc-bridge packages to preserve constructor identity. Framework publication does not update installed native shells. Dean performs downstream Android/iOS installation, locked-screen/resume, durable listening and lifecycle verification in the application; this change does not deploy the website or increment its shell protocol.
