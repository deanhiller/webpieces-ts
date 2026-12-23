import { PendingWireTrust, PendingTrustedValue, RequestContext } from '@webpieces/core-context';
import { ApiUnauthorizedError, ApiImplementationBugError, LogManager, WebpiecesCoreHeaders } from '@webpieces/core-util';
import { VERIFIED_MACHINE_CALLER, VerifiedMachineCaller } from './AuthorizationHook';
import { AuthenticatedCaller, AuthenticatedMachineIdentity, AUTHENTICATED_CALLER_KEY } from './AuthConfig';

const log = LogManager.getLogger('AuthenticatedCallerContext');

/** Shared trusted principal publication and inbound header reconciliation for HTTP and MCP. */
export class AuthenticatedCallerContext {
    private static readonly establishedScopes = new WeakSet<object>();
    private static readonly publishedScopes = new WeakSet<object>();
    private static readonly completedScopes = new WeakSet<object>();

    // webpieces-disable no-function-outside-class -- stateless contract validation or scope metadata reader used before DI registration
    static hasEstablishedIngress(): boolean {
        return this.establishedScopes.has(RequestContext.activeScopeIdentity());
    }

    // webpieces-disable no-function-outside-class -- authentication completion is scoped metadata, not a transferable context value
    static hasCompletedAuthentication(): boolean {
        return this.completedScopes.has(RequestContext.activeScopeIdentity());
    }

    publish(caller: AuthenticatedCaller): void {
        this.validateCanonicalIdentity(caller);
        for (const entry of caller.entries) {
            // ContextTuple.key is a TRUSTED key by type, so this is the one sanctioned write of a
            // proven identity: the app's hook derived it from a credential we just verified.
            RequestContext.putTrusted(entry.key, entry.value);
        }
        // A real TRUSTED ContextKey, not a raw string slot: the caller IS the framework's own proof,
        // so it is written with the same typed verb every other proven value goes through.
        RequestContext.putTrusted(AUTHENTICATED_CALLER_KEY, caller);
        if (caller.userId !== undefined) {
            RequestContext.putTrusted(WebpiecesCoreHeaders.USER_ID, caller.userId);
        }
        // A service / AI agent is a caller with roles and NO user id (#1420): the SAME USER_ROLES key
        // carries its roles, so ROLES authorizes it and the roles propagate on OIDC / shared-secret hops.
        // EVERY published caller gets it, `[]` included: a forwarded USER_ROLES is how a downstream hop
        // knows the service calling it is RELAYING an established caller, and so contributes no role.
        RequestContext.putTrusted(WebpiecesCoreHeaders.USER_ROLES, JSON.stringify(caller.roles));
        if (caller.machine) {
            RequestContext.putTrusted(VERIFIED_MACHINE_CALLER, new VerifiedMachineCaller(caller.machine.mechanism, caller.machine.identity));
        }
        AuthenticatedCallerContext.publishedScopes.add(RequestContext.activeScopeIdentity());
    }

    private validateCanonicalIdentity(caller: AuthenticatedCaller): void {
        if ((caller.userId !== undefined && (typeof caller.userId !== 'string' || !caller.userId.trim())) ||
            (caller.userId === undefined && !caller.machine)) {
            throw new ApiImplementationBugError('Verified caller must contain a nonempty user ID or verified machine identity.');
        }
        // Roles belong to a verified CALLER: a user, or a machine (a service / AI agent with no user id).
        // The first check above already guarantees one of the two is present.
        if (!Array.isArray(caller.roles) || !caller.roles.every((role: string) => typeof role === 'string' && role.trim().length > 0)) {
            throw new ApiImplementationBugError('Verified caller roles must be nonempty strings.');
        }
        for (const entry of caller.entries) {
            if ((entry.key.name === WebpiecesCoreHeaders.USER_ID.name && entry.value !== caller.userId) ||
                (entry.key.name === WebpiecesCoreHeaders.USER_ROLES.name && entry.value !== JSON.stringify(caller.roles))) {
                throw new ApiImplementationBugError('Canonical user ID/roles entries disagree with the verified caller.');
            }
        }
    }

    /**
     * The internal-hop twin of {@link publish}, for a caller-VERIFIED service credential (OIDC, shared
     * secret): stamp the current-hop machine proof and, when this service ORIGINATED the call, publish
     * it as a caller with the roles its account was granted (`OidcHook.originatingServiceRoles`) and no
     * user id — `[]` when it was granted none.
     *
     * A service RELAYING an established caller — a forwarded USER_ID or USER_ROLES is pending on this
     * hop, which every published caller upstream carries — contributes nothing of its own: its hop is
     * admitted by its machine identity, the forwarded caller is admitted by {@link reconcileWireTrust},
     * and a user (or a role-less service) behind it is still denied a ROLES endpoint. `rolesOf` is
     * therefore asked only for an originating service.
     */
    async publishVerifiedService(
        identity: AuthenticatedMachineIdentity,
        rolesOf: (identity: AuthenticatedMachineIdentity) => Promise<readonly string[]>,
    ): Promise<void> {
        const relaying = PendingWireTrust.holds(WebpiecesCoreHeaders.USER_ID) ||
            PendingWireTrust.holds(WebpiecesCoreHeaders.USER_ROLES);
        if (relaying) {
            RequestContext.putTrusted(VERIFIED_MACHINE_CALLER, new VerifiedMachineCaller(identity.mechanism, identity.identity));
            return;
        }
        this.publish(new AuthenticatedCaller(undefined, [...await rolesOf(identity)], [], {}, identity));
    }

    reconcileWireTrust(callerVerified: boolean): void {
        const pending = PendingWireTrust.takeAll();
        for (const item of pending) {
            if (callerVerified) {
                RequestContext.putTrusted(item.key, item.value);
            } else {
                this.requireVouched(item);
            }
        }
        const machine = RequestContext.getTrusted(VERIFIED_MACHINE_CALLER);
        const scope = RequestContext.activeScopeIdentity();
        AuthenticatedCallerContext.completedScopes.add(scope);
        if (AuthenticatedCallerContext.publishedScopes.has(scope) ||
            (machine instanceof VerifiedMachineCaller && machine.isCurrentHop())) {
            AuthenticatedCallerContext.establishedScopes.add(scope);
        }
    }

    /**
     * On a browser-reachable route, an inbound trusted header must match what the authenticator
     * itself derived, or the request dies. Both failure shapes are rejections, not repairs:
     *
     * - DIFFERENT value — the caller said `alice`, the credential says `bob`. Silently letting the
     *   credential win is not safe, because upstream rate limiters commonly bucket on the header
     *   rather than the token: the request was already counted against the wrong principal, so
     *   every forged header would be a free rate-limit bypass. No honest caller contradicts its own
     *   credential.
     * - NOTHING vouched for it — nobody derived this key at all, so there is no evidence behind a
     *   value a stranger typed. This is the common case, not the exotic one: the framework's
     *   {@link DefaultJwtHook} stamps NO entries, and an app hook (jwt or api-key) only stamps the keys it can prove,
     *   so any other trusted key a caller sends lands here.
     *
     * The pending value is discarded either way — the throw is what leaves the request.
     */
    private requireVouched(item: PendingTrustedValue): void {
        const vouched = RequestContext.getTrusted(item.key);
        if (vouched === item.value) {
            return;
        }
        log.error(
            `Rejecting inbound '${item.key.httpHeader}': it is a TRUSTED context key, this route does ` +
                `not authenticate its caller, and the credential ` +
                (vouched === undefined
                    ? 'vouched for no such value'
                    : 'derived a different value') +
                '.',
        );
        throw new ApiUnauthorizedError(
            `Header '${item.key.httpHeader}' cannot be supplied by the caller on this endpoint`,
        );
    }
}
