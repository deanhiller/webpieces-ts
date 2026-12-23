# Portable IPC bridge

`@webpieces/ipc-bridge` exports both `IpcClientFactory` and `IpcServerFactory` for browser, React Native and Node. Install one package on each side of a trusted JSON transport connection. Either side can create client proxies and register server implementations.

```typescript
import { IpcClientFactory, IpcServerFactory } from '@webpieces/ipc-bridge';
```

Declare a shared abstract API with class-level `@WpInternal(apiId)` and one method-level `@WpIpcEndpoint(methodId)` per operation. The IDs are stable wire identities and survive minification. Methods accept exactly one non-null DTO and return a Promise. Add `{ kind: 'notification' }` when the operation is a notification; notifications still acknowledge failures rather than silently swallowing them. IPC intentionally passes parsed JSON shapes through without consumer-authored runtime schemas or DTO reconstruction.

```typescript
import { MaskLog, WpInternal, WpIpcEndpoint } from '@webpieces/core-util/ipc';

@WpInternal('playback.v1')
abstract class PlaybackApi {
    @MaskLog({ token: 'full' })
    @WpIpcEndpoint('play.v1')
    abstract play(request: PlayRequest): Promise<void>;
}
const clients = new IpcClientFactory(connection, logging, ClientRole.END_USER_CLIENT);
const playback = clients.createClient(PlaybackApi);
await playback.play(new PlayRequest('track-id'));
```

The third `IpcClientFactory` argument is the `ClientRole` (from `@webpieces/core-util/ipc`), required with no default: `END_USER_CLIENT` when this side acts for a person (a WebView or app shell), so an `unauthorized` reply decodes as `ApiUnauthorizedError` ("log in again"); `SERVER` when the credential this side presents is its own, so the same reply is its own bug (`ApiImplementationBugError`). See `docs/portable-ipc-and-errors.md`.

The DTO, IDs and metadata live in the shared API package. The names of the abstract class and controller are never sent on the wire. Proxy inspection, symbols and `then` do not send requests. Added JSON fields are naturally ignored by typed consumers; missing fields may fail in application logic.

Construct `IpcConnection` with an `IpcTransport` adapter and `IpcConnectionOptions`: a positive timeout, a connection-wide unique ID generator, a scheduler returning timer cancellation functions, and an error owner. The adapter sends strings and subscribes once to incoming strings, transport errors and close events. Its send Promise must reject on send failure; parse/message-error callbacks go to the failure subscriber. A vendor bus adapter must not expose vendor Node declarations through its public contract. Do not install a second vendor handler for every API.

`IpcLogging.context(call)` is required and supplies an active per-call `ApiCallContext` carrying the transaction/call/parent IDs in the host logger. Both factories invoke framework `LogApiCallImpl`; receiver logging happens before encoding failures and sender completion logging happens after decoding. `ApiEndUserError` is rethrown but remains a successful monitoring outcome. Configure the normal framework logging backend at bootstrap. Masking affects logs, never wire DTOs.

Use `clients.withContext(inboundContext)` when making nested calls; this copies the transaction and makes the inbound call the parent. No ambient mutable state is held across awaits. `createScoped` on the server supports constructing a controller with a scoped client factory.

Timeout rejects with the existing `ApiCallTimeoutError`; its `context.operation` is `WRITE` (IPC contracts declare no operation), so its `userMessage` tells the user to check before repeating the call. Send/close/disposal rejects with local `IpcTransportError`, preserving the original failure as standard `cause`. This extends `Error`, not semantic `ApiError`, and is never a remote wire category. A receiver throwing `ApiUnavailableError` still arrives as that canonical semantic error, so callers can distinguish a failed local bridge from an unavailable remote implementation. A timeout does not cancel remote side effects, and the framework never replays requests. `dispose()` rejects pending requests and closes the adapter. Late replies are reported and ignored. Malformed envelopes and correlation mismatches fail the connection, including its pending calls. Observe all OS-callback send Promises or route rejections to the application's explicit error owner.

Host responsibilities: validate WebView origins/navigation/session identity and expose only authorized APIs. Suspension/resume, coalescing native state, durable usage journals and installed shell protocol minimums are application policies. Generic IPC cannot make suspended website JavaScript execute. Android/iOS lifecycle and locked-screen tests remain downstream integration work.

The required compatibility build checks published declarations without Node/DOM ambient types, scans transitive runtime dependencies, bundles Android/iOS with Metro and compiles Hermes bytecode. Hermes/device execution is a separate verification claim and must only be made when actually run.

## Receiver registration

`IpcServerFactory` registers explicit shared contracts and already-constructed implementations. It does not create a bus or import an HTTP server, DI container, React Native runtime or Node request context.

```typescript
const server = new IpcServerFactory(logging);
server.create(PlaybackApi, new NativePlaybackController(player));
server.create(NavigationApi, new NavigationController(router));
connection.setHandler(server.handle); // exactly once, before sending any calls
```

One connection has one dispatcher containing multiple APIs. Duplicate registrations fail. Unknown API/method IDs return canonical `ApiEndpointNotFoundError`, distinct from a missing domain entity. Successful void is encoded explicitly as null. Receiver exceptions are logged then encoded with the same `ApiErrorCodec` used by the sender to reconstruct canonical errors.

`createScoped(Api, scope)` accepts an `IpcControllerScope<T>` whose `create(context)` supplies the implementation for that invocation. Inject a `clients.withContext(context)` proxy into this controller when it calls back or invokes another API. Concurrent calls have separate context objects and do not overwrite a global async context.

A host may register receivers and create client proxies on both ends of the same connection. `IpcConnection` owns transport parse/send failures and disposal; see the connection and logging contracts above for the transport and logging contracts, error ownership, security responsibilities and downstream native lifecycle tests.

## Build-time guard rules (`@webpieces/code-rules`)

Four code rules keep an application's bridge honest at the build gate (issue #1389). They ship in
`@webpieces/code-rules` (delivered by `@webpieces/webpieces-tooling`) and are configured in the code-rules
owner file (`.webpieces-config/rules/code-rules.json` or wherever `rulePacks` points). Every path, module
and refusal list is required config — no rule supplies a value of its own.

| Rule | Scope | Checks |
| --- | --- | --- |
| `ipc-boundary` | per file (`NEW_AND_MODIFIED_FILES` / `MODIFIED_PROJECTS` / `RUN_EVERY_TIME`) | `@webpieces/ipc-bridge` and its factories only in `compositionFiles`; raw `IpcConnection`/`IpcRequest`/… and WebView delivery only in `transportFiles` (and `bootstrapFiles` for discovery); retired modules/identifiers, handwritten wire-client class names and `.spec-support` imports refused everywhere |
| `ipc-contract-shape` | per file, `contractPaths` only | `@WpInternal` on every directional API, `@WpIpcEndpoint` + `@MaskLog` on every method, one required named DTO, a `Promise` return, unique ids, no host/endpoint imports, the contract project's `requiredProjectTags` |
| `ipc-pairing` | the IPC project set (`MODIFIED_PROJECTS` / `RUN_EVERY_TIME`) | a generated `createClient(Api)` at every sender, exactly one `create`/`createScoped(Api, …)` at the receiver whose controller extends the same API, no handwritten dispatch map, and the optional wire table agrees with the decorators |
| `ipc-protocol-fingerprint` | the IPC project set | the committed `{ protocol, fingerprint }` manifest matches the contract (ids, kinds, wire rows, resolved DTO shapes, normalized decorator/mask/validator source), and a wire change raises the version constant relative to the branch base. Re-record with `pnpm wp-ipc-record-protocol` |

None of them builds a TypeScript program over the repository. The two per-file rules parse one file at a
time; the only type-checked program (`ipc-pairing`, `ipc-protocol-fingerprint`) is rooted at the
`contractPaths` files alone, so memory follows the contract library, not the repo. The field-by-field
reference is the doc comment on each config class in
`packages/tooling/code-rules/src/configs/ipc-configs.ts`.
