# Responsibilities — http-server

Server runtime that assembles the HTTP layer: bootstraps the Inversify DI container, builds routes/filter chains from `WebAppMeta`, serves them over Express, ships built-in filters (Context, LogApi, Recording), the in-process test client, and the test-case recorder.

## In Scope

- Server bootstrap and lifecycle (`WebpiecesServer`, `WebpiecesFactory`, `WebpiecesServerImpl`)
- Express integration and request dispatch (`WebpiecesMiddleware`, `WebpiecesRouteCreator`, CORS), including symmetric path/query/body binding for GET, JSON POST, and form POST plus complete `HttpResponseDto` status/header/body emission
- Obtaining request body bytes (`RequestBodyReader`: `StreamBodyReader` default, opt-in `PreConsumedBodyReader` for hosts such as Cloud Functions gen2 that consume the stream first and keep `req.rawBody`), chosen via `WebpiecesExpressRouter.setBodyReader`
- Capping the inbound request body (default 10 MiB, `MAX_BODY_BYTES`), chosen per router via `WebpiecesExpressRouter.setMaxBodyBytes`
- DI container/module wiring (`WebpiecesModule`) binding framework singletons
- Built-in concrete filters: `ContextFilter`, `LogApiFilter`, `RecordingFilter` (service-to-service `oidcSameProject()`/`oidcSvcs(...)`/`sharedSecret(...)` enforcement on Cloud Tasks / cross-service delivery is http-routing's `AuthFilter`)
- In-process (HTTP-less) client factory for tests (`InProcessApiClientFactory`)
- Writing the error response: `ExpressWrapper.handleError` narrows the thrown value once and makes ONE unconditional call to `ApiRegistry.getErrorTranslator(route.apiClass, route.methodName).toWire(error)` for the matched route (the `CallScope` ladder: method -> API -> ALL -> webpieces default; no route reaches ALL alone). The classification itself belongs to core-util's `WebpiecesDefaultErrorTranslator` (below every rung; an app translator REPLACES it and declines by delegating to it). Only `ApiEndUserError.message` is directly caller-facing; `ApiBadRequestError.callerMessage` is the explicit safe validation field. Every other message is generic and the operator diagnostic stays in logs.
- Acking a bug on a `@PubSub` contract (issues #1566, #1573): its callers (Cloud Tasks, Cloud Scheduler, a push subscription) retry ANY non-2xx. On a `@PubSub` route `handleError` asks core-util's `QueueCallerAnswer`, which reads the client's `QueueRetryClassifier` ladder (`ApiRegistry.shouldQueueRetry`), and answers 200 when the verdict is "do not retry", keeping the body. The webpieces default retries transient failures (502 incl. retries-exhausted, 503, 504, gRPC 14/4) — keeping their real status so the caller's GCP retry configuration decides — and acks bugs (500, 566, 501, any 4xx). The failure is still logged/reported exactly as before (`[API-server-resp-FAIL]`); only the status changes. Keyed on the API kind, never request headers; `@Rpc` routes are untouched.
- Republishing an end-user answer at the status THIS CALLER expects, from `WebpiecesCoreHeaders.SURFACE` (`SurfaceEndUserStatus`): 266 for `gui`, `llm` and an unidentified caller; `edgeHttpStatus` (400 when absent) for `public-api`. Per REQUEST, not per router — `setEndUserStatus` is gone.
- Test-case recorder implementation and spec generation (`TestCaseRecorderImpl`, `SpecGenerator`, `recordable`)

## Out of Scope

- Route/filter registration data structures and matching → `http-routing`
- The `Filter` / `Service` / `FilterChain` abstraction → `core-util`; the inbound chain's `WpResponse`, `FilterMatcher` and `FilterDefinition` → `http-routing`
- API decorators, error types, recorder contract → `http-api`
- Client-side (browser) HTTP request generation → `http-client`

## Notes (optional)

Top of the HTTP dependency stack (depends on `http-routing`, transitively on `core-util`). This is where abstract routing/filter metadata becomes a running Express server with a live DI container. Concrete server filters live here; the `Filter` abstraction they extend lives in `core-util`, shared with the client's outbound chain.
