import {
    AuthMode,
    DtoValue,
    getAuthMeta,
    assertEveryEndpointHasAuthMode,
} from '@webpieces/core-util';
import {
    ApiClientProxy,
    ApiFactory,
    AuthorizationService,
    ClassType,
    InvocationAuthentication,
} from '@webpieces/http-routing';

export type McpBindingTopology = 'local' | 'remote';

/** Explicit contract-to-invoker binding; MCP never discovers implementations from a router. */
export class McpApiBinding<TApi extends object = object> {
    private constructor(
        public readonly api: ClassType<TApi>,
        public readonly topology: McpBindingTopology,
        private readonly provider: (authentication?: InvocationAuthentication) => TApi,
        private readonly receivingPolicy?: AuthorizationService,
    ) {}

    // webpieces-disable no-function-outside-class -- explicit public factory mirrors the binding API
    static local<TApi extends object>(
        api: ClassType<TApi>,
        apiFactory: ApiFactory,
    ): McpApiBinding<TApi> {
        return new McpApiBinding(
            api,
            'local',
            (authentication) => {
                if (!authentication)
                    throw new Error('Local MCP invocation requires explicit authentication.');
                return apiFactory.createInvocationApiClient(api as never, authentication);
            },
            apiFactory.authorizationService(),
        );
    }

    /**
     * Bind a contract whose implementation runs in ANOTHER service, reached through `provider`'s
     * webpieces client.
     *
     * **Tolerant reader (#1525).** The remote service deploys on its own schedule, so its result may
     * carry a response field this MCP server's build does not declare yet. Every such UNDECLARED key
     * is dropped — at every depth, objects inside arrays included — before the result is validated, so
     * the client receives exactly the `outputSchema` this server published, and the dropped path is
     * logged once per process per `Api.method`. A typed map (`Record<string, V>`) and an explicitly
     * open object (`JsonValueDto`) keep all their keys. Everything else stays strict: a missing
     * required field, a wrong type and a null in a non-nullable field still fail the tool call. A
     * {@link local} binding is NOT tolerant — an undeclared key there is this server's own bug.
     *
     * **Enum values stay strict.** An enum value this build does not know fails the call, because the
     * published `outputSchema` lists the enum and an MCP client validating against its cached copy
     * would refuse it anyway. So ADDING an enum value to a response that an MCP server binds remotely
     * requires that MCP server to deploy FIRST, before the service that starts returning the value.
     */
    // webpieces-disable no-function-outside-class -- explicit public factory mirrors the binding API
    static remote<TApi extends object>(
        api: ClassType<TApi>,
        provider: () => TApi,
    ): McpApiBinding<TApi> {
        return new McpApiBinding(api, 'remote', provider);
    }

    invoke(
        methodName: string,
        request: DtoValue,
        authentication?: InvocationAuthentication,
    ): Promise<DtoValue> {
        const client = this.provider(authentication) as ApiClientProxy;
        const method = client[methodName];
        if (typeof method !== 'function') {
            throw new Error(
                `MCP binding provider for ${this.api.name} has no method '${methodName}'.`,
            );
        }
        return method.call(client, request) as Promise<DtoValue>;
    }

    validateMethod(methodName: string, policy: AuthorizationService): void {
        if (this.topology === 'local' && this.receivingPolicy !== policy) {
            throw new Error(
                'Local MCP visibility and invocation must use the receiving ApiFactory authorizationService().',
            );
        }
        assertEveryEndpointHasAuthMode(this.api);
        const methods = getAuthMeta(this.api, methodName)?.methods;
        if (
            this.topology === 'remote' &&
            !methods?.some(
                (method: AuthMode) => method.kind === 'oidc' || method.kind === 'shared-secret',
            )
        ) {
            throw new Error(
                `MCP remote binding ${this.api.name}.${methodName} requires oidcSameProject(), oidcSvcs(...) or sharedSecret(...) network ingress.`,
            );
        }
    }
}
