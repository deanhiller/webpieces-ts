import {
    ListResourcesResult,
    ReadResourceResult,
    Resource,
    ProtocolError,
    ProtocolErrorCode,
} from '@modelcontextprotocol/server';
import { AuthorizedMcpTools, McpToolRegistry } from './McpToolRegistry';

/** Host presentation only. Endpoint authorization still applies to every app tool call. */
export type McpAppVisibility = 'model' | 'app';

/** Deployment-specific standard MCP Apps tool UI metadata. */
export class McpAppTool {
    readonly visibility: readonly McpAppVisibility[];

    constructor(
        readonly name: string,
        readonly resourceUri: string,
        visibility: readonly [McpAppVisibility, ...McpAppVisibility[]],
    ) {
        if (!name.trim() || !resourceUri.startsWith('ui://'))
            throw new Error('MCP App tools require a name and ui:// resource URI.');
        if (
            visibility.length === 0 ||
            visibility.some((value: McpAppVisibility) => value !== 'model' && value !== 'app')
        )
            throw new Error('MCP App visibility requires model and/or app.');
        this.visibility = Object.freeze([...new Set(visibility)]);
        Object.freeze(this);
    }
}

/** Standard sandbox policy, enforced by the host. */
export class McpAppCsp {
    readonly connectDomains: readonly string[];
    readonly resourceDomains: readonly string[];

    constructor(connectDomains: readonly string[], resourceDomains: readonly string[]) {
        this.connectDomains = Object.freeze([...connectDomains]);
        this.resourceDomains = Object.freeze([...resourceDomains]);
        Object.freeze(this);
    }
}

/** Runs inside the existing authenticated request scope. Never return credentials in HTML. */
export interface McpAppResourceProvider {
    read(): Promise<string>;
}

/** One application-owned HTML resource, authorized through its associated tools. */
export class McpAppResource {
    readonly openExternalDomains?: readonly string[];

    constructor(
        readonly uri: string,
        readonly name: string,
        readonly provider: McpAppResourceProvider,
        readonly csp: McpAppCsp,
        readonly domain?: string,
        openExternalDomains?: readonly string[],
    ) {
        if (!uri.startsWith('ui://') || !name.trim())
            throw new Error('MCP App resources require a ui:// URI and name.');
        if (domain !== undefined && new URL(domain).protocol !== 'https:')
            throw new Error('MCP App domain must use https.');
        this.openExternalDomains =
            openExternalDomains === undefined ? undefined : Object.freeze([...openExternalDomains]);
        Object.freeze(this);
    }
}

/** UI wiring on a deployed toolset; reusable contract schemas stay unchanged. */
export class McpApps {
    readonly tools: readonly McpAppTool[];
    readonly resources: readonly McpAppResource[];

    constructor(tools: readonly McpAppTool[], resources: readonly McpAppResource[]) {
        this.tools = Object.freeze([...tools]);
        this.resources = Object.freeze([...resources]);
        if (new Set(tools.map((tool: McpAppTool) => tool.name)).size !== tools.length)
            throw new Error('Duplicate MCP App tool.');
        if (
            new Set(resources.map((resource: McpAppResource) => resource.uri)).size !==
            resources.length
        )
            throw new Error('Duplicate MCP App resource URI.');
        for (const tool of tools) {
            if (!resources.some((resource: McpAppResource) => resource.uri === tool.resourceUri))
                throw new Error(`MCP App tool ${tool.name} references an unknown resource.`);
        }
        for (const resource of resources) {
            if (!tools.some((tool: McpAppTool) => tool.resourceUri === resource.uri))
                throw new Error(`MCP App resource ${resource.uri} has no authorizing tool.`);
        }
        Object.freeze(this);
    }

    validate(registry: McpToolRegistry): void {
        for (const tool of this.tools) {
            if (registry.find(tool.name) === undefined)
                throw new Error(`MCP App references unknown tool ${tool.name}.`);
        }
    }

    list(view: AuthorizedMcpTools): ListResourcesResult {
        return {
            resources: this.resources
                .filter((resource: McpAppResource) => this.allowed(resource.uri, view))
                .map(
                    (resource: McpAppResource): Resource => ({
                        uri: resource.uri,
                        name: resource.name,
                        mimeType: 'text/html;profile=mcp-app',
                    }),
                ),
        };
    }

    async read(uri: string, view: AuthorizedMcpTools): Promise<ReadResourceResult> {
        const resource = this.resources.find((entry: McpAppResource) => entry.uri === uri);
        if (resource === undefined || !this.allowed(uri, view))
            throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Unknown resource');
        const text = await resource.provider.read();
        return {
            contents: [
                {
                    uri,
                    mimeType: 'text/html;profile=mcp-app',
                    text,
                    _meta: {
                        ...(resource.openExternalDomains === undefined
                            ? {}
                            : {
                                  'openai/widgetCSP': {
                                      redirect_domains: [...resource.openExternalDomains],
                                  },
                              }),
                        ui: {
                            csp: {
                                connectDomains: [...resource.csp.connectDomains],
                                resourceDomains: [...resource.csp.resourceDomains],
                            },
                            ...(resource.domain === undefined ? {} : { domain: resource.domain }),
                        },
                    },
                },
            ],
        };
    }

    tool(name: string): McpAppTool | undefined {
        return this.tools.find((tool: McpAppTool) => tool.name === name);
    }

    private allowed(uri: string, view: AuthorizedMcpTools): boolean {
        return this.tools.some(
            (tool: McpAppTool) => tool.resourceUri === uri && view.find(tool.name) !== undefined,
        );
    }
}
