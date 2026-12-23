# Responsibilities — http-client-browser

The browser-side HTTP client: generates type-safe clients from the SAME API contract the server implements. Deliberately DI-free, because it may be bundled by React just as easily as by Angular, so it ships no `inversify` and no node-only `core-context`.

## In Scope

- `ClientHttpBrowserFactory` — a plain class the app provides through whatever DI it already has (Angular `useFactory`, a React context, a module-level `const`)
- Selecting each factory's `HttpClientRuntime` (#1445, #1463): standalone browsers retain platform fetch/timers; React Native requires `reactNative(fetch, deadlines)`; a generic RN WebView marker requires `mobileWebView(fetch, deadlines, host)` with explicit versioned shell/native capabilities, validated before client construction
- `ClientConfig` — per-client state: the svcName, the `ClientRole`, the per-call `CallMode` (a BACKGROUND client hides progress and stamps `err.callMode` on every failure, #1293), and the `ServiceWorkerRouting` (#1293)
- Bypassing Angular's service worker on every RPC (`ngsw-bypass=true` query parameter) and re-typing ngsw's synthetic 504 (`ServiceWorkerSyntheticResponse`) as `ApiConnectionError`, so a dropped connection is never shown as a gateway timeout
- Applying the SAME received-status rule as `http-client-node` — one `WebpiecesDefaultErrorTranslator`, no browser-specific branch. A browser that received a 404 called a path that does not exist, which is the CLIENT's bug (`ApiImplementationBugError`), not an answer to show a user; a 5xx is the server's (`ApiDownstreamBugError`). The one genuinely user-facing outcome has its own channel and always did: 266 / `ApiEndUserError`
- `MutableContextStore` — the browser `ContextReader`. Browsers have no ambient request scope, so the app sets context values (login token, tenant) as they become known and every outbound call transfers them as headers
- Exposing the core client's typed GET/POST/PUT/PATCH/DELETE, explicit path/query, JSON/form, and full-response behavior without a Node-only dependency; manual redirects remain subject to native browser CORS/opaque-response rules

## Out of Scope

- The decorator-reading engine, the Proxy trap, and the status→type mapping itself → `http-client-core`
- Reading a server RequestContext → `core-context` (node-only; a browser has no AsyncLocalStorage)
- Minting OIDC tokens or holding `Secrets` → a browser cannot hold service credentials. A contract with an `oidcSameProject()` / `oidcSvcs(...)` endpoint fails fast in `ProxyClient.init`
- Server-side routing, filters, recording → `http-routing` / `http-server`

## Notes

Tagged `framework:browser` + `framework:react-native`, so the `library-types-match-client` rule structurally forbids it from depending on any `framework:node` package — that lattice check, not a source grep, is what guarantees no node import reaches the bundle. The server twin is `http-client-node`; both sit on `http-client-core`.

Deliberately NOT tagged `framework:node` (#1245): its context lives in one app-managed `MutableContextStore` with no AsyncLocalStorage, so on a node server two concurrent requests would share it. A node project uses `http-client-node`, and the lattice therefore refuses a `node`/`express` project depending on this package.
